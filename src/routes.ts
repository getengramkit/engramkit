import type { Engram } from "./engram.ts";
import type { Queryable } from "./links.ts";
import { brainRouter, type Route } from "./http.ts";

// Where each hosted brain's OpenBrain is. A brain is at its URL template's address until the control plane moves it,
// as an upgrade does by rebuilding it somewhere new; then brain_route holds the new address. Its records stay filed
// under the template address (tenantUrl), so a move keeps its links, lineage and working memory.
export class BrainRoutes {
  private db: Queryable;
  private urlFor: (brain: string) => string | null;
  constructor(db: Queryable, template: string) {
    this.db = db;
    this.urlFor = brainRouter(template);
  }

  // Null for names that aren't safe in a host name.
  async find(brain: string): Promise<{ openbrainUrl: string; tenantUrl: string } | null> {
    const tenantUrl = this.urlFor(brain);
    if (!tenantUrl) return null;
    const { rows } = await this.db.query("select openbrain_url from brain_route where brain = $1", [brain]);
    return { openbrainUrl: rows[0]?.openbrain_url ?? tenantUrl, tenantUrl };
  }

  async move(brain: string, openbrainUrl: string) {
    await this.db.query(
      `insert into brain_route (brain, openbrain_url) values ($1, $2)
       on conflict (brain) do update set openbrain_url = excluded.openbrain_url, moved_at = now()`, [brain, openbrainUrl]);
  }

  async forget(brain: string) {
    await this.db.query("delete from brain_route where brain = $1", [brain]);
    await this.db.query("delete from brain_alias where brain = $1", [brain]);
  }

  // The brain a name in a /b/<name>/ path is for: a brain's own name is itself, and an alias is the brain it reaches, its
  // alias in use or one changed or removed within the grace period. Null for an alias that reaches no brain: no brain is
  // named like an alias, so it is no brain.
  async resolve(name: string): Promise<string | null> {
    if (!validAlias(name)) return name;
    const { rows } = await this.db.query(`select brain from brain_alias where alias = $1 and ${LIVE}`, [name]);
    return rows[0]?.brain ?? null;
  }

  // Makes alias the brain's alias in use. Its alias before, if any, is retired and keeps working for the grace period.
  // Refuses, saying why, what isn't an alias (invalid), and an alias another brain has or had within the grace period, or
  // a new one when this brain already holds MAX_ALIASES, counting those in their grace period (taken).
  async setAlias(brain: string, alias: unknown): Promise<{ refused: "invalid" | "taken"; reason: string } | null> {
    if (!validAlias(alias)) return { refused: "invalid", reason: "an address is 3 to 32 lowercase letters, digits and dashes, starting with a letter and not ending in a dash" };
    await this.db.query(`delete from brain_alias where (alias = $2 or brain = $1) and not ${LIVE}`, [brain, alias]);
    const { rows: [held] } = await this.db.query("select brain from brain_alias where alias = $1", [alias]);
    if (held && held.brain !== brain) return { refused: "taken", reason: `another brain has that address, or had it in the last ${ALIAS_GRACE_DAYS} days` };
    if (!held) {
      const { rows: [{ n }] } = await this.db.query("select count(*)::int as n from brain_alias where brain = $1", [brain]);
      if (n >= MAX_ALIASES) return { refused: "taken", reason: `a brain holds at most ${MAX_ALIASES} addresses, counting those changed in the last ${ALIAS_GRACE_DAYS} days` };
    }
    await this.db.query("update brain_alias set retired_at = now() where brain = $1 and retired_at is null and alias <> $2", [brain, alias]);
    const { rows } = await this.db.query(
      `insert into brain_alias (alias, brain) values ($1, $2)
       on conflict (alias) do update set retired_at = null where brain_alias.brain = excluded.brain returning alias`, [alias, brain]);
    return rows[0] ? null : { refused: "taken", reason: "another brain has that address" };
  }

  // Retires the brain's alias in use, if it has one; it keeps working for the grace period.
  async dropAlias(brain: string) {
    await this.db.query("update brain_alias set retired_at = now() where brain = $1 and retired_at is null", [brain]);
  }

  // Forgets every alias of the brain, the one in use and those in their grace period: none reaches it any more, and any
  // brain may take them. For a brain whose plan no longer includes an address of its own.
  async cutAliases(brain: string) {
    await this.db.query("delete from brain_alias where brain = $1", [brain]);
  }
}

// How long a changed or removed alias still reaches its brain, and how many aliases a brain holds at a time.
export const ALIAS_GRACE_DAYS = 30;
export const MAX_ALIASES = 5;
const LIVE = `(retired_at is null or retired_at > now() - interval '${ALIAS_GRACE_DAYS} days')`;

// 3 to 32 lowercase letters, digits and dashes, starting with a letter and not ending in a dash. A random brain name
// (b and 20 hex digits, after any deployment prefix) is never an alias, so an alias can't be mistaken for a brain.
const ALIAS = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const validAlias = (alias: unknown): alias is string => typeof alias === "string" && ALIAS.test(alias) && !/b[0-9a-f]{20}$/.test(alias);

export const MAX_ENGINES = 1000;

// Routes /b/<brain>/ to that brain's Engram wherever it is now, one Engram per address. At most MAX_ENGINES are kept;
// past that the least recently used is dropped, and made again if its brain is asked for later.
export function hostedRoute(routes: BrainRoutes, engramFor: (openbrainUrl: string, tenantUrl: string) => Engram): Route {
  const engines = new Map<string, Engram>();
  return async (brain) => {
    const found = brain ? await routes.find(brain) : null;
    if (!found) return null;
    const key = `${found.openbrainUrl} ${found.tenantUrl}`;
    const engram = engines.get(key) ?? engramFor(found.openbrainUrl, found.tenantUrl);
    engines.delete(key);
    engines.set(key, engram);
    if (engines.size > MAX_ENGINES) engines.delete(engines.keys().next().value!);
    return engram;
  };
}
