import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { trustFieldsOf, type Memory } from "../src/openbrain.ts";
import type { FakeDocuments } from "./fake-documents.ts";

// A small stand-in for OpenBrain's REST API: tokens, keyword search, remember, supersede, retract, history, an app's
// key acting for its end users (X-End-User), and shared spaces. It is the external service here, not the code under test.
export class FakeOpenBrain {
  memories: (Memory & { owner: string; supersedes: string | null })[] = [];
  tokens = new Map<string, string>([["tok-alice", "alice"], ["tok-bob", "bob"], ["tok-alice-dashboard", "alice"]]);
  // Client tokens: token to the client it was made for, which whoami names.
  clients = new Map<string, string>([["tok-alice-dashboard", "dashboard-0123456789abcdef"]]);
  // App keys: token to app name. Their end users are kept by app and id, each with its own account name.
  apps = new Map<string, string>([["tok-app", "app"], ["tok-app-2", "app-2"]]);
  endUsers = new Map<string, { account: string; disabled: boolean; createdAt: string }>();
  // Shared spaces by name. Their members see, write and supersede their memories; only the writer of a memory's first
  // version (every version keeps its owner) or the space's manager retracts one. A space no entry names (such as "household" here) is seen by the memory's writer only.
  spaces = new Map<string, { label: string; manager: string; members: Set<string>; archived: boolean }>();
  // Its documents, or null for an OpenBrain from before it had them: their routes answer 404.
  documents: FakeDocuments | null = null;
  // The X-End-User header of every request, in order (undefined when there was none).
  endUserHeaders: (string | undefined)[] = [];
  requests: string[] = [];
  // Ids whose history this stand-in answers with an empty list.
  emptyHistory = new Set<string>();
  // Answers a list as an OpenBrain from before space= did: every space the account sees.
  ignoreSpace = false;
  // Answers a list as an OpenBrain from before due= did: whether due or not.
  ignoreDue = false;
  // Given "METHOD /path", a status to fail that request with, or undefined to answer it.
  fail: ((route: string) => number | undefined) | null = null;
  // Given "METHOD /path", a promise the request waits for before its token is checked, or undefined to answer at once.
  hold: ((route: string) => Promise<void> | undefined) | null = null;
  private server: Server | undefined;
  url = "";

  async start() {
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://x");
      const route = `${req.method} ${url.pathname}`;
      this.requests.push(route);
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const failure = this.fail?.(route);
      if (failure) return send(failure, { error: "failed on purpose" });
      const waiting = this.hold?.(route);
      if (waiting) await waiting;
      const key = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const app = this.apps.get(key);
      const named = req.headers["x-end-user"] as string | undefined;
      this.endUserHeaders.push(named);
      let account = app ?? this.tokens.get(key);
      if (!account) return send(401, { error: "missing or wrong bearer token" });
      let m: RegExpMatchArray | null;
      if (named !== undefined) {
        if (!app) return send(403, { error: "only an app's key acts for an end user (X-End-User)" });
        const user = this.endUsers.get(`${app}\n${named}`);
        if (!user || user.disabled) return send(403, { error: "no such end user, or disabled" });
        account = user.account;
        if (url.pathname.startsWith("/api/end-users")) return send(403, { error: "only an app's key, acting for no end user, manages end users" });
      } else if (app) {
        if (url.pathname === "/api/whoami") return send(200, { account: app, app });
        if (url.pathname === "/api/end-users" && req.method === "POST") {
          const id = JSON.parse(await text(req))?.id;
          if (typeof id !== "string" || !/^[!-~]{1,128}$/.test(id)) return send(400, { error: "id: 1 to 128 printable ASCII characters" });
          const existing = this.endUsers.get(`${app}\n${id}`);
          const user = existing ?? this.addEndUser(app, id);
          return send(existing ? 200 : 201, endUserOf(id, user));
        }
        if (url.pathname === "/api/end-users" && req.method === "GET") {
          const ids = [...this.endUsers].filter(([k]) => k.startsWith(`${app}\n`)).map(([k, u]) => [k.slice(app.length + 1), u] as const).sort(([a], [b]) => (a < b ? -1 : 1));
          const after = url.searchParams.get("after"), limit = Number(url.searchParams.get("limit") ?? 100);
          const page = ids.filter(([id]) => !after || id > after).slice(0, limit).map(([id, u]) => endUserOf(id, u));
          return send(200, { endUsers: page, next: page.length === limit ? page.at(-1)!.id : null });
        }
        if ((m = url.pathname.match(/^\/api\/end-users\/([^/]+)(\/export)?$/)) && (req.method === "GET" || (req.method === "DELETE" && !m[2]))) {
          const id = decodeURIComponent(m[1]!), user = this.endUsers.get(`${app}\n${id}`);
          if (!user) return send(404, { error: "no such end user" });
          const theirs = this.memories.filter((x) => x.owner === user.account);
          if (req.method === "DELETE") {
            this.memories = this.memories.filter((x) => x.owner !== user.account);
            this.endUsers.delete(`${app}\n${id}`);
            return send(200, { id, account: user.account, erased: true });
          }
          if (!m[2]) return send(200, endUserOf(id, user));
          return send(200, { endUser: endUserOf(id, user), memories: theirs.map(({ owner, ...x }) => x), events: [] });
        }
        if ((m = url.pathname.match(/^\/api\/end-users\/([^/]+)\/(disable|enable)$/)) && req.method === "POST") {
          const id = decodeURIComponent(m[1]!), user = this.endUsers.get(`${app}\n${id}`);
          if (!user) return send(404, { error: "no such end user" });
          user.disabled = m[2] === "disable";
          return send(200, endUserOf(id, user));
        }
        return send(400, { error: "an app's key reaches memories only as one of its end users: name it in X-End-User" });
      } else if (url.pathname.startsWith("/api/end-users")) {
        return send(403, { error: "only an app's key, acting for no end user, manages end users" });
      }
      if (this.documents && url.pathname.startsWith("/api/documents")) {
        const sees = (space: string) => !!this.spaces.get(space)?.members.has(account!);
        return send(...(await this.documents.answer({ method: req.method!, url, account, body: () => text(req), sees })));
      }
      if (url.pathname.startsWith("/api/spaces")) return this.space(req, url, account, named !== undefined, send);
      const visible = this.memories.filter((m) => this.sees(account!, m));
      if (url.pathname === "/api/whoami") {
        const client = this.clients.has(key) ? { client: this.clients.get(key) } : {};
        return send(200, named === undefined ? { account, ...client } : { account, app, endUser: named, ...client });
      }
      if (url.pathname === "/api/memories" && req.method === "GET") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const source = url.searchParams.get("source"), since = url.searchParams.get("since");
        const space = this.ignoreSpace ? null : url.searchParams.get("space");
        const current = visible.filter((x) => !x.supersededBy && x.kind !== "retraction" && (x.title + " " + x.content).toLowerCase().includes(q)
          && (!source || x.source === source) && (!since || x.createdAt >= new Date(since).toISOString()) && (!space || x.space === space)
          && (this.ignoreDue || url.searchParams.get("due") !== "true" || String(x.recheckOn ?? "never") <= new Date().toISOString().slice(0, 10)));
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return send(200, current.slice(offset, offset + Number(url.searchParams.get("limit") ?? 20)).map(strip));
      }
      if (url.pathname === "/api/memories" && req.method === "POST") {
        const body = JSON.parse(await text(req));
        // OpenBrain's own limit on a memory's content.
        if (String(body.content ?? "").length > 20_000) return send(400, { error: "content: at most 20000 characters" });
        const shared = this.spaces.get(body.space);
        if (shared && (!shared.members.has(account) || shared.archived)) return send(400, { error: "space: you can write to your own space or a shared space you are in (list_spaces), by its name; an archived space takes no new memories" });
        return send(201, strip(this.add(account, body)));
      }
      if ((m = url.pathname.match(/^\/api\/memories\/([^/]+)\/history$/))) {
        if (this.emptyHistory.has(m[1]!)) return send(200, []);
        const chain = this.history(m[1]!, account);
        return chain.length ? send(200, chain.map(strip)) : send(404, { error: "not found" });
      }
      if ((m = url.pathname.match(/^\/api\/memories\/([^/]+)$/)) && req.method === "GET") {
        const found = visible.find((x) => x.id === m![1]);
        return found ? send(200, strip(found)) : send(404, { error: "not found" });
      }
      if ((m = url.pathname.match(/^\/api\/memories\/([^/]+)\/(supersede|retract)$/)) && req.method === "POST") {
        const old = visible.find((x) => x.id === m![1]);
        if (!old) return send(404, { error: "not found" });
        if (old.supersededBy) return send(409, { error: "already superseded" });
        const shared = this.spaces.get(old.space);
        if (shared?.archived) return send(400, { error: "space: you can write to your own space or a shared space you are in (list_spaces), by its name; an archived space takes no new memories" });
        if (shared && m[2] === "retract" && old.owner !== account && shared.manager !== account)
          return send(403, { error: "A memory is retracted only by the author of its first version, its space's manager or the brain owner (superseding it doesn't count), and an archived space takes no changes." });
        const body = JSON.parse(await text(req));
        return send(201, strip(m[2] === "supersede" ? this.supersede(old.id, body) : this.retract(old.id)));
      }
      send(404, { error: "no route" });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  // An end user of the app, as POST /api/end-users makes one.
  addEndUser(app: string, id: string) {
    const user = { account: `eu-${this.endUsers.size + 1}`, disabled: false, createdAt: new Date().toISOString() };
    this.endUsers.set(`${app}\n${id}`, user);
    return user;
  }

  private sees(account: string, m: { owner: string; space: string }) {
    return m.owner === account || !!this.spaces.get(m.space)?.members.has(account);
  }

  // OpenBrain's /api/spaces: the caller's own space first, then the shared spaces they are in, by name.
  private async space(req: import("node:http").IncomingMessage, url: URL, account: string, endUser: boolean, send: (status: number, body: unknown) => void) {
    const current = (space: string) => this.memories.filter((m) => m.space === space && !m.supersededBy && m.kind !== "retraction").length;
    const view = (name: string) => {
      const s = this.spaces.get(name)!;
      return { name, label: s.label, kind: "space", role: s.manager === account ? "manager" : "member", manager: s.manager,
        members: [...s.members].sort(), archived: s.archived, canManage: s.manager === account, memories: current(name) };
    };
    const listed = () => [
      { name: account, label: null, kind: "personal", role: "own", manager: null, members: [account], archived: false, canManage: false, memories: current(account) },
      ...[...this.spaces.keys()].filter((n) => this.spaces.get(n)!.members.has(account)).sort().map(view),
    ];
    if (url.pathname === "/api/spaces" && req.method === "GET") return send(200, { spaces: listed() });
    if (endUser) return send(403, { error: "only a person can make a shared space" });
    if (url.pathname === "/api/spaces" && req.method === "POST") {
      const { name, label, members = [] } = JSON.parse(await text(req));
      if (typeof label !== "string" || label.length < 1 || label.length > 100) return send(400, { error: "label: 1 to 100 characters" });
      if (this.spaces.has(name) || name === account) return send(409, { error: "name: that name is taken" });
      this.spaces.set(name, { label, manager: account, members: new Set([account, ...members]), archived: false });
      return send(201, view(name));
    }
    const m = url.pathname.match(/^\/api\/spaces\/([^/]+)(?:\/(rename|members|manager|archive|unarchive))?(?:\/([^/]+))?$/);
    const name = m ? decodeURIComponent(m[1]!) : "";
    const s = this.spaces.get(name);
    if (!m || !s || !s.members.has(account)) return send(404, { error: `no space named ${name}` });
    const leaving = req.method === "DELETE" && m[2] === "members" && decodeURIComponent(m[3] ?? "") === account;
    if (req.method === "GET" && !m[2]) return send(200, view(name));
    if (s.manager !== account && !leaving) return send(403, { error: "only the space's manager or the brain owner can do that" });
    if (req.method === "POST" && m[2] === "rename") s.label = JSON.parse(await text(req)).label;
    else if (req.method === "POST" && m[2] === "members") s.members.add(JSON.parse(await text(req)).name);
    else if (req.method === "POST" && m[2] === "manager") {
      const next = JSON.parse(await text(req)).name;
      if (!s.members.has(next)) return send(400, { error: `members: ${next} is not in ${name}; add them first` });
      s.manager = next;
    }
    else if (req.method === "POST" && (m[2] === "archive" || m[2] === "unarchive")) s.archived = m[2] === "archive";
    else if (req.method === "DELETE" && m[2] === "members" && m[3]) {
      s.members.delete(decodeURIComponent(m[3]));
      if (leaving) return void (send(204, null));
    } else if (req.method === "DELETE" && !m[2]) {
      if (this.memories.some((x) => x.space === name)) return send(409, { error: `space ${name} holds memories: archive it instead` });
      this.spaces.delete(name);
      return send(204, null);
    } else return send(404, { error: "no route" });
    return send(200, view(name));
  }

  stop() {
    return new Promise<void>((r) => this.server!.close(() => r()));
  }

  add(owner: string, body: Partial<Memory>, supersedes: string | null = null) {
    const memory = {
      id: crypto.randomUUID(), title: body.title ?? "t", content: body.content ?? "c", kind: body.kind ?? "note",
      tags: body.tags ?? [], source: body.source ?? "test", space: body.space ?? owner, createdAt: new Date().toISOString(),
      supersededBy: null, metadata: body.metadata ?? {}, owner, supersedes, ...trustFieldsOf(body),
      ...(body.qualifiers ? { qualifiers: body.qualifiers } : {}),
    };
    if (supersedes) this.memories.find((x) => x.id === supersedes)!.supersededBy = memory.id;
    this.memories.push(memory);
    return memory;
  }

  supersede(id: string, body: Partial<Memory>) {
    const old = this.memories.find((x) => x.id === id)!;
    return this.add(old.owner, { ...old, ...body }, id);
  }

  retract(id: string) {
    const old = this.memories.find((x) => x.id === id)!;
    return this.add(old.owner, { title: `Retracted: ${old.title}`, content: "wrong", kind: "retraction" }, id);
  }

  private history(id: string, account: string) {
    const byId = new Map(this.memories.filter((x) => this.sees(account, x)).map((x) => [x.id, x]));
    let first = byId.get(id);
    if (!first) return [];
    while (first.supersedes) first = byId.get(first.supersedes)!;
    const chain = [first];
    while (chain.at(-1)!.supersededBy) chain.push(byId.get(chain.at(-1)!.supersededBy!)!);
    return chain;
  }
}

const endUserOf = (id: string, u: { account: string; disabled: boolean; createdAt: string }) =>
  ({ id, account: u.account, disabled: u.disabled, createdAt: u.createdAt });
const strip = ({ owner, supersedes, ...m }: Memory & { owner: string; supersedes: string | null }) => m;
const text = (req: import("node:http").IncomingMessage) =>
  new Promise<string>((r) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => r(s)); });
