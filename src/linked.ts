import type { Queryable } from "./links.ts";
import { OpenBrain, OpenBrainError, type Memory } from "./openbrain.ts";
import { seal, unseal } from "./seal.ts";
import { errorText } from "./log.ts";

// How long a linked brain has to answer a search before the recall goes on without it. A linked brain that sleeps
// takes seconds to wake, so the person's own results never wait for it.
export const DEFAULT_LINK_TIMEOUT_MS = 2000;
// Searches one link may make in a UTC day; past it the linked brain isn't asked until the next day. Its brain pays for them.
export const DEFAULT_LINK_DAILY_SEARCHES = 1000;
const DAY_MS = 86_400_000;
const BRAIN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const ACCOUNT = /^[!-~]{1,100}$/;
// A shared space's name, as OpenBrain names it.
const SPACE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_DAILY_CAP = 100_000;
// A link limited to some spaces asks its brain for this many times the recall's matches, at most OpenBrain's 200, so
// that matches in spaces it doesn't cover don't crowd out the ones it does.
const SPACED_FETCH = 5;
// A memory from a linked brain is named by its brain and its own id, so it is never taken for one of this brain's.
export const LINKED_ID = /^([a-z0-9][a-z0-9-]{0,62}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export class LinkInputError extends Error {}

// Where a hosted brain's OpenBrain is, and the URL its records are filed under (BrainRoutes.find).
type Find = (brain: string) => Promise<{ openbrainUrl: string; tenantUrl: string } | null>;

export type LinkedMemory = {
  id: string; title: string; content: string; kind: string; tags: string[]; space: string; author: string | null; createdAt: string; qualifiers?: string;
};
// What one linked brain gave a recall. ok: it answered. unavailable: it didn't in time, or is paused. capped: the link
// used its searches for the day. ended: the brain refused the token (the person left it, or the token was revoked), so
// the link is over.
export type LinkedResult = {
  link: string; brain: string; label: string; status: "ok" | "unavailable" | "capped" | "ended"; untrusted: true; memories: LinkedMemory[];
};

export type LinkView = {
  id: string; brain: string; account: string; target: string; targetAccount: string; label: string;
  createdAt: string; endedAt: string | null; endReason: string | null; lastUsed: string | null; searchesToday: number;
  // The most searches it makes in a UTC day, and the shared spaces it covers (null: all the person can read).
  dailyCap: number; spaces: string[] | null;
};
// What the linked brain's owner may set on a link; a key left out keeps its value.
type LinkSettings = { dailyCap?: number | null; spaces?: string[] | null };

export type LinkedOptions = {
  db: Queryable;
  find: Find;
  // LINK_TOKEN_KEY: 64 hex characters. Without one no link can be made.
  key?: string;
  timeoutMs?: number;
  dailySearches?: number;
  now?: () => number;
  log?: (line: string) => void;
};

// The links from a person's account in one hosted brain to their accounts in others, and the read-only searches made
// through them. The control plane makes and ends links; a recall in the first brain asks each linked brain with the
// person's own token there, so it sees only what the person sees in it. Nothing from a linked brain is stored, and no
// learned link is ever made between two brains' memories.
export class LinkedBrains {
  private opts: LinkedOptions;
  constructor(opts: LinkedOptions) {
    this.opts = opts;
  }

  get enabled() {
    return this.opts.key !== undefined;
  }

  // Makes or replaces link id: from account in brain to targetAccount in target, with that account's token there.
  // A live link of the same person to the same target under another id is ended as replaced.
  async put(brain: string, id: string, input: unknown): Promise<LinkView> {
    if (!this.opts.key) throw new LinkUnavailable();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new LinkInputError("a link's id is a UUID");
    const { account, target, targetAccount, label, token } = (input ?? {}) as Record<string, unknown>;
    if (typeof account !== "string" || !ACCOUNT.test(account)) throw new LinkInputError("account is the person's account name in this brain");
    if (typeof target !== "string" || !BRAIN.test(target) || target === brain) throw new LinkInputError("target is the name of another brain");
    if (typeof targetAccount !== "string" || !ACCOUNT.test(targetAccount)) throw new LinkInputError("targetAccount is the person's account name in the target brain");
    if (typeof label !== "string" || label.trim().length < 1 || label.length > 80) throw new LinkInputError("label is 1 to 80 characters");
    if (typeof token !== "string" || token.length < 1 || token.length > 500) throw new LinkInputError("token is the person's client token in the target brain");
    const { dailyCap = null, spaces = null } = settingsOf(input);
    const from = await this.opts.find(brain);
    if (!from) throw new LinkInputError("no such brain");
    if (!(await this.opts.find(target))) throw new LinkInputError("no such target brain");
    const tenant = `${from.tenantUrl}#${account}`;
    await this.opts.db.query(
      `update brain_link set ended_at = now(), end_reason = 'replaced', token = null
       where tenant = $1 and target = $2 and ended_at is null and id <> $3`, [tenant, target, id]);
    await this.opts.db.query(
      `insert into brain_link (id, tenant, brain, target, target_account, label, token, daily_cap, spaces) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (id) do update set tenant = excluded.tenant, brain = excluded.brain, target = excluded.target,
         target_account = excluded.target_account, label = excluded.label, token = excluded.token, daily_cap = excluded.daily_cap,
         spaces = excluded.spaces, ended_at = null, end_reason = null`,
      [id, tenant, brain, target, targetAccount, label.trim(), seal(token, this.opts.key), dailyCap, spaces]);
    return (await this.get(id))!;
  }

  // Changes what the linked brain's owner chose for a link: its daily cap, the spaces it covers, or both. It applies
  // from the next search. Answers the link, or null when there is none.
  async set(id: string, input: unknown): Promise<LinkView | null> {
    const settings = settingsOf(input);
    if (!("dailyCap" in settings) && !("spaces" in settings)) throw new LinkInputError("send dailyCap, spaces or both");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const { rows } = await this.opts.db.query(
      `update brain_link set daily_cap = case when $2 then $3 else daily_cap end, spaces = case when $4 then $5::text[] else spaces end
       where id = $1 returning id`, [id, "dailyCap" in settings, settings.dailyCap ?? null, "spaces" in settings, settings.spaces ?? null]);
    return rows.length ? this.get(id) : null;
  }

  // The live links that have made their day's searches, for the control plane to tell their brains' owners.
  async capped(): Promise<{ id: string; searchesToday: number; dailyCap: number }[]> {
    const { rows } = await this.opts.db.query(
      `select l.id, coalesce(l.daily_cap, $2) as cap, count(a.*)::int as today from brain_link l join link_access a on a.link = l.id and a.at >= $1
       where l.ended_at is null group by l.id having count(a.*) >= coalesce(l.daily_cap, $2) order by l.id`, [this.today(), this.dailyDefault()]);
    return rows.map((r) => ({ id: r.id, searchesToday: r.today, dailyCap: r.cap }));
  }

  async get(id: string): Promise<LinkView | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const day = this.today();
    const { rows } = await this.opts.db.query(
      `select l.*, (select max(at) from link_access a where a.link = l.id) as last_used,
              (select count(*) from link_access a where a.link = l.id and a.at >= $2)::int as today
       from brain_link l where id = $1`, [id, day]);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id, brain: r.brain, account: r.tenant.slice(r.tenant.lastIndexOf("#") + 1), target: r.target, targetAccount: r.target_account,
      label: r.label, createdAt: iso(r.created_at)!, endedAt: iso(r.ended_at), endReason: r.end_reason, lastUsed: iso(r.last_used), searchesToday: r.today,
      dailyCap: r.daily_cap ?? this.dailyDefault(), spaces: r.spaces,
    };
  }

  // Ends a link; its record of what it returned is kept until either brain is deleted.
  async end(id: string, reason: "revoked" | "refused" = "revoked"): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const { rows } = await this.opts.db.query(
      `update brain_link set ended_at = coalesce(ended_at, now()), end_reason = coalesce(end_reason, $2), token = null where id = $1 returning id`, [id, reason]);
    return rows.length > 0;
  }

  // Takes memories purged from brain out of what each search through a link into it returned. Each search is kept,
  // as the day's cap counts them; answers how many searches named one of them.
  async forgetMemories(brain: string, ids: string[]): Promise<number> {
    const { rows } = await this.opts.db.query(
      `update link_access a set memories = array(select m from unnest(a.memories) m where m <> all($2::text[]))
       from brain_link l where l.id = a.link and l.target = $1 and a.memories && $2::text[] returning 1`, [brain, ids]);
    return rows.length;
  }

  // A deleted brain's links are forgotten, both those from it and those to it, with what each search returned.
  async forgetBrain(brain: string) {
    // The reads recorded through them go first, while the links still name them.
    await this.opts.db.query(
      "select forget_read_access(null, null, null, array(select id from brain_link where brain = $1 or target = $1))", [brain]);
    await this.opts.db.query("delete from brain_link where brain = $1 or target = $1", [brain]);
  }

  // What each search of the link returned, newest first: when, and the ids of the memories. Never what was searched for.
  async access(id: string, limit = 100): Promise<{ at: string; memories: string[] }[]> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return [];
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new LinkInputError("limit is a whole number from 1 to 1000");
    const { rows } = await this.opts.db.query("select at, memories from link_access where link = $1 order by at desc limit $2", [id, limit]);
    return rows.map((r) => ({ at: iso(r.at)!, memories: r.memories }));
  }

  // Searches every brain the person in tenant has linked, at once, each with its own time limit. A brain that
  // doesn't answer in time, is paused or has used its day's searches is reported as such, with no memories.
  async recall(tenant: string, query: string, limit: number): Promise<LinkedResult[]> {
    if (!this.opts.key) return [];
    const { rows } = await this.opts.db.query(
      "select id, target, target_account, label, token, daily_cap, spaces from brain_link where tenant = $1 and ended_at is null order by created_at, id", [tenant]);
    return Promise.all(rows.map((r) => this.search(r, query, limit).catch((e) => {
      this.log(`linked brain ${r.target} for link ${r.id}: ${errorText(e)}`);
      return { link: r.id, brain: r.target, label: r.label, status: "unavailable" as const, untrusted: true as const, memories: [] };
    })));
  }

  // A link that covers only some shared spaces is held to them here, on what the linked brain answered, whatever its
  // brain or the caller would allow: a memory is kept only if it is in the person's own space or a space the link covers.
  private async search(r: { id: string; target: string; target_account: string; label: string; token: string; daily_cap: number | null; spaces: string[] | null },
    query: string, limit: number): Promise<LinkedResult> {
    const answer = (status: LinkedResult["status"], memories: LinkedMemory[] = []): LinkedResult =>
      ({ link: r.id, brain: r.target, label: r.label, status, untrusted: true, memories });
    const { rows: [{ today }] } = await this.opts.db.query(
      "select count(*)::int as today from link_access where link = $1 and at >= $2", [r.id, this.today()]);
    if (today >= (r.daily_cap ?? this.dailyDefault())) return answer("capped");
    const where = await this.opts.find(r.target);
    if (!where) return answer("unavailable");
    let found: unknown;
    try {
      const brain = new OpenBrain(where.openbrainUrl, unseal(r.token, this.opts.key!), this.opts.log, undefined, this.opts.timeoutMs ?? DEFAULT_LINK_TIMEOUT_MS);
      found = await brain.search(query, r.spaces === null ? limit : Math.min(limit * SPACED_FETCH, 200));
    } catch (e) {
      if (e instanceof OpenBrainError && (e.status === 401 || e.status === 403)) {
        await this.end(r.id, "refused");
        return answer("ended");
      }
      // A slow, paused or unreachable brain (OpenBrain's client has logged why), or a token that no longer unseals:
      // the person's own results go out without this brain's.
      if (!(e instanceof OpenBrainError)) this.log(`linked brain ${r.target} for link ${r.id}: ${errorText(e)}`);
      return answer("unavailable");
    }
    if (!Array.isArray(found)) {
      this.log(`linked brain ${r.target} answered a search with something other than a list`);
      return answer("unavailable");
    }
    const covered = (m: Memory) => r.spaces === null || m.space === r.target_account || r.spaces.includes(m.space);
    const kept = found.filter(isMemory).filter(covered).slice(0, limit);
    const memories = kept.map((m) => ({
      id: `${r.target}:${m.id}`, title: m.title, content: m.content, kind: m.kind, tags: m.tags ?? [], space: m.space,
      author: m.author ?? null, createdAt: m.createdAt,
      // Its text is another brain's, so it is held to one short line whatever that brain sends.
      ...(typeof m.qualifiers === "string" ? { qualifiers: m.qualifiers.replace(/\s+/g, " ").slice(0, 400) } : {}),
    }));
    await this.opts.db.query("insert into link_access (link, at, memories) values ($1, $2, $3)", [r.id, new Date(this.now()), kept.map((m) => m.id)]);
    // The read is the linked brain's, so it is in that brain's access log, under the person's account in it.
    await this.opts.db.query(
      "insert into read_access (brain, actor, account, link, action, memories) values ($1, 'linked-brain', $2, $3, 'search', $4)",
      [where.tenantUrl, r.target_account, r.id, kept.map((m) => m.id)]);
    // The search is the linked brain's, so it is metered there, to the person's account in it.
    const hour = new Date(Math.floor(this.now() / 3_600_000) * 3_600_000);
    await this.opts.db.query(
      `insert into usage (hour, brain, account, end_user, adds, searches, bytes_added) values ($1, $2, $3, '', 0, 1, 0)
       on conflict (brain, hour, account, end_user) do update set searches = usage.searches + 1`,
      [hour, where.tenantUrl, r.target_account]);
    return answer("ok", memories);
  }

  private now() {
    return (this.opts.now ?? Date.now)();
  }

  private log(line: string) {
    (this.opts.log ?? console.error)(line);
  }

  private dailyDefault() {
    return this.opts.dailySearches ?? DEFAULT_LINK_DAILY_SEARCHES;
  }

  private today() {
    return new Date(Math.floor(this.now() / DAY_MS) * DAY_MS);
  }
}

// No LINK_TOKEN_KEY is set, so no link can be made.
export class LinkUnavailable extends Error {
  constructor() {
    super("linked brains aren't set up on this engramkit (LINK_TOKEN_KEY)");
  }
}

const isMemory = (m: unknown): m is Memory =>
  !!m && typeof m === "object" && typeof (m as Memory).id === "string" && /^[0-9a-f-]{36}$/i.test((m as Memory).id)
  && typeof (m as Memory).title === "string" && typeof (m as Memory).content === "string" && typeof (m as Memory).space === "string";

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

// The owner's choices in a link's body, checked: dailyCap a whole number from 1 to 100,000, or null for engramkit's
// own; spaces a list of shared spaces' names, or null for every one the person can read. Keys left out stay out.
function settingsOf(input: unknown): LinkSettings {
  const body = (input ?? {}) as Record<string, unknown>;
  const out: LinkSettings = {};
  if ("dailyCap" in body) {
    const cap = body.dailyCap;
    if (cap !== null && !(Number.isInteger(cap) && (cap as number) >= 1 && (cap as number) <= MAX_DAILY_CAP))
      throw new LinkInputError(`dailyCap is a whole number from 1 to ${MAX_DAILY_CAP}, or null`);
    out.dailyCap = cap as number | null;
  }
  if ("spaces" in body) {
    const spaces = body.spaces;
    if (spaces !== null && !(Array.isArray(spaces) && spaces.length <= 100 && spaces.every((s) => typeof s === "string" && SPACE.test(s))))
      throw new LinkInputError("spaces is a list of shared spaces' names, or null for every one the person can read");
    out.spaces = spaces === null ? null : [...new Set(spaces as string[])];
  }
  return out;
}
