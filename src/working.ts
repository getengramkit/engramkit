import type { Valkey } from "iovalkey";

// maxUsed and maxNotes bound one session, so a client can't grow it without limit.
export type WorkingOptions = { prefix: string; ttlSeconds: number; maxUsed?: number; maxNotes?: number };
export type Session = { used: string[]; notes: string[] };

export const DEFAULT_MAX_USED = 200;
export const DEFAULT_MAX_NOTES = 100;

// ARGV[1] is the most distinct ids a session may hold; the rest are the ids to add. Adds each id not yet in the sorted
// set, scored one past the last, so the set keeps first-use order even when two uses land in the same millisecond.
// Adds none, and returns 0, if the new ids would take the set past the limit.
const ADD_IN_ORDER = `
local fresh = 0
for i = 2, #ARGV do
  if not redis.call("ZSCORE", KEYS[1], ARGV[i]) then fresh = fresh + 1 end
end
local score = redis.call("ZCARD", KEYS[1])
if score + fresh > tonumber(ARGV[1]) then return 0 end
for i = 2, #ARGV do
  score = score + redis.call("ZADD", KEYS[1], "NX", score, ARGV[i])
end
return 1`;

// Appends a note unless the list already holds ARGV[2] of them.
const ADD_NOTE = `
if redis.call("LLEN", KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call("RPUSH", KEYS[1], ARGV[1])
return 1`;

// Short-term memory for one agent session, kept in Valkey: which long-term memories it used, and scratch notes.
// Keys expire after ttlSeconds without activity. Consolidation drains a session into OpenBrain and the link store.
export class WorkingMemory {
  private client: Valkey;
  private opts: WorkingOptions;
  constructor(client: Valkey, opts: WorkingOptions) {
    this.client = client;
    this.opts = opts;
  }

  get maxUsed() {
    return this.opts.maxUsed ?? DEFAULT_MAX_USED;
  }

  get maxNotes() {
    return this.opts.maxNotes ?? DEFAULT_MAX_NOTES;
  }

  key(tenant: string, session: string, part: "used" | "notes") {
    return `${this.opts.prefix}${member(tenant, session)}:${part}`;
  }

  private get activeKey() {
    return `${this.opts.prefix}active`;
  }

  // Records that the session used these memories. A sorted set keeps each id once, in the order of first use.
  // False, with nothing recorded, if that would take the session past its limit of distinct memories.
  async use(tenant: string, session: string, ids: string[], now = Date.now()): Promise<boolean> {
    const limit = this.maxUsed;
    const multi = this.client.multi().eval(ADD_IN_ORDER, 1, this.key(tenant, session, "used"), limit, ...new Set(ids));
    return (await this.touch(multi, tenant, session, now).exec())?.[0]?.[1] === 1;
  }

  // False, with the note dropped, if the session already holds its limit of notes.
  async note(tenant: string, session: string, text: string, now = Date.now()): Promise<boolean> {
    const limit = this.maxNotes;
    const multi = this.client.multi().eval(ADD_NOTE, 1, this.key(tenant, session, "notes"), text, limit);
    return (await this.touch(multi, tenant, session, now).exec())?.[0]?.[1] === 1;
  }

  async peek(tenant: string, session: string): Promise<Session> {
    const [used, notes] = await Promise.all([
      this.client.zrange(this.key(tenant, session, "used"), 0, -1),
      this.client.lrange(this.key(tenant, session, "notes"), 0, -1),
    ]);
    return { used, notes };
  }

  // Returns the session and removes it, in one transaction, so two consolidators can't both take it.
  async drain(tenant: string, session: string): Promise<Session> {
    const used = this.key(tenant, session, "used");
    const notes = this.key(tenant, session, "notes");
    const results = await this.client.multi()
      .zrange(used, 0, -1).lrange(notes, 0, -1).del(used, notes).zrem(this.activeKey, member(tenant, session)).exec();
    return { used: (results?.[0]?.[1] as string[]) ?? [], notes: (results?.[1]?.[1] as string[]) ?? [] };
  }

  // Takes these memories out of what the session used, keeping its place in the idle sweep; answers how many it held.
  async forget(tenant: string, session: string, ids: string[]): Promise<number> {
    return ids.length ? this.client.zrem(this.key(tenant, session, "used"), ...ids) : 0;
  }

  // Sessions whose last activity was before `cutoff` (ms since epoch), for the idle sweep to consolidate.
  async idle(cutoff: number): Promise<{ tenant: string; session: string }[]> {
    const members = await this.client.zrangebyscore(this.activeKey, "-inf", cutoff === Infinity ? "+inf" : `(${cutoff}`);
    return members.map((m: string) => {
      const [tenant, session] = JSON.parse(m) as [string, string];
      return { tenant, session };
    });
  }

  // Activity keeps the whole session alive, and records when it happened for the idle sweep.
  private touch(multi: ReturnType<Valkey["multi"]>, tenant: string, session: string, now: number) {
    for (const part of ["used", "notes"] as const) multi.expire(this.key(tenant, session, part), this.opts.ttlSeconds);
    return multi.zadd(this.activeKey, now, member(tenant, session));
  }
}

const member = (tenant: string, session: string) => JSON.stringify([tenant, session]);
