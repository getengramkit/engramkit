import { errorText, routeOf } from "./log.ts";

// The parts of OpenBrain's REST API engramkit uses. Every call carries the caller's own OpenBrain token (and, for an
// app's key, the end user it acts for), so engramkit sees exactly what that account may see and nothing more.

// What a memory says about itself besides its text: how it is known, how it turned out, what it rests on, and when and
// where it holds. OpenBrain checks them; engramkit passes them through. Absent from a memory without them, and from an
// OpenBrain from before they existed.
export const TRUST_FIELDS = ["recheckOn", "basis", "confidence", "outcome", "evidence", "scope", "effectiveFrom", "effectiveTo", "reopenWhen"] as const;
export type TrustFields = { [K in (typeof TRUST_FIELDS)[number]]?: unknown };
export const trustFieldsOf = (from: Record<string, unknown>): TrustFields =>
  Object.fromEntries(TRUST_FIELDS.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));

export type Memory = TrustFields & {
  id: string;
  title: string;
  content: string;
  kind: string;
  tags: string[];
  source: string;
  space: string;
  createdAt: string;
  supersededBy: string | null;
  metadata: Record<string, unknown>;
  // The person who wrote this version; null before OpenBrain recorded authors, and absent from an OpenBrain older still.
  author?: string | null;
  // Those fields in a few words, for search results.
  qualifiers?: string;
};

export type NewMemory = TrustFields & {
  title: string; content: string; kind: string; tags?: string[]; source: string;
  metadata?: Record<string, unknown>; space?: string;
};

// Who a token signs in as. app is set for an app's key; endUser too when the key acts for one of its end users, and
// account is then the end user's own account.
// client: the client a client token was made for, or null for a person's own token.
export type Identity = { account: string; app: string | null; endUser: string | null; client: string | null };

export type EndUser = { id: string; account: string; disabled: boolean; createdAt: string };

// Everything OpenBrain holds of one end user: every version of its memories, oldest first, and its events.
export type EndUserExport = { endUser: EndUser; memories: Record<string, unknown>[]; events: Record<string, unknown>[] };

// A space the account can see, as OpenBrain lists it: its own (kind personal), or a shared one it is in or manages.
export type Space = {
  name: string; label: string | null; kind: "personal" | "household" | "space"; role: "own" | "manager" | "member" | "admin";
  manager: string | null; members: string[]; archived: boolean; canManage: boolean; memories: number | null;
};

export type NewSpace = { name: string; label: string; members?: string[] };

// Whether the brain's documents are on, whether the caller may change that, how many the brain holds and may hold, and the
// month's allowance of docs work: null when there is none, resets the date its count starts again (UTC).
export type DocumentSettings = { on: boolean; canChange: boolean; documents: number; sections: number; waiting: number; limit: number | null; allowance: { used: number; limit: number; resets: string } | null };
export type DocumentPage = { documents: { id: string; [field: string]: unknown }[]; next: string | null };
// A section of a document as a search finds it: passage is the part that matches best. A section with no heading of its
// own has "". One of a page of a linked site has the page's address, url.
export type FoundSection = { id: string; document: string; space: string; path: string; url?: string; title: string; heading: string; passage: string };
export type Section = Omit<FoundSection, "passage"> & { body: string };

export class OpenBrainError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class OpenBrain {
  readonly url: string;
  private token: string;
  private endUser: string | undefined;
  // Where details go that callers aren't told (addresses, upstream error bodies). Never given a token.
  private log: (line: string) => void;
  private timeoutMs: number;
  // timeoutMs: how long a request waits for an answer. A cold-stopped host can take about 17 s to answer its first
  // request, so the default waits well past that; a linked brain's search waits far less (src/linked.ts).
  constructor(url: string, token: string, log: (line: string) => void = console.error, endUser?: string, timeoutMs = 45_000) {
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.endUser = endUser;
    this.log = log;
    this.timeoutMs = timeoutMs;
  }

  // Whose token this is. An answer without an account name, or naming an end user other than the one asked for, is
  // refused, so no token is ever filed under a made-up account.
  async whoami(): Promise<Identity> {
    const answer = (await this.request("GET", "/api/whoami")) as { account?: unknown; app?: unknown; endUser?: unknown; client?: unknown } | null;
    const account = answer?.account, app = answer?.app ?? null, endUser = this.endUser ?? null;
    const appOk = app === null ? endUser === null : typeof app === "string" && app !== "";
    if (typeof account === "string" && account && appOk && (answer?.endUser ?? null) === endUser) {
      return { account, app: app as string | null, endUser, client: typeof answer?.client === "string" ? answer.client : null };
    }
    // The names of its fields only: their values are account names, which can be people's.
    const fields = answer && typeof answer === "object" ? Object.keys(answer).filter((k) => /^[A-Za-z]{1,30}$/.test(k)).join(", ") : typeof answer;
    this.log(`openbrain GET /api/whoami answered without an account name (${fields || "no fields"})`);
    throw new OpenBrainError(502, "OpenBrain did not say whose token this is.");
  }

  // An app's end users, managed with the app's own key (acting for no end user). created says whether it is new.
  async createEndUser(id: string): Promise<{ endUser: EndUser; created: boolean }> {
    const { status, body } = await this.send("POST", "/api/end-users", { id });
    return { endUser: body as EndUser, created: status === 201 };
  }

  async listEndUsers({ limit, after }: { limit?: number; after?: string }): Promise<{ endUsers: EndUser[]; next: string | null }> {
    const p = new URLSearchParams();
    if (limit !== undefined) p.set("limit", String(limit));
    if (after !== undefined) p.set("after", after);
    return (await this.request("GET", `/api/end-users?${p}`)) as { endUsers: EndUser[]; next: string | null };
  }

  async getEndUser(id: string): Promise<EndUser> {
    return (await this.request("GET", `/api/end-users/${encodeURIComponent(id)}`)) as EndUser;
  }

  async exportEndUser(id: string): Promise<EndUserExport> {
    return (await this.request("GET", `/api/end-users/${encodeURIComponent(id)}/export`)) as EndUserExport;
  }

  async eraseEndUser(id: string): Promise<{ id: string; account: string; erased: true }> {
    return (await this.request("DELETE", `/api/end-users/${encodeURIComponent(id)}`)) as { id: string; account: string; erased: true };
  }

  async setEndUserDisabled(id: string, disabled: boolean): Promise<EndUser> {
    return (await this.request("POST", `/api/end-users/${encodeURIComponent(id)}/${disabled ? "disable" : "enable"}`)) as EndUser;
  }

  async search(query: string, limit: number, space?: string): Promise<Memory[]> {
    const p = new URLSearchParams({ q: query, limit: String(limit) });
    if (space) p.set("space", space);
    return (await this.request("GET", `/api/memories?${p}`)) as Memory[];
  }

  // Current memories, newest first, a page at a time (OpenBrain allows up to 200 per page): all of them, or those from
  // one source written since a moment, or one space's, or, with a query, those matching it, best match first. due: only
  // those past their recheck date, longest overdue first.
  async list(limit: number, offset: number, { source, since, space, query, due }: { source?: string; since?: Date; space?: string; query?: string; due?: boolean } = {}): Promise<Memory[]> {
    const p = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (source) p.set("source", source);
    if (since) p.set("since", since.toISOString());
    if (due) p.set("due", "true");
    if (space) p.set("space", space);
    if (query) p.set("q", query);
    return (await this.request("GET", `/api/memories?${p}`)) as Memory[];
  }

  // Oldest first, ending with the current version, or with a retraction.
  async history(id: string): Promise<Memory[]> {
    return (await this.request("GET", `/api/memories/${encodeURIComponent(id)}/history`)) as Memory[];
  }

  async remember(memory: NewMemory): Promise<Memory> {
    return (await this.request("POST", "/api/memories", memory)) as Memory;
  }

  async get(id: string): Promise<Memory> {
    return (await this.request("GET", `/api/memories/${encodeURIComponent(id)}`)) as Memory;
  }

  async supersede(id: string, memory: NewMemory): Promise<Memory> {
    return (await this.request("POST", `/api/memories/${encodeURIComponent(id)}/supersede`, memory)) as Memory;
  }

  async retract(id: string, reason: string, source: string): Promise<Memory> {
    return (await this.request("POST", `/api/memories/${encodeURIComponent(id)}/retract`, { reason, source })) as Memory;
  }

  async spaces(): Promise<Space[]> {
    return ((await this.request("GET", "/api/spaces")) as { spaces: Space[] }).spaces;
  }

  async space(name: string): Promise<Space> {
    return (await this.request("GET", `/api/spaces/${encodeURIComponent(name)}`)) as Space;
  }

  async createSpace(space: NewSpace): Promise<Space> {
    return (await this.request("POST", "/api/spaces", space)) as Space;
  }

  async relabelSpace(name: string, label: string): Promise<Space> {
    return (await this.request("POST", `/api/spaces/${encodeURIComponent(name)}/rename`, { label })) as Space;
  }

  async addSpaceMember(name: string, person: string): Promise<Space> {
    return (await this.request("POST", `/api/spaces/${encodeURIComponent(name)}/members`, { name: person })) as Space;
  }

  // Hands the space to another of its members.
  async setSpaceManager(name: string, person: string): Promise<Space> {
    return (await this.request("POST", `/api/spaces/${encodeURIComponent(name)}/manager`, { name: person })) as Space;
  }

  // The space as the account still sees it, or null when the account removed itself and no longer sees it.
  async removeSpaceMember(name: string, person: string): Promise<Space | null> {
    return (await this.request("DELETE", `/api/spaces/${encodeURIComponent(name)}/members/${encodeURIComponent(person)}`)) as Space | null;
  }

  async archiveSpace(name: string, archived: boolean): Promise<Space> {
    return (await this.request("POST", `/api/spaces/${encodeURIComponent(name)}/${archived ? "archive" : "unarchive"}`)) as Space;
  }

  async deleteSpace(name: string): Promise<void> {
    await this.request("DELETE", `/api/spaces/${encodeURIComponent(name)}`);
  }

  async documentSettings(): Promise<DocumentSettings> {
    return (await this.request("GET", "/api/documents/settings")) as DocumentSettings;
  }

  async turnDocuments(on: unknown): Promise<DocumentSettings> {
    return (await this.request("PUT", "/api/documents/settings", { on })) as DocumentSettings;
  }

  async documents(page: { space?: string; after?: string; limit?: string; q?: string }): Promise<DocumentPage> {
    return (await this.request("GET", `/api/documents?${params(page)}`)) as DocumentPage;
  }

  async addDocuments(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/documents", body);
  }

  async deleteDocument(id: string): Promise<void> {
    await this.request("DELETE", `/api/documents/${encodeURIComponent(id)}`);
  }

  // Every document the caller may delete, in one space or, without one, in all of them.
  async deleteDocuments(space: string | undefined): Promise<unknown> {
    return this.request("DELETE", `/api/documents?${params({ space })}`);
  }

  async searchDocuments(q: string, space?: string): Promise<FoundSection[]> {
    return ((await this.request("GET", `/api/documents/search?${params({ q, space })}`)) as { sections: FoundSection[] }).sections;
  }

  async section(id: string): Promise<Section> {
    return (await this.request("GET", `/api/documents/sections/${encodeURIComponent(id)}`)) as Section;
  }

  async exportDocuments(): Promise<unknown> {
    return this.request("GET", "/api/documents/export");
  }

  // The documentation sites linked, whose pages are documents: each with how its reading went.
  async documentSites(): Promise<unknown> {
    return this.request("GET", "/api/documents/sites");
  }

  async linkSite(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/documents/sites", body);
  }

  async refreshSite(id: string): Promise<unknown> {
    return this.request("POST", `/api/documents/sites/${encodeURIComponent(id)}/refresh`);
  }

  async unlinkSite(id: string): Promise<void> {
    await this.request("DELETE", `/api/documents/sites/${encodeURIComponent(id)}`);
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    return (await this.send(method, path, body)).body;
  }

  private async send(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    // The route only: a path can name an end user, a space or a memory.
    const where = routeOf(method, path.split("?")[0]!);
    let res: Response;
    try {
      res = await fetch(this.url + path, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`, ...(this.endUser !== undefined ? { "x-end-user": this.endUser } : {}),
          ...(body ? { "content-type": "application/json" } : {}), "user-agent": "engramkit",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const cause = (e as any).cause;
      this.log(`openbrain ${where} at ${this.url} can't be reached: ${errorText(cause?.errors?.[0] ?? e)}`);
      throw new OpenBrainError(502, "OpenBrain can't be reached.");
    }
    const text = await res.text();
    // A hosting platform answers 503 for a brain stopped at its spend limit, cancelled, or still starting.
    // A suspended brain's private address is refused by its host's proxy with this 401 body, before OpenBrain sees the request.
    const privateAddress = res.status === 401 && text.trim() === '{"error":"unauthorized"}';
    if (res.status === 503 || privateAddress) throw new OpenBrainError(503, "this brain is paused: it may have reached its monthly spend limit or been cancelled. If it was just created, try again in a minute.");
    if (!res.ok) {
      // Callers get engramkit's own words, and the log only the status: what OpenBrain said can quote the memory.
      if (res.status !== 401 && res.status !== 404) this.log(`openbrain ${where}: ${res.status}`);
      throw new OpenBrainError(res.status, refusal(res.status, text, path.split("?")[0]!));
    }
    // A 204 has no body: a space deleted, or one the account left.
    if (res.status === 204) return { status: 204, body: null };
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      // Its type and size only: the text of a successful answer may be a customer's memory.
      this.log(`openbrain ${where}: ${res.status} answer isn't JSON (${res.headers.get("content-type") ?? "no content type"}, ${Buffer.byteLength(text)} bytes)`);
      throw new OpenBrainError(502, "OpenBrain sent an answer engramkit couldn't read.");
    }
  }
}

// A query string of the values given. An empty one is sent, for OpenBrain to refuse: left out, it could widen what a
// request covers.
const params = (values: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(values).filter((v): v is [string, string] => v[1] !== undefined));

// The refusals callers are told about in engramkit's own words. Their status, and a 400's, passes through (src/http.ts).
export const FAILURES: Record<number, string> = {
  401: "OpenBrain rejected the token.",
  403: "OpenBrain refused this: only an app's key manages its end users, and X-End-User must name one the app created and has not disabled.",
  404: "not found in OpenBrain.",
  409: "that memory is already superseded: supersede its newest version instead.",
  // OpenBrain's own message shows part of what it took for a secret, which isn't repeated here.
  422: "OpenBrain refused this memory: it looks like it holds a secret, such as a password, token or key. Store a reference instead: the env var name, the secret manager path or the file path.",
};

// One of OpenBrain's input checks, as it words them ("content: at most 20000 characters"): a field name, a colon and
// one short line of printable ASCII. Anything else it says in a 400 (a stack trace, HTML, a long text) stays in the log.
const FIELD_MESSAGE = /^[A-Za-z][\w.[\]-]*: [\x20-\x7E]{1,280}$/;

// The 403s and 409s of OpenBrain's shared spaces, which mean something else there than elsewhere.
const SPACE_FAILURES: Record<number, string> = {
  403: "OpenBrain refused this: only a space's manager or the brain owner changes a shared space, its manager stays in it, the household is never archived or deleted, and only a person makes one.",
  409: "OpenBrain refused this: the space holds memories: archive it instead.",
};
const DOCUMENT_FAILURE_403 = "OpenBrain refused this: only the brain owner turns documents on or off, they are added only while they are on, and one is deleted only by whoever added it, its space's manager or the brain owner.";
const SITE_FAILURE_409 = "OpenBrain refused this: that site is already linked there, or is being read.";
const RETRACT_FAILURE_403 = "OpenBrain refused this: a memory is retracted only by the author of its first version, its space's manager or the brain owner (superseding it doesn't count), and an archived space takes no changes.";

// Why OpenBrain links or refreshes no site for the rest of the month, as it words it, with the date it does again.
const ALLOWANCE_USED_UP = /^this month's allowance of docs work is used up[\x20-\x7E]{0,160}$/;

// What callers are told when OpenBrain refuses a request, from its status, the text of its answer and the path asked.
function refusal(status: number, text: string, path: string): string {
  let said: string | null = null;
  try {
    const error = JSON.parse(text)?.error;
    if (typeof error === "string") said = error.trim();
  } catch { /* not JSON: nothing of it is passed on */ }
  const spaces = path === "/api/spaces" || path.startsWith("/api/spaces/");
  if ((status === 400 || (spaces && status === 409)) && said && FIELD_MESSAGE.test(said)) return `OpenBrain refused this (${said.replace(/\.$/, "")}).`;
  if (spaces && SPACE_FAILURES[status]) return SPACE_FAILURES[status];
  if (status === 403 && /^\/api\/documents(\/|$)/.test(path)) return DOCUMENT_FAILURE_403;
  if (status === 429 && said && ALLOWANCE_USED_UP.test(said)) return `OpenBrain refused this: ${said}.`;
  if (status === 409 && path.startsWith("/api/documents/sites")) return SITE_FAILURE_409;
  if (status === 403 && /^\/api\/memories\/[^/]+\/retract$/.test(path)) return RETRACT_FAILURE_403;
  // OpenBrain names the version that superseded it; only an id that reads as one is passed on.
  const newer = status === 409 ? said?.match(/superseded by ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/)?.[1] : undefined;
  if (newer) return `that memory is already superseded by ${newer}: supersede its newest version instead.`;
  return FAILURES[status] ?? `OpenBrain answered ${status}.`;
}
