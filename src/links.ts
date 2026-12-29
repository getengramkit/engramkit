import { pairs } from "./hebb.ts";

export type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
export type LinkOptions = { eta: number; halfLifeMs: number; floor: number; maxDegree: number };
export type StoredLink = { a: string; b: string; weight: number; lastFired: Date; fired: number };

// SQL for a link's weight decayed to $now (parameter 2) with the half-life (parameter 3, in ms).
const DECAYED = `weight * power(0.5, greatest(0, extract(epoch from ($2::timestamptz - last_fired)) * 1000) / $3)`;

// The Hebbian link store: one Postgres row per linked pair, per tenant.
export class Links {
  private db: Queryable;
  private opts: LinkOptions;
  constructor(db: Queryable, opts: LinkOptions) {
    this.db = db;
    this.opts = opts;
  }

  // Records that these memories were used together at `now`: every pair among them fires once.
  // One atomic upsert per pair, so concurrent sessions never lose an update. It is reinforced() applied to
  // decayed() from src/hebb.ts, written in SQL: the old weight decays to now, then moves eta of the way to 1.
  async reinforce(tenant: string, ids: string[], now = new Date()): Promise<void> {
    const { eta, halfLifeMs } = this.opts;
    for (const [a, b] of pairs(ids)) {
      await this.db.query(
        `with old as (select link.weight * power(0.5, greatest(0, extract(epoch from ($2::timestamptz - link.last_fired)) * 1000) / $3) as w
                      from link where tenant = $1 and a = $5 and b = $6)
         insert into link (tenant, a, b, weight, last_fired) values ($1, $5, $6, $4, $2)
         on conflict (tenant, a, b) do update
           set weight = (select w from old) + $4 * (1 - (select w from old)),
               last_fired = greatest(link.last_fired, excluded.last_fired),
               fired = link.fired + 1`,
        [tenant, now, halfLifeMs, eta, a, b]);
    }
    for (const id of new Set(ids)) await this.cap(tenant, id, now);
  }

  // Links touching any of `ids`, with weights decayed to `now`, strongest first; links under the floor are left out.
  async neighbors(tenant: string, ids: string[], now = new Date()): Promise<StoredLink[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.db.query(
      `select a, b, ${DECAYED} as weight, last_fired, fired from link
       where tenant = $1 and (a = any($4) or b = any($4)) and ${DECAYED} >= $5
       order by weight desc, a, b`,
      [tenant, now, this.opts.halfLifeMs, ids, this.opts.floor]);
    return rows.map((r) => ({ a: r.a, b: r.b, weight: Number(r.weight), lastFired: r.last_fired, fired: r.fired }));
  }

  // Links with both ends among `ids`, decayed to `now`, strongest first, at most `limit`; links under the floor are left out.
  async among(tenant: string, ids: string[], limit: number, now = new Date()): Promise<StoredLink[]> {
    if (ids.length < 2) return [];
    const { rows } = await this.db.query(
      `select a, b, ${DECAYED} as weight, last_fired, fired from link
       where tenant = $1 and a = any($4) and b = any($4) and ${DECAYED} >= $5
       order by weight desc, a, b limit $6`,
      [tenant, now, this.opts.halfLifeMs, ids, this.opts.floor, limit]);
    return rows.map((r) => ({ a: r.a, b: r.b, weight: Number(r.weight), lastFired: r.last_fired, fired: r.fired }));
  }

  // Every link the tenant has above the floor, decayed to `now`: for export.
  async all(tenant: string, now = new Date()): Promise<StoredLink[]> {
    const { rows } = await this.db.query(
      `select a, b, ${DECAYED} as weight, last_fired, fired from link
       where tenant = $1 and ${DECAYED} >= $4 order by a, b`,
      [tenant, now, this.opts.halfLifeMs, this.opts.floor]);
    return rows.map((r) => ({ a: r.a, b: r.b, weight: Number(r.weight), lastFired: r.last_fired, fired: r.fired }));
  }

  // Takes in a link learned elsewhere (an OKF import): keeps whichever weight is stronger now.
  async absorb(tenant: string, x: string, y: string, weight: number, now = new Date()): Promise<void> {
    if (x === y) return;
    const [a, b] = x < y ? [x, y] : [y, x];
    const w = Math.min(1, Math.max(0, weight));
    await this.db.query(
      `insert into link (tenant, a, b, weight, last_fired) values ($1, $4, $5, $6, $2)
       on conflict (tenant, a, b) do update set weight = $6, last_fired = $2
       where ${DECAYED.replaceAll("weight", "link.weight").replaceAll("last_fired", "link.last_fired")} < $6`,
      [tenant, now, this.opts.halfLifeMs, a, b, w]);
    await this.cap(tenant, a, now);
    await this.cap(tenant, b, now);
  }

  // Removes every link a memory has: for a retracted memory, or when a user asks.
  async forget(tenant: string, id: string): Promise<void> {
    await this.db.query("delete from link where tenant = $1 and (a = $2 or b = $2)", [tenant, id]);
  }

  // Removes all of a tenant's learned links.
  async reset(tenant: string): Promise<void> {
    await this.db.query("delete from link where tenant = $1", [tenant]);
  }

  // Keeps only a memory's maxDegree strongest links, so one popular memory can't link to everything.
  private async cap(tenant: string, id: string, now: Date): Promise<void> {
    await this.db.query(
      `delete from link where (tenant, a, b) in (
         select tenant, a, b from link where tenant = $1 and (a = $4 or b = $4)
         order by ${DECAYED} desc, last_fired desc offset $5)`,
      [tenant, now, this.opts.halfLifeMs, id, this.opts.maxDegree]);
  }
}
