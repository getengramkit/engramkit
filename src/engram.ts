import { randomUUID } from "node:crypto";
import { Links, type LinkOptions, type Queryable } from "./links.ts";
import { OpenBrain, OpenBrainError, type EndUser, type EndUserExport, type FoundSection, type Memory, type NewMemory, type NewSpace } from "./openbrain.ts";
import { spread } from "./hebb.ts";
import type { WorkingMemory } from "./working.ts";
import { conceptEnd, conceptFile, fromBundle, indexFiles, relatedByRoot, type BundleFile, type Concept, type ConceptHead, type Related } from "./okf.ts";
import { bundleHash, DEFAULT_IMPORT_SLOTS, HEARTBEAT_MS, ImportJobs, ImportSlots, type Begun, type ImportJob } from "./imports.ts";
import { LINKED_ID, type LinkedBrains, type LinkedResult } from "./linked.ts";
import { DEFAULT_DOCUMENTS_TIMEOUT_MS, fitSections, SECTION_ID } from "./documents.ts";
import { errorText } from "./log.ts";

const PAGE = 200;
export const MAX_USE_IDS = 50;
export const MAX_RECALL = 50;
const MAX_LIST = 100;
export const MAX_MAP = 500;
const DEFAULT_MAP = 200;
// The most links a map holds, the strongest; a memory keeps at most maxDegree links, so a full map can have more.
export const MAX_MAP_LINKS = 2000;
// OpenBrain ranks offset + limit + 100 matches for a search, so a page is kept within reach.
const MAX_LIST_OFFSET = 10_000;
// OpenBrain's own limit on a query.
const MAX_QUERY = 500;
// A space is an account's name, as OpenBrain has them: a person's own, or a shared space's. A person's name is one too.
const SPACE = /^[a-z][a-z0-9_-]{0,31}$/;
const SPACE_RULE = "space is the name of a space: your own account's, or a shared space you are in";
const MAX_ID = 200;
const MAX_SESSION = 200;
const DEFAULT_TOKEN_TTL_MS = 60_000;
const HOUR_MS = 3_600_000;
const MAX_USAGE_PAGE = 10_000;
const MAX_READS_PAGE = 1000;
// An app's id for one of its end users, as OpenBrain takes it in X-End-User: printable ASCII without spaces.
const END_USER_ID = /^[!-~]{1,128}$/;
// The usage rows of erased end users are kept under this in place of their ids. It has spaces, so no id is it.
const ERASED = "erased end users";
// The source an import's memories are written with.
const IMPORT_SOURCE = "okf-import";
// OpenBrain's answers to a memory it won't take. The concept is skipped; any other failure stops the import.
const REFUSED = new Set([400, 413, 422]);
// engramkit's database and OpenBrain keep separate clocks; a resumed import allows this much between them.
const CLOCK_SKEW_MS = 10 * 60_000;
// The slots of every Engram made without its own.
const sharedSlots = new ImportSlots(DEFAULT_IMPORT_SLOTS);

// A request the caller got wrong; the HTTP layer answers it with a 400.
export class InvalidInput extends Error {}

export type EngramOptions = {
  db: Queryable;
  working: WorkingMemory;
  openbrainUrl: string;
  // The OpenBrain's name in engramkit's records (links, lineage, working memory). Defaults to openbrainUrl; a hosted
  // brain that moved to a new address keeps the address it was first served at, so its records follow it.
  tenantUrl?: string;
  links: LinkOptions;
  // How much a seed passes along a link of weight 1, relative to its own score.
  boost: number;
  // How long a token OpenBrain accepted is trusted before OpenBrain is asked again (default 60 s). A token revoked in
  // OpenBrain keeps working against engramkit's own data for up to this long, except for destructive calls, which always ask.
  tokenTtlMs?: number;
  // The clock, in ms since epoch.
  now?: () => number;
  // Where details of failures go (what OpenBrain answered, why an import stopped); callers only get generic messages.
  // Defaults to console.error.
  log?: (line: string) => void;
  // How many imports may run at once. Give every Engram in a process the same slots, so the cap is the process's.
  imports?: ImportSlots;
  // Hosted: the other brains each person has linked, which their recall here also searches, read-only.
  linked?: LinkedBrains;
  // How long a recall waits for its documents (default 2 s).
  documentsTimeoutMs?: number;
};

export type Recalled = Memory & { score: number; via: { from: string; weight: number }[] };

// Who a call is for: a bare OpenBrain token, or an app's key with the end user it acts for.
export type Caller = string | { token: string; endUser?: string };

// Who a call is metered to: the signed-in account, or the app whose key acted for an end user, and that end user. null
// for the account page's own tokens (clients named dashboard-…, which the control plane makes and never hands out), so
// a person reading their memories there is neither metered nor counted as their last use.
type Meter = { account: string; endUser: string } | null;
const UNMETERED_CLIENT = /^dashboard-/;
// A tool its person limited to some spaces (the control plane makes these tokens). Its limits name spaces of this brain,
// so it searches no linked brain, and it can't clear what the person's other tools taught this one.
const LIMITED_CLIENT = /^tool-/;
// Who a read is recorded against in read_access: how the caller signed in, and the account (the app, for an app's
// key) and end user it is metered to, whether or not it is metered.
type Reader = { actor: "agent-token" | "member-session"; account: string; endUser: string };
type ReadAction = "recall" | "search" | "list" | "get" | "history" | "map" | "export";
type Signed = { brain: OpenBrain; tenant: string; meter: Meter; reader: Reader; limited: boolean };

// One read of a brain, as read_access keeps it: the memories and the documents it returned.
export type Read = {
  id: string; at: string; actor: Reader["actor"] | "linked-brain"; account: string; endUser: string; link: string | null;
  action: ReadAction; memories: string[]; documents: string[];
};

// erased: the row adds up end users since erased, whose ids are not kept.
export type Usage = { hour: string; account: string; endUser: string | null; erased?: true; adds: number; searches: number; bytesAdded: number };

// What engramkit and OpenBrain hold of one end user, for a person asking for their data.
export type EndUserData = EndUserExport & {
  links: { a: string; b: string; weight: number; fired: number; lastFired: string }[];
  workingMemory: { session: string; used: string[]; notes: string[] }[];
};

const tenantKey = (caller: Caller) => JSON.stringify(typeof caller === "string" ? [caller, null] : [caller.token, caller.endUser ?? null]);
const documentsOf = (sections: FoundSection[]) => [...new Set(sections.map((s) => s.document))];
// OpenBrain's recheckOn is a UTC day, or "never".
const isDue = (m: Memory) => typeof m.recheckOn === "string" && m.recheckOn !== "never" && m.recheckOn <= new Date().toISOString().slice(0, 10);

const bytesOf = (m: Memory) => Buffer.byteLength(m.title) + Buffer.byteLength(m.content);

// Ties OpenBrain (long-term memory), Valkey (the session's working memory) and the link store together.
// Links are learned only from memories a session says it used, never from what a search merely returned.
export class Engram {
  private opts: EngramOptions;
  readonly openbrainUrl: string;
  private links: Links;
  // Keyed by token and end user, so one key's end users are never mistaken for each other.
  // documentsOn is whether the brain's documents are on, once a recall has asked.
  private tenants = new Map<string, Omit<Signed, "brain"> & { expires: number; documentsOn?: boolean }>();
  private tenantUrl: string;
  private jobs: ImportJobs;
  private slots: ImportSlots;
  constructor(opts: EngramOptions) {
    this.opts = opts;
    this.links = new Links(opts.db, opts.links);
    this.openbrainUrl = opts.openbrainUrl;
    this.tenantUrl = (opts.tenantUrl ?? opts.openbrainUrl).replace(/\/+$/, "");
    this.jobs = new ImportJobs(opts.db);
    this.slots = opts.imports ?? sharedSlots;
  }

  // space narrows the matches, and the memories linked to them, to one space the account sees. An OpenBrain from
  // before space= ignores it, so the matches are narrowed here too. Without space, each brain the person has linked is
  // searched at the same time, and what it found comes apart from their own memories, in linked: one block per brain,
  // marked untrusted. A person with no linked brain gets no linked key. The brain's documents, where they are on, are
  // searched at the same time too, and the sections that match come in documents, a key left out when none does.
  async recall(caller: Caller, { query, limit = 10, space }: { query: string; limit?: number; space?: string }): Promise<{ memories: Recalled[]; documents?: FoundSection[]; linked?: LinkedResult[] }> {
    const { brain, tenant, meter, reader, limited } = await this.signIn(caller);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECALL) throw new InvalidInput(`limit is a whole number from 1 to ${MAX_RECALL}`);
    if (space !== undefined) checkSpace(space);
    const others = space === undefined && !limited && this.opts.linked ? this.opts.linked.recall(tenant, query, limit) : Promise.resolve([]);
    // Each linked brain's failures are its own (it is reported unavailable), so this settles even if the person's own search fails.
    others.catch(() => {});
    const found = this.recallDocuments(caller, reader, query, space);
    const own = await this.recallOwn(brain, tenant, meter, { query, limit, space });
    const documents = await found;
    await this.recordRead(reader, "recall", own.map((m) => m.id), documentsOf(documents));
    const linked = await others;
    return { memories: own, ...(documents.length ? { documents } : {}), ...(linked.length ? { linked } : {}) };
  }

  // The sections of documents that match a recall, named doc:<id>, or none when documents are off, and never an error:
  // a search that fails, or takes longer than documentsTimeoutMs, leaves them out of the recall. Whether they are on is
  // asked once per sign-in. OpenBrain gives an app's end users no documents, so it isn't asked for theirs.
  private async recallDocuments(caller: Caller, reader: Reader, query: string, space?: string): Promise<FoundSection[]> {
    if (reader.endUser || !query.trim()) return [];
    const until = performance.now() + (this.opts.documentsTimeoutMs ?? DEFAULT_DOCUMENTS_TIMEOUT_MS);
    const brain = () => this.openbrain(caller, Math.max(1, Math.ceil(until - performance.now())));
    const signed = this.tenants.get(tenantKey(caller));
    try {
      const on = signed?.documentsOn ?? (await this.documentsOn(brain()));
      if (signed) signed.documentsOn = on;
      if (!on) return [];
      const sections = await brain().searchDocuments(query, space);
      return fitSections(sections.map((s) => ({ ...s, id: `doc:${s.id}` })));
    } catch (e) {
      // OpenBrain's client has logged why it failed.
      if (!(e instanceof OpenBrainError)) this.log(`documents left out of a recall: ${errorText(e)}`);
      return [];
    }
  }

  // An OpenBrain from before documents has no such route: there they are off.
  private async documentsOn(brain: OpenBrain): Promise<boolean> {
    try {
      return (await brain.documentSettings()).on === true;
    } catch (e) {
      if (e instanceof OpenBrainError && e.status === 404) return false;
      throw e;
    }
  }

  private async recallOwn(brain: OpenBrain, tenant: string, meter: Meter, { query, limit, space }: { query: string; limit: number; space?: string }) {
    const found = (await brain.search(query, Math.max(limit, 20), space)).filter((m) => space === undefined || m.space === space);
    await this.metered(meter, { searches: 1 });
    const roots = new Map<string, Memory>();
    for (const m of found) roots.set(await this.root(tenant, brain, m.id), m);
    const seeds = [...roots.keys()].map((id, i) => ({ id, score: 1 / (1 + i) }));
    const links = await this.links.neighbors(tenant, seeds.map((s) => s.id));
    const out: Recalled[] = [];
    for (const r of spread(seeds, links, this.opts.boost)) {
      if (out.length >= limit) break;
      const memory = roots.get(r.id) ?? (await this.current(tenant, brain, r.id));
      if (!memory || (space !== undefined && memory.space !== space)) continue;
      out.push({ ...memory, score: r.score, via: r.via.map((v) => ({ from: roots.get(v.from)?.id ?? v.from, weight: v.weight })) });
    }
    return out;
  }

  // Records that a session used these memories. Each is checked through the caller's token,
  // so a session can only link memories its account can see. A linked brain's memory (named brain:id) is never used
  // or linked, so nothing is learned across brains, and nor is a document's section (named doc:id); fromLinkedBrains
  // and fromDocuments say how many were left out.
  async use(caller: Caller, session: string, ids: string[], now = Date.now()) {
    const { brain, tenant } = await this.signIn(caller);
    checkSession(session);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_USE_IDS) throw new InvalidInput(`send between 1 and ${MAX_USE_IDS} ids`);
    ids.forEach(checkId);
    // A section's id reads as a linked brain's too, one named doc, so sections are taken out first.
    const memories = ids.filter((id) => !SECTION_ID.test(id));
    const own = memories.filter((id) => !LINKED_ID.test(id));
    const fromDocuments = ids.length - memories.length, fromLinkedBrains = memories.length - own.length;
    const roots: string[] = [];
    for (const id of own) roots.push(await this.root(tenant, brain, id));
    if (roots.length && !(await this.opts.working.use(tenant, session, roots, now))) throw new InvalidInput(`a session can use at most ${this.opts.working.maxUsed} distinct memories; end it and continue in a new one`);
    return { used: roots.length, ...(fromLinkedBrains ? { fromLinkedBrains } : {}), ...(fromDocuments ? { fromDocuments } : {}) };
  }

  // OpenBrain's writes, so one connection to engramkit is enough. A memory remembered during a session
  // counts as used in it, so new knowledge is linked to what the session drew on.
  async remember(caller: Caller, memory: NewMemory, session?: string) {
    const { brain, tenant, meter } = await this.signIn(caller);
    const created = await brain.remember(memory);
    await this.opts.db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $2) on conflict do nothing", [tenant, created.id]);
    await this.metered(meter, { adds: 1, bytes: bytesOf(created) });
    // The memory is stored either way; a session already at its limit just doesn't link it.
    if (session) await this.opts.working.use(tenant, session, [created.id]);
    return created;
  }

  async supersede(caller: Caller, id: string, memory: NewMemory) {
    const { brain, tenant, meter } = await this.signIn(caller);
    checkId(id);
    const root = await this.root(tenant, brain, id);
    const created = await brain.supersede(id, memory);
    await this.opts.db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $3) on conflict do nothing", [tenant, created.id, root]);
    await this.metered(meter, { adds: 1, bytes: bytesOf(created) });
    return created;
  }

  async retract(caller: Caller, id: string, reason: string, source: string) {
    const { brain, tenant } = await this.signIn(caller);
    checkId(id);
    const root = await this.root(tenant, brain, id);
    const retraction = await brain.retract(id, reason, source);
    await this.links.forget(tenant, root);
    return retraction;
  }

  async get(caller: Caller, id: string) {
    const { brain, reader } = await this.signIn(caller);
    checkId(id);
    const memory = await brain.get(id);
    await this.recordRead(reader, "get", [memory.id]);
    return memory;
  }

  // Every version of a memory the account can see, oldest first, as OpenBrain has them.
  async history(caller: Caller, id: string) {
    const { brain, reader } = await this.signIn(caller);
    checkId(id);
    const versions = await brain.history(id);
    await this.recordRead(reader, "history", versions.map((m) => m.id));
    return versions;
  }

  // The account's current memories as OpenBrain has them, a page at a time: newest first, or with a query, best match
  // first. space narrows them to one space the account sees. next is the offset of the following page, or null after
  // the last. An OpenBrain from before space= ignores it, so a page is narrowed here too; next still follows the page
  // OpenBrain sent, so a page left short by that is never taken for the last. Only a search is metered, as recall is.
  // due: only those past their recheck date, longest overdue first; an OpenBrain from before due= is narrowed the same way.
  async list(caller: Caller, { query, space, limit = 20, offset = 0, due = false }: { query?: string; space?: string; limit?: number; offset?: number; due?: boolean }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST) throw new InvalidInput(`limit is a whole number from 1 to ${MAX_LIST}`);
    if (!Number.isInteger(offset) || offset < 0 || offset > MAX_LIST_OFFSET) throw new InvalidInput(`offset is a whole number from 0 to ${MAX_LIST_OFFSET}`);
    if (query !== undefined && query.length > MAX_QUERY) throw new InvalidInput(`q is at most ${MAX_QUERY} characters`);
    if (space !== undefined) checkSpace(space);
    const { brain, meter, reader } = await this.signIn(caller);
    const page = await brain.list(limit, offset, { query: query || undefined, space, due });
    if (query) await this.metered(meter, { searches: 1 });
    const memories = page.filter((m) => (!space || m.space === space) && (!due || isDue(m)));
    await this.recordRead(reader, query ? "search" : "list", memories.map((m) => m.id));
    return { memories, next: page.length === limit ? offset + limit : null };
  }

  // The account's map: its newest current memories, up to limit, without their content, and the learned links among
  // them, strongest first. The memories are only those OpenBrain lists for this caller, and a link is on the map only
  // when both its memories are, so a link learned while the account was in a space it has since left never names that
  // space's memories. more says the account sees memories the map left out. Not metered: it is no search.
  async map(caller: Caller, { limit = DEFAULT_MAP }: { limit?: number } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MAP) throw new InvalidInput(`limit is a whole number from 1 to ${MAX_MAP}`);
    const { brain, tenant, reader } = await this.signIn(caller);
    const shown = new Map<string, Memory>();
    const size = Math.min(PAGE, limit + 1);
    let more = false;
    for (let offset = 0; ; offset += size) {
      const page = await brain.list(size, offset);
      for (const m of page) {
        // A memory seen twice, because the list shifted between pages, is on the map once.
        if (shown.has(m.id)) continue;
        if (shown.size === limit) { more = true; break; }
        shown.set(m.id, m);
      }
      if (more || page.length < size) break;
    }
    await this.recordRead(reader, "map", [...shown.keys()]);
    const roots = await this.roots(tenant, brain, [...shown.keys()]);
    const idOf = new Map([...roots].map(([id, root]) => [root, id]));
    const links = await this.links.among(tenant, [...idOf.keys()], MAX_MAP_LINKS);
    return {
      memories: [...shown.values()].map((m) => ({
        id: m.id, title: m.title, kind: m.kind, space: m.space, author: m.author ?? null, createdAt: m.createdAt, tags: m.tags,
      })),
      links: links.map((l) => ({ a: idOf.get(l.a)!, b: idOf.get(l.b)!, weight: l.weight, fired: l.fired, lastFired: l.lastFired.toISOString() })),
      more,
    };
  }

  // OpenBrain's spaces, passed through: OpenBrain decides who sees, makes and manages each. A name is checked before
  // OpenBrain is asked, since it goes into OpenBrain's URLs.
  async spaces(caller: Caller) {
    const { brain } = await this.signIn(caller);
    return { spaces: await brain.spaces() };
  }

  async space(caller: Caller, name: string) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    return brain.space(name);
  }

  // OpenBrain checks the fields; this only takes the ones it reads.
  async createSpace(caller: Caller, input: unknown) {
    if (!input || typeof input !== "object") throw new InvalidInput("send { name, label, members }");
    const { name, label, members } = input as NewSpace;
    const { brain } = await this.signIn(caller);
    return brain.createSpace({ name, label, members });
  }

  async relabelSpace(caller: Caller, name: string, label: string) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    return brain.relabelSpace(name, label);
  }

  async addSpaceMember(caller: Caller, name: string, person: string) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    return brain.addSpaceMember(name, person);
  }

  async setSpaceManager(caller: Caller, name: string, person: string) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    return brain.setSpaceManager(name, person);
  }

  // The space as the account still sees it, or null when it removed itself.
  async removeSpaceMember(caller: Caller, name: string, person: string) {
    checkSpace(name);
    if (typeof person !== "string" || !SPACE.test(person)) throw new InvalidInput("member is a person's account name");
    const { brain } = await this.signIn(caller);
    return brain.removeSpaceMember(name, person);
  }

  async archiveSpace(caller: Caller, name: string, archived: boolean) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    return brain.archiveSpace(name, archived);
  }

  async deleteSpace(caller: Caller, name: string) {
    checkSpace(name);
    const { brain } = await this.signIn(caller);
    await brain.deleteSpace(name);
  }

  // OpenBrain's documents, passed through: OpenBrain decides who sees, adds and deletes each, and who turns them on.
  // Their reads are recorded like those of memories, and a search is metered as one.
  async documentSettings(caller: Caller) {
    const { brain } = await this.signIn(caller);
    return brain.documentSettings();
  }

  // The next recall of everyone signed in here asks again whether documents are on; other processes find out at their
  // next sign-in.
  async turnDocuments(caller: Caller, on: unknown) {
    const { brain } = await this.signIn(caller);
    const settings = await brain.turnDocuments(on);
    for (const signed of this.tenants.values()) signed.documentsOn = undefined;
    return settings;
  }

  async documents(caller: Caller, page: { space?: string; after?: string; limit?: string; q?: string }) {
    const { brain, reader } = await this.signIn(caller);
    const found = await brain.documents(page);
    await this.recordRead(reader, "list", [], found.documents.map((d) => d.id));
    return found;
  }

  async addDocuments(caller: Caller, body: unknown) {
    const { brain } = await this.signIn(caller);
    return brain.addDocuments(body);
  }

  async deleteDocument(caller: Caller, id: string) {
    checkId(id);
    const { brain } = await this.signIn(caller);
    await brain.deleteDocument(id);
  }

  async deleteDocuments(caller: Caller, space: string | undefined) {
    const { brain } = await this.signIn(caller);
    return brain.deleteDocuments(space);
  }

  // The sites whose pages are documents: OpenBrain reads them, and decides who links, refreshes and removes each.
  async documentSites(caller: Caller) {
    const { brain } = await this.signIn(caller);
    return brain.documentSites();
  }

  async linkSite(caller: Caller, body: unknown) {
    const { brain } = await this.signIn(caller);
    return brain.linkSite(body);
  }

  async refreshSite(caller: Caller, id: string) {
    checkId(id);
    const { brain } = await this.signIn(caller);
    return brain.refreshSite(id);
  }

  async unlinkSite(caller: Caller, id: string) {
    checkId(id);
    const { brain } = await this.signIn(caller);
    await brain.unlinkSite(id);
  }

  async searchDocuments(caller: Caller, query: string, space?: string) {
    const { brain, meter, reader } = await this.signIn(caller);
    const sections = await brain.searchDocuments(query, space);
    await this.metered(meter, { searches: 1 });
    await this.recordRead(reader, "search", [], documentsOf(sections));
    return { sections };
  }

  async section(caller: Caller, id: string) {
    checkId(id);
    const { brain, reader } = await this.signIn(caller);
    const section = await brain.section(id);
    await this.recordRead(reader, "get", [], [section.document]);
    return section;
  }

  // The export itself doesn't name its documents' ids, so they are listed for the read log.
  async exportDocuments(caller: Caller) {
    const { brain, reader } = await this.signIn(caller);
    const exported = await brain.exportDocuments();
    const ids: string[] = [];
    for (let after: string | undefined; ;) {
      const page = await brain.documents({ after });
      ids.push(...page.documents.map((d) => d.id));
      if (!page.next) break;
      after = page.next;
    }
    await this.recordRead(reader, "export", [], ids);
    return exported;
  }

  async note(caller: Caller, session: string, text: string) {
    const { tenant } = await this.signIn(caller);
    checkSession(session);
    if (!(await this.opts.working.note(tenant, session, text))) throw new InvalidInput(`a session can keep at most ${this.opts.working.maxNotes} notes; end it and continue in a new one`);
  }

  async working(caller: Caller, session: string) {
    const { tenant } = await this.signIn(caller);
    return this.opts.working.peek(tenant, session);
  }

  // Ends a session: every pair of memories it used fires once, and its working memory is cleared.
  async consolidate(caller: Caller, session: string) {
    const { tenant } = await this.signIn(caller);
    return this.consolidateTenant(tenant, session);
  }

  // Consolidates every session with no activity since `cutoff` (ms since epoch).
  async sweep(cutoff: number) {
    let sessions = 0, pairs = 0;
    for (const { tenant, session } of await this.opts.working.idle(cutoff)) {
      sessions++;
      pairs += (await this.consolidateTenant(tenant, session)).pairs;
    }
    return { sessions, pairs };
  }

  async forget(caller: Caller, id: string) {
    const { brain, tenant } = await this.signIn(caller, { fresh: true });
    await this.links.forget(tenant, await this.root(tenant, brain, id));
  }

  // Deletes everything engramkit holds for this OpenBrain, for every account in it: learned links, lineage, imports
  // (their concepts go with them) and open working-memory sessions. Hosted engramkit calls it when a brain is deleted.
  // An import still running here stops at its next heartbeat, once it finds its job gone.
  async purge() {
    const prefix = `${this.tenantUrl}#`;
    await this.opts.db.query("delete from refusal where brain = $1", [this.tenantUrl]);
    await this.opts.db.query("select forget_read_access($1)", [this.tenantUrl]);
    for (const table of ["link", "lineage", "import_job"]) {
      await this.opts.db.query(`delete from ${table} where left(tenant, length($1)) = $1`, [prefix]);
    }
    for (const { tenant, session } of await this.opts.working.idle(Infinity)) {
      if (tenant.startsWith(prefix)) await this.opts.working.drain(tenant, session);
    }
    for (const [key, entry] of [...this.tenants]) if (entry.tenant.startsWith(prefix)) this.tenants.delete(key);
  }

  // For a removal request, once the brain has purged a memory: forgets those memory versions, and the history they
  // share, for every account in this OpenBrain. Their learned links, lineage and imported concepts are deleted, and they
  // are taken out of open sessions, whose notes are left as they are. Answers how many links, lineage rows, imported
  // concepts and sessions it took them out of. Running it again finds nothing more.
  async forgetPurged(ids: string[]) {
    const prefix = `${this.tenantUrl}#`;
    const mine = "left(tenant, length($1)) = $1";
    const { rows: roots } = await this.opts.db.query(`select distinct root from lineage where ${mine} and memory_id = any($2)`, [prefix, ids]);
    const gone = [...new Set([...ids, ...roots.map((r: { root: string }) => r.root)])];
    const deleted = async (sql: string) => (await this.opts.db.query(`${sql} returning 1`, [prefix, gone])).rows.length;
    const links = await deleted(`delete from link where ${mine} and (a = any($2) or b = any($2))`);
    const lineage = await deleted(`delete from lineage where ${mine} and (memory_id = any($2) or root = any($2))`);
    const imports = await deleted(`delete from import_concept where ${mine} and memory_id = any($2)`);
    let sessions = 0;
    for (const { tenant, session } of await this.opts.working.idle(Infinity)) {
      if (tenant.startsWith(prefix) && (await this.opts.working.forget(tenant, session, gone)) > 0) sessions++;
    }
    return { links, lineage, imports, sessions };
  }

  async reset(caller: Caller) {
    const { tenant, limited } = await this.signIn(caller, { fresh: true });
    if (limited) throw new InvalidInput("a tool limited to some spaces can't clear learned links");
    await this.links.reset(tenant);
  }

  async neighbors(caller: Caller, id: string) {
    const { brain, tenant } = await this.signIn(caller);
    return this.links.neighbors(tenant, [await this.root(tenant, brain, id)]);
  }

  // The account's current memories and learned links as an OKF bundle, of any size, a file at a time. The first pass,
  // done before this returns, keeps only each memory's root, title and kind, which other concepts' links and the index
  // files need; the files it returns read OpenBrain again for the content. The bundle is the memories current at the
  // first pass: one superseded since is written as it was then, and one OpenBrain no longer has is left out.
  async exportOkf(caller: Caller): Promise<AsyncGenerator<BundleFile>> {
    const { brain, tenant, reader } = await this.signIn(caller);
    const heads = new Map<string, ConceptHead>();
    for (let offset = 0; ; offset += PAGE) {
      const page = await brain.list(PAGE, offset);
      const roots = await this.roots(tenant, brain, page.map((m) => m.id));
      for (const m of page) heads.set(m.id, { root: roots.get(m.id)!, title: m.title, kind: m.kind });
      if (page.length < PAGE) break;
    }
    await this.recordRead(reader, "export", [...heads.keys()]);
    const account = tenant.slice(tenant.lastIndexOf("#") + 1);
    const related = relatedByRoot(new Map([...heads.values()].map((h) => [h.root, h])), await this.links.all(tenant));
    return this.bundleFiles(brain, `${account}'s memories`, heads, related);
  }

  private async *bundleFiles(brain: OpenBrain, title: string, heads: Map<string, ConceptHead>, related: Map<string, Related[]>) {
    const written = new Set<string>();
    const write = (m: Memory) => {
      const root = heads.get(m.id)!.root;
      written.add(m.id);
      return conceptFile({ ...m, root }, related.get(root) ?? []);
    };
    for (let offset = 0; ; offset += PAGE) {
      const page = await brain.list(PAGE, offset);
      // A memory made since the first pass is not in the bundle; one seen twice, because the list shifted, is written once.
      for (const m of page) if (heads.has(m.id) && !written.has(m.id)) yield write(m);
      if (page.length < PAGE) break;
    }
    // Memories superseded since the first pass, or moved to a page already read, are fetched one at a time.
    for (const id of heads.keys()) {
      if (written.has(id)) continue;
      const m = await brain.get(id).catch((e) => {
        if (e instanceof OpenBrainError && e.status === 404) return null;
        throw e;
      });
      if (m) yield write(m);
    }
    yield* indexFiles(title, [...heads].filter(([id]) => written.has(id)).map(([, h]) => h));
  }

  // Reads an OKF bundle into the account in the background, and returns the import's status at once. The whole bundle
  // is read first, so one that can't be is refused (BundleError) before anything starts. Concepts become memories
  // (unless they are already this account's memories, from its own export), then links become learned links.
  // The import runs in this process, with the caller's token held in memory only. Each concept's outcome is recorded
  // as it is written, so sending the same bundle again continues an import that failed or was interrupted, and names
  // one that is running or done, without writing any concept twice. They go to the caller's own space, or the one named.
  async importOkf(caller: Caller, files: BundleFile[], space?: string): Promise<ImportJob> {
    await this.importSpace(caller, space);
    const { brain, tenant, meter, reader, limited } = await this.signIn(caller);
    const bundle = fromBundle(files);
    const hash = bundleHash(files, space);
    const found = await this.jobs.find(tenant, hash);
    if (found?.status === "running" || found?.status === "done") return (await this.jobs.status(tenant, found.id))!;
    await this.jobs.refuseWhileRunning(tenant);
    this.slots.take();
    const runner = randomUUID();
    let job: string;
    try {
      job = await this.jobs.start(tenant, hash, bundle.concepts.length, runner);
    } catch (e) {
      this.slots.release();
      throw e;
    }
    void this.runImport({ brain, tenant, meter, reader, limited }, job, runner, bundle, space).finally(() => this.slots.release());
    return (await this.jobs.status(tenant, job))!;
  }

  // Refuses, before a bundle is read, a space the caller can't import into.
  async importSpace(caller: Caller, space: string | undefined) {
    if (space !== undefined) checkSpace(space);
    const { brain } = await this.signIn(caller);
    if (space !== undefined && !(await brain.spaces()).some((s) => s.name === space && s.role !== "admin" && !s.archived))
      throw new InvalidInput("space: your own, or a shared space you are in that isn't archived, by its name");
  }

  // The caller's latest imports.
  async imports(caller: Caller): Promise<ImportJob[]> {
    const { tenant } = await this.signIn(caller);
    return this.jobs.latest(tenant);
  }

  // An import's status, or null if it isn't one of this account's.
  async importStatus(caller: Caller, id: string): Promise<ImportJob | null> {
    const { tenant } = await this.signIn(caller);
    return this.jobs.status(tenant, id);
  }

  // Runs an import to its end, unless another process takes it over. It never throws: how it ended is on the job.
  private async runImport(signed: Signed, job: string, runner: string, { concepts, links }: ReturnType<typeof fromBundle>, space?: string) {
    const { tenant } = signed;
    let ours = true;
    const heartbeat = setInterval(() => {
      this.jobs.beat(tenant, job, runner).then((still) => { ours &&= still; }, (e) => this.log(`import ${job}: heartbeat failed: ${errorText(e)}`));
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      const begun = await this.jobs.begun(tenant, job), written = await this.jobs.written(tenant, job);
      const rootOf = new Map<string, string>();
      for (const c of concepts) {
        if (!ours) return;
        const root = await this.importConcept(signed, job, c, begun.get(c.path), c.root ? written.get(conceptEnd(c.root)) : undefined, space);
        if (root) rootOf.set(c.path, root);
      }
      let linked = 0;
      for (const l of links) {
        if (!ours) return;
        const a = rootOf.get(l.from), b = rootOf.get(l.to);
        if (!a || !b) continue;
        await this.links.absorb(tenant, a, b, l.weight);
        linked++;
      }
      await this.jobs.finish(tenant, job, runner, linked);
    } catch (e) {
      // OpenBrain's errors carry messages written for callers; anything else is logged, and the caller told less.
      if (!(e instanceof OpenBrainError)) this.log(`import ${job} failed: ${errorText(e)}`);
      await this.jobs.fail(tenant, job, runner, e instanceof OpenBrainError ? e.message : "internal error")
        .catch((f) => this.log(`import ${job}: its failure could not be recorded: ${errorText(f)}`));
    } finally {
      clearInterval(heartbeat);
    }
  }

  // Imports one concept and returns the root of the memory it is now, or null if OpenBrain refused it. earlier is the
  // memory another import wrote for it.
  private async importConcept({ brain, tenant, meter }: Signed, job: string, c: Concept, begun: Begun | undefined, earlier?: string, space?: string): Promise<string | null> {
    if (begun?.outcome) return begun.outcome === "skipped" ? null : begun.memoryId;
    for (const root of [c.root, earlier]) {
      if (!root || !(await this.current(tenant, brain, root))) continue;
      await this.jobs.record(tenant, job, c.path, "existing", root, null);
      return root;
    }
    // Begun but never recorded: the process that began it stopped, perhaps after OpenBrain had stored it.
    let id = begun ? await this.findImported(brain, job, c.path, begun.startedAt) : null;
    if (!begun) await this.jobs.begin(tenant, job, c.path);
    if (!id) {
      try {
        const created = await brain.remember({
          space,
          title: c.title.slice(0, 200), content: c.content || c.title, kind: c.kind, tags: c.tags.slice(0, 20),
          source: IMPORT_SOURCE, metadata: { okf_path: c.path, okf_import: job }, ...c.trust,
        });
        id = created.id;
        await this.metered(meter, { adds: 1, bytes: bytesOf(created) });
      } catch (e) {
        if (!(e instanceof OpenBrainError) || !REFUSED.has(e.status)) throw e;
        await this.jobs.record(tenant, job, c.path, "skipped", null, e.message);
        return null;
      }
    }
    await this.opts.db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $2) on conflict do nothing", [tenant, id]);
    await this.jobs.record(tenant, job, c.path, "created", id, null);
    return id;
  }

  // The memory this import wrote for a concept, found by the job and path stamped on it, or null. Only imported
  // memories written since shortly before the concept was begun are read.
  private async findImported(brain: OpenBrain, job: string, path: string, startedAt: Date): Promise<string | null> {
    const since = new Date(startedAt.getTime() - CLOCK_SKEW_MS);
    for (let offset = 0; ; offset += PAGE) {
      const page = await brain.list(PAGE, offset, { source: IMPORT_SOURCE, since });
      const found = page.find((m) => m.metadata?.okf_import === job && m.metadata?.okf_path === path);
      if (found) return found.id;
      if (page.length < PAGE) return null;
    }
  }

  // Asks OpenBrain whose token this is, and trusts the answer for tokenTtlMs. `fresh` asks again regardless: for calls
  // that delete what engramkit holds, which a token OpenBrain no longer accepts must not be able to do. An end user's
  // records are filed under its own OpenBrain account, so each end user of one key keeps its own links, lineage and
  // working memory. An app's key acting for no end user reaches no memories, so it is refused here.
  async signIn(caller: Caller, { fresh = false } = {}): Promise<Signed> {
    const brain = this.openbrain(caller);
    const now = (this.opts.now ?? Date.now)();
    const key = tenantKey(caller);
    const cached = this.tenants.get(key);
    if (cached && !fresh && cached.expires > now) return { brain, tenant: cached.tenant, meter: cached.meter, reader: cached.reader, limited: cached.limited };
    this.tenants.delete(key);
    const who = await brain.whoami();
    if (who.app && !who.endUser) throw new InvalidInput("an app's key acts for one of its end users: name it in X-End-User");
    const tenant = `${this.tenantUrl}#${who.account}`;
    const session = !!who.client && UNMETERED_CLIENT.test(who.client);
    const limited = !!who.client && LIMITED_CLIENT.test(who.client);
    const reader: Reader = { actor: session ? "member-session" : "agent-token", account: who.app ?? who.account, endUser: who.endUser ?? "" };
    const meter = session ? null : { account: reader.account, endUser: reader.endUser };
    if (this.tenants.size > 10_000) this.tenants.clear();
    this.tenants.set(key, { tenant, meter, reader, limited, expires: now + (this.opts.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS) });
    return { brain, tenant, meter, reader, limited };
  }

  // The app's end users, through OpenBrain, with the app's own key. engramkit keeps nothing about them.
  // A key acting for an end user is passed on as it is, for OpenBrain to refuse.
  async createEndUser(caller: Caller, id: unknown): Promise<{ endUser: EndUser; created: boolean }> {
    checkEndUser(id);
    return this.openbrain(caller).createEndUser(id);
  }

  async listEndUsers(caller: Caller, page: { limit?: number; after?: string }) {
    if (page.after !== undefined) checkEndUser(page.after);
    if (page.limit !== undefined && !Number.isInteger(page.limit)) throw new InvalidInput("limit is a whole number");
    return this.openbrain(caller).listEndUsers(page);
  }

  async getEndUser(caller: Caller, id: string) {
    checkEndUser(id);
    return this.openbrain(caller).getEndUser(id);
  }

  async setEndUserDisabled(caller: Caller, id: string, disabled: boolean) {
    checkEndUser(id);
    return this.openbrain(caller).setEndUserDisabled(id, disabled);
  }

  // Everything held of one of the app's end users: from OpenBrain, every version of its memories and its events; from
  // engramkit, its learned links and its open sessions' working memory.
  async exportEndUser(caller: Caller, id: string): Promise<EndUserData> {
    checkEndUser(id);
    const brain = this.openbrain(caller);
    const data = await brain.exportEndUser(id);
    const app = (await brain.whoami()).account;
    await this.recordRead({ actor: "agent-token", account: app, endUser: id }, "export", data.memories.map((m) => String(m.id)));
    const tenant = `${this.tenantUrl}#${data.endUser.account}`;
    const links = (await this.links.all(tenant)).map((l) => ({ a: l.a, b: l.b, weight: l.weight, fired: l.fired, lastFired: l.lastFired.toISOString() }));
    const workingMemory = [];
    for (const { session } of await this.sessionsOf(tenant)) workingMemory.push({ session, ...(await this.opts.working.peek(tenant, session)) });
    return { ...data, links, workingMemory };
  }

  // Erases one of the app's end users, everywhere: it is disabled in OpenBrain first, so no new call acts for it;
  // engramkit's links, lineage, imports and working memory of it are deleted; OpenBrain erases its memories, events
  // and account; and its usage rows are kept with its id taken out (ERASED), for billing. engramkit's records are
  // cleared again once OpenBrain has erased it, for a call that was already under way. A failure partway can be retried.
  async eraseEndUser(caller: Caller, id: string) {
    checkEndUser(id);
    const brain = this.openbrain(caller);
    const { account } = await brain.getEndUser(id);
    const app = (await brain.whoami()).account;
    const tenant = `${this.tenantUrl}#${account}`;
    await brain.setEndUserDisabled(id, true);
    await this.forgetTenant(tenant, app, id);
    const erased = await brain.eraseEndUser(id);
    await this.forgetTenant(tenant, app, id);
    return erased;
  }

  private async forgetTenant(tenant: string, app: string, id: string) {
    for (const table of ["link", "lineage", "import_concept", "import_job"]) await this.opts.db.query(`delete from ${table} where tenant = $1`, [tenant]);
    for (const { session } of await this.sessionsOf(tenant)) await this.opts.working.drain(tenant, session);
    for (const [key, entry] of [...this.tenants]) if (entry.tenant === tenant) this.tenants.delete(key);
    await this.opts.db.query("select forget_read_access($1, $2, $3)", [this.tenantUrl, app, id]);
    await this.opts.db.query(
      `with gone as (delete from usage where brain = $1 and account = $2 and end_user = $3 returning hour, adds, searches, bytes_added)
       insert into usage (hour, brain, account, end_user, adds, searches, bytes_added)
       select hour, $1, $2, $4, sum(adds), sum(searches), sum(bytes_added) from gone group by hour
       on conflict (brain, hour, account, end_user) do update set adds = usage.adds + excluded.adds,
         searches = usage.searches + excluded.searches, bytes_added = usage.bytes_added + excluded.bytes_added`,
      [this.tenantUrl, app, id, ERASED],
    );
  }

  private async sessionsOf(tenant: string) {
    return (await this.opts.working.idle(Infinity)).filter((s) => s.tenant === tenant);
  }

  // This OpenBrain's metered usage, by hour, account and end user, from `since` up to `until`. A page holds at most
  // `limit` rows (default 1000); `next`, passed back as `after`, gets the next.
  async usage({ since, until, after, limit = 1000 }: { since: Date; until?: Date; after?: string; limit?: number }): Promise<{ usage: Usage[]; next: string | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_USAGE_PAGE) throw new InvalidInput(`limit is a whole number from 1 to ${MAX_USAGE_PAGE}`);
    let from: [string, string, string] | null = null;
    if (after !== undefined) {
      try {
        from = JSON.parse(Buffer.from(after, "base64url").toString("utf8"));
      } catch {}
      if (!Array.isArray(from) || from.length !== 3 || !from.every((v) => typeof v === "string") || Number.isNaN(Date.parse(from[0]))) {
        throw new InvalidInput("after is the next value of an earlier page");
      }
    }
    const { rows } = await this.opts.db.query(
      `select hour, account, end_user, adds, searches, bytes_added from usage
       where brain = $1 and hour >= $2 and ($3::timestamptz is null or hour < $3)
         and ($4::timestamptz is null or (hour, account collate "C", end_user collate "C") > ($4, $5::text collate "C", $6::text collate "C"))
       order by hour, account collate "C", end_user collate "C" limit $7`,
      [this.tenantUrl, since, until ?? null, from?.[0] ?? null, from?.[1] ?? null, from?.[2] ?? null, limit],
    );
    const usage = rows.map((r) => ({
      hour: new Date(r.hour).toISOString(), account: r.account, endUser: r.end_user === ERASED ? null : r.end_user || null,
      ...(r.end_user === ERASED ? { erased: true as const } : {}),
      adds: Number(r.adds), searches: Number(r.searches), bytesAdded: Number(r.bytes_added),
    }));
    const last = rows.at(-1);
    const next = rows.length === limit ? Buffer.from(JSON.stringify([new Date(last.hour).toISOString(), last.account, last.end_user])).toString("base64url") : null;
    return { usage, next };
  }

  // This OpenBrain's reads, newest first, a page of at most `limit` (default 100); `next`, passed back as `before`,
  // gets the older ones.
  async reads({ before, limit = 100 }: { before?: string; limit?: number } = {}): Promise<{ reads: Read[]; next: string | null }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READS_PAGE) throw new InvalidInput(`limit is a whole number from 1 to ${MAX_READS_PAGE}`);
    if (before !== undefined && !/^[1-9][0-9]{0,18}$/.test(before)) throw new InvalidInput("before is the next value of an earlier page");
    const { rows } = await this.opts.db.query(
      `select id::text, at, actor, account, end_user, link, action, memories, documents from read_access
       where brain = $1 and ($2::bigint is null or id < $2) order by read_access.id desc limit $3`,
      [this.tenantUrl, before ?? null, limit],
    );
    const reads = rows.map((r) => ({
      id: r.id, at: new Date(r.at).toISOString(), actor: r.actor, account: r.account, endUser: r.end_user, link: r.link,
      action: r.action, memories: r.memories, documents: r.documents,
    }));
    return { reads, next: rows.length === limit ? rows.at(-1).id : null };
  }

  // Each account's (each app key's, or person's) last metered hour and its totals, every end user together: what a
  // list of developer keys shows as last used.
  async accounts(): Promise<{ account: string; lastUsed: string; adds: number; searches: number; bytesAdded: number }[]> {
    const { rows } = await this.opts.db.query(
      `select account, max(hour) as last, sum(adds) as adds, sum(searches) as searches, sum(bytes_added) as bytes
       from usage where brain = $1 group by account order by account collate "C"`, [this.tenantUrl]);
    return rows.map((r) => ({ account: r.account, lastUsed: new Date(r.last).toISOString(), adds: Number(r.adds), searches: Number(r.searches), bytesAdded: Number(r.bytes) }));
  }

  private openbrain(caller: Caller, timeoutMs?: number) {
    const { token, endUser } = typeof caller === "string" ? { token: caller, endUser: undefined } : caller;
    if (endUser !== undefined) checkEndUser(endUser);
    return new OpenBrain(this.opts.openbrainUrl, token, this.opts.log, endUser, timeoutMs);
  }

  // Adds to the caller's count for the current hour.
  // Counts a request OpenBrain refused (401, 403 or 404) against this brain, by the hour, under the account the caller
  // signed in as (the app, for an app's key), or '' when the token itself was refused. The account page's own tokens
  // aren't counted: the control plane counts their refusals itself. Nothing about what was asked for is kept.
  async noteRefusal(caller: Caller, status: number) {
    const kind = status === 401 ? "token-refused" : status === 403 ? "forbidden" : status === 404 ? "not-found" : null;
    if (!kind) return;
    const signed = this.tenants.get(tenantKey(caller));
    if (signed && !signed.meter) return;
    const account = status === 401 || !signed ? "" : signed.meter!.account;
    const hour = new Date(Math.floor((this.opts.now ?? Date.now)() / HOUR_MS) * HOUR_MS);
    await this.opts.db.query(
      `insert into refusal (hour, brain, account, kind, count) values ($1, $2, $3, $4, 1)
       on conflict (brain, hour, account, kind) do update set count = refusal.count + 1`, [hour, this.tenantUrl, account, kind]);
  }

  // The refusals counted since an hour, for the control plane; ones older than 30 days are forgotten as they are read.
  async refusals(since: Date): Promise<{ hour: string; account: string; kind: string; count: number }[]> {
    await this.opts.db.query("delete from refusal where brain = $1 and hour < $2", [this.tenantUrl, new Date((this.opts.now ?? Date.now)() - 30 * 86_400_000)]);
    const { rows } = await this.opts.db.query(
      "select hour, account, kind, count from refusal where brain = $1 and hour >= $2 order by hour, account, kind limit 10000", [this.tenantUrl, since]);
    return rows.map((r) => ({ hour: new Date(r.hour).toISOString(), account: r.account, kind: r.kind, count: Number(r.count) }));
  }

  // The account a person's call is made as, for setting a reminder: an app's end user isn't a person with an account
  // page, so its key is refused.
  async personOf(caller: Caller): Promise<string> {
    if (typeof caller !== "string" && caller.endUser !== undefined) throw new InvalidInput("reminders are for people, not an app's end users");
    const { tenant, meter } = await this.signIn(caller);
    if (meter && meter.endUser) throw new InvalidInput("reminders are for people, not an app's end users");
    return tenant.slice(this.tenantUrl.length + 1);
  }

  private async metered(meter: Meter, { adds = 0, searches = 0, bytes = 0 }: { adds?: number; searches?: number; bytes?: number }) {
    if (!meter) return;
    const hour = new Date(Math.floor((this.opts.now ?? Date.now)() / HOUR_MS) * HOUR_MS);
    await this.opts.db.query(
      `insert into usage (hour, brain, account, end_user, adds, searches, bytes_added) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (brain, hour, account, end_user) do update set adds = usage.adds + excluded.adds,
         searches = usage.searches + excluded.searches, bytes_added = usage.bytes_added + excluded.bytes_added`,
      [hour, this.tenantUrl, meter.account, meter.endUser, adds, searches, bytes],
    );
  }

  // Records a read before its memories and documents go back, so none goes back unrecorded.
  private async recordRead(reader: Reader, action: ReadAction, memories: string[], documents: string[] = []) {
    await this.opts.db.query(
      "insert into read_access (brain, actor, account, end_user, action, memories, documents) values ($1, $2, $3, $4, $5, $6, $7)",
      [this.tenantUrl, reader.actor, reader.account, reader.endUser, action, memories, documents],
    );
  }

  private log(line: string) {
    (this.opts.log ?? console.error)(line);
  }

  private async consolidateTenant(tenant: string, session: string) {
    const { used } = await this.opts.working.drain(tenant, session);
    await this.links.reinforce(tenant, used);
    return { used: used.length, pairs: (used.length * (used.length - 1)) / 2 };
  }

  // The first version of the memory's history.
  private async root(tenant: string, brain: OpenBrain, id: string): Promise<string> {
    return (await this.roots(tenant, brain, [id])).get(id)!;
  }

  // The first version of each memory's history, from lineage in one query and from OpenBrain for versions not seen
  // before. Cached, since a version's history never changes.
  private async roots(tenant: string, brain: OpenBrain, ids: string[]): Promise<Map<string, string>> {
    const { rows } = await this.opts.db.query("select memory_id, root from lineage where tenant = $1 and memory_id = any($2)", [tenant, ids]);
    const roots = new Map<string, string>(rows.map((r) => [r.memory_id, r.root]));
    for (const id of ids) {
      if (roots.has(id)) continue;
      const history = await brain.history(id);
      if (history.length === 0) throw new OpenBrainError(404, "not found in OpenBrain.");
      const root = history[0]!.id;
      for (const v of history)
        await this.opts.db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $3) on conflict do nothing", [tenant, v.id, root]);
      roots.set(id, root);
    }
    return roots;
  }

  // The current version of a history, or null (and its links forgotten) once it is retracted or out of reach.
  private async current(tenant: string, brain: OpenBrain, root: string): Promise<Memory | null> {
    let history: Memory[];
    try {
      history = await brain.history(root);
    } catch (e) {
      if (e instanceof OpenBrainError && e.status === 404) return null;
      throw e;
    }
    const last = history.at(-1);
    if (!last) return null;
    for (const v of history)
      await this.opts.db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $3) on conflict do nothing", [tenant, v.id, root]);
    if (last.kind !== "retraction") return last;
    await this.links.forget(tenant, root);
    return null;
  }
}

// A memory id goes into OpenBrain's URLs, so it must be text that can be put in one: a lone surrogate can't.
function checkId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length < 1 || id.length > MAX_ID || !id.isWellFormed()) throw new InvalidInput(`each memory id is text of 1 to ${MAX_ID} characters`);
}

function checkSpace(space: unknown): asserts space is string {
  if (typeof space !== "string" || !SPACE.test(space)) throw new InvalidInput(SPACE_RULE);
}

function checkEndUser(id: unknown): asserts id is string {
  if (typeof id !== "string" || !END_USER_ID.test(id)) throw new InvalidInput("X-End-User is the app's id for an end user: 1 to 128 printable ASCII characters, no spaces");
}

function checkSession(session: unknown): asserts session is string {
  if (typeof session !== "string" || session.length < 1 || session.length > MAX_SESSION) throw new InvalidInput(`session is a string of 1 to ${MAX_SESSION} characters`);
}
