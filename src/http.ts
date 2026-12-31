import type { IncomingMessage, ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InvalidInput, type Caller, type Engram } from "./engram.ts";
import type { BrainRoutes } from "./routes.ts";
import { LinkInputError, LinkUnavailable, type LinkedBrains } from "./linked.ts";
import { OpenBrainError, trustFieldsOf, type NewMemory } from "./openbrain.ts";
import { buildMcp } from "./mcp.ts";
import { ReminderRefused, setReminder, type ReminderInput, type Reminders } from "./reminders.ts";
import { BundleError, type BundleFile } from "./okf.ts";
import { Busy, ImportRunning } from "./imports.ts";
import { isAccountPath, passToAccount } from "./account.ts";
import { isPass, isRelayed, relay } from "./relay.ts";
import { brainOf, logError, logRequest, requestIdOf, routeOf, type LogFields } from "./log.ts";

// Every request body is capped at 1 MB except an OKF import, which can carry a whole brain.
const MAX_BODY = 1024 * 1024;
const MAX_OKF_BODY = 50 * 1024 * 1024;
// The most memory versions one purge call names; the control plane sends one memory's history.
const MAX_PURGED = 1000;

const sendJson = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

// Sends { files: [...] } a file at a time, so a bundle of any size goes out without being held whole. A failure after
// the status is sent can't change it, so pipeline cuts the connection instead: the client is left with JSON that
// doesn't parse, never with a bundle missing files.
async function sendBundle(res: ServerResponse, files: AsyncIterable<BundleFile>) {
  res.writeHead(200, { "content-type": "application/json" });
  await pipeline(async function* () {
    yield '{"files":[';
    let separator = "";
    for await (const f of files) {
      yield separator + JSON.stringify(f);
      separator = ",";
    }
    yield "]}";
  }, res);
}

async function readJson(req: IncomingMessage, max = MAX_BODY): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, "request body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Every request signs in with the caller's own OpenBrain token; engramkit keeps no accounts of its own.
const bearer = (req: IncomingMessage) => (req.headers.authorization ?? "").match(/^Bearer (.+)$/)?.[1];

// The caller a request is for: the bearer token, and the end user an app's key acts for (X-End-User), checked by Engram.
function callerOf(req: IncomingMessage, token: string): Caller {
  const endUser = req.headers["x-end-user"];
  if (Array.isArray(endUser)) throw new HttpError(400, "send one X-End-User header");
  return endUser === undefined ? token : { token, endUser };
}

// The fields of a memory, as OpenBrain takes them; OpenBrain checks them.
function memoryOf(body: any): NewMemory {
  if (!body || typeof body !== "object") throw new HttpError(400, "send { title, content, kind, source }");
  const { title, content, kind, tags, source, metadata, space } = body;
  return { title, content, kind, tags, source, metadata, space, ...trustFieldsOf(body) };
}

// An admin call's time, an ISO 8601 date or time; required unless optional.
function timeOf(url: URL, name: string, optional = false): Date | undefined {
  const value = url.searchParams.get(name);
  if (value === null && optional) return undefined;
  const time = new Date(value ?? "");
  if (value === null || !/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(time.getTime())) throw new HttpError(400, `${name} is an ISO 8601 time, e.g. 2026-12-25T00:00:00Z`);
  return time;
}

// A path segment with its percent-escapes decoded.
function decodeSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "bad request path");
  }
}

function isAdmin(req: IncomingMessage, adminToken: string) {
  const given = Buffer.from(bearer(req) ?? "");
  const want = Buffer.from(adminToken);
  return given.length === want.length && timingSafeEqual(given, want);
}

const BRAIN = /^[a-z0-9][a-z0-9-]{0,62}$/;

// For hosted engramkit, where each customer has their own OpenBrain: turns a brain name into its URL,
// e.g. "http://openbrain-{brain}.internal:8787". Names that aren't safe in a host name give null.
export const brainRouter = (template: string) => (brain: string) => (BRAIN.test(brain) ? template.replaceAll("{brain}", brain) : null);

// `route` is one Engram for a single OpenBrain (paths like /mcp), or a function from a brain name to
// its Engram, for many OpenBrains (paths like /b/<brain>/mcp).
export type Route = Engram | ((brain: string | null) => Engram | null | Promise<Engram | null>);

// The REST API, alone or under a hosted brain's /b/<brain> prefix: the paths a page on an allowed origin may call.
const REST_PATH = /^(\/b\/[^/]+)?\/api\//;

// Lets a page on one of `origins` call the REST API from the browser, such as the docs' playground with a key its
// reader types in. Cookies are never sent (no allow-credentials), so a page gets only what its own Authorization header
// grants. Answers a preflight, and returns true when the request is done.
function cors(req: IncomingMessage, res: ServerResponse, path: string, origins: string[]): boolean {
  if (!origins.length || !REST_PATH.test(path)) return false;
  res.setHeader("vary", "Origin");
  const origin = req.headers.origin;
  if (!origin || !origins.includes(origin)) return false;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-expose-headers", "location, retry-after");
  if (req.method !== "OPTIONS") return false;
  res.writeHead(204, {
    "access-control-allow-methods": "GET, POST, DELETE",
    "access-control-allow-headers": "authorization, content-type, x-end-user",
    "access-control-max-age": "600",
  }).end();
  return true;
}

// adminToken, when set, lets the hosted control plane delete a brain's links and working memory, and with routes,
// move a brain to a new address (PUT /admin/brains/<brain> with { openbrainUrl }). It also reads metered usage:
// GET /admin/usage for a single OpenBrain, GET /admin/brains/<brain>/usage for a hosted one; and each account's last
// use and totals at .../accounts in place of .../usage. corsOrigins are the origins whose pages may call the REST API.
// reminders, on hosted engramkit, is the control plane that keeps reminders people's agents set (the set_reminder tool and
// POST /api/reminders): its admin listener's address and the service token it takes.
// With linked (hosted), it also makes and ends the links between a person's brains: PUT /admin/brains/<brain>/links/<id>,
// GET, PATCH (its daily cap and spaces) and DELETE /admin/links/<id>, GET /admin/links/<id>/access (what each search
// returned), and GET /admin/capped-links (the live links that made their day's searches).
// accountUrl, on hosted engramkit, is where the MCP server that manages accounts is; /account is passed on to it (src/account.ts).
// onError is told of every failure callers aren't told the cause of, with what the logs may show of the request.
// onRequest is told of every finished request except health checks, with the same fields: by default one line on stdout.
export function createHandler(route: Route, { onError = (e, fields) => logError("request failed", e, fields), onRequest = logRequest, adminToken, routes, corsOrigins = [], reminders, linked, accountUrl }: { accountUrl?: string; onError?: (e: unknown, fields?: LogFields) => void; onRequest?: (fields: LogFields) => void; adminToken?: string; routes?: BrainRoutes; corsOrigins?: string[]; reminders?: Reminders; linked?: LinkedBrains } = {}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    // A request line such as GET //[ is not a URL; parsing it would throw outside the try and end the process.
    if (!URL.canParse(req.url ?? "/", "http://localhost")) return sendJson(res, 400, { error: "bad request path" });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (cors(req, res, url.pathname, corsOrigins)) return;
    const started = Date.now();
    // The brain the request is for, by its own name once an alias in the path has been looked up.
    let brain = brainOf(url.pathname);
    const logged = (status?: number): LogFields => ({
      requestId: requestIdOf(req), route: routeOf(req.method, url.pathname), ...(status ? { status } : {}), ms: Date.now() - started, brain,
    });
    if (url.pathname !== "/healthz") res.on("finish", () => onRequest(logged(res.statusCode)));
    // Who a refusal is counted against, once the brain and the caller are known.
    let asking: { engram: Engram; caller: Caller } | undefined;
    try {
      if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });
      if (accountUrl && isAccountPath(url.pathname)) return await passToAccount(accountUrl, url.pathname, req, res);
      const usage = req.method === "GET" && adminToken
        ? typeof route === "function" ? url.pathname.match(/^\/admin\/brains\/([^/]+)\/(usage|accounts|refusals|reads)$/) : url.pathname.match(/^\/admin\/()(usage|accounts|refusals|reads)$/)
        : null;
      if (usage) {
        if (!isAdmin(req, adminToken!)) return sendJson(res, 401, { error: "not allowed" });
        const engram = typeof route === "function" ? await route(usage[1]!) : route;
        if (!engram) return sendJson(res, 404, { error: "no such brain" });
        if (usage[2] === "accounts") return sendJson(res, 200, { accounts: await engram.accounts() });
        if (usage[2] === "refusals") return sendJson(res, 200, { refusals: await engram.refusals(timeOf(url, "since")!) });
        const limit = url.searchParams.get("limit");
        if (usage[2] === "reads") return sendJson(res, 200, await engram.reads({ before: url.searchParams.get("before") ?? undefined, limit: limit === null ? undefined : Number(limit) }));
        return sendJson(res, 200, await engram.usage({
          since: timeOf(url, "since")!, until: timeOf(url, "until", true),
          after: url.searchParams.get("after") ?? undefined, limit: limit === null ? undefined : Number(limit),
        }));
      }
      if (linked && adminToken && url.pathname === "/admin/capped-links") {
        if (!isAdmin(req, adminToken)) return sendJson(res, 401, { error: "not allowed" });
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        return sendJson(res, 200, { capped: await linked.capped() });
      }
      const linkCall = linked && adminToken ? url.pathname.match(/^\/admin\/(?:brains\/([^/]+)\/links|links)\/([^/]+)(\/access)?$/) : null;
      if (linkCall) {
        if (!isAdmin(req, adminToken!)) return sendJson(res, 401, { error: "not allowed" });
        const [, brain, id, access] = linkCall;
        if (brain !== undefined && req.method === "PUT" && !access) {
          try {
            return sendJson(res, 200, await linked!.put(brain, id!, await readJson(req)));
          } catch (e) {
            if (e instanceof LinkInputError) throw new HttpError(400, e.message);
            if (e instanceof LinkUnavailable) throw new HttpError(503, e.message);
            throw e;
          }
        }
        if (brain === undefined && access && req.method === "GET") {
          if (!(await linked!.get(id!))) return sendJson(res, 404, { error: "no such link" });
          const limit = url.searchParams.get("limit");
          try {
            return sendJson(res, 200, { access: await linked!.access(id!, limit === null ? undefined : Number(limit)) });
          } catch (e) {
            if (e instanceof LinkInputError) throw new HttpError(400, e.message);
            throw e;
          }
        }
        if (brain === undefined && !access && req.method === "GET") {
          const view = await linked!.get(id!);
          return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: "no such link" });
        }
        if (brain === undefined && !access && req.method === "PATCH") {
          try {
            const view = await linked!.set(id!, await readJson(req));
            return view ? sendJson(res, 200, view) : sendJson(res, 404, { error: "no such link" });
          } catch (e) {
            if (e instanceof LinkInputError) throw new HttpError(400, e.message);
            throw e;
          }
        }
        if (brain === undefined && !access && req.method === "DELETE") {
          return (await linked!.end(id!)) ? sendJson(res, 200, { ended: true }) : sendJson(res, 404, { error: "no such link" });
        }
        return sendJson(res, 405, { error: "method not allowed" });
      }
      // A memory the control plane purged from the brain: engramkit forgets every version of it (Engram.forgetPurged),
      // and takes it out of what searches through links into the brain returned.
      const purged = req.method === "POST" && adminToken ? url.pathname.match(/^\/admin\/brains\/([^/]+)\/purge$/) : null;
      if (purged && typeof route === "function") {
        if (!isAdmin(req, adminToken!)) return sendJson(res, 401, { error: "not allowed" });
        const engram = await route(purged[1]!);
        if (!engram) return sendJson(res, 404, { error: "no such brain" });
        const ids = (await readJson(req))?.ids;
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_PURGED || !ids.every((id) => typeof id === "string" && id.length >= 1 && id.length <= 200))
          throw new HttpError(400, `send { ids: [...] }: the ids of the memory versions purged, 1 to ${MAX_PURGED}`);
        const forgotten = await engram.forgetPurged(ids);
        return sendJson(res, 200, { ...forgotten, linkAccess: linked ? await linked.forgetMemories(purged[1]!, ids) : 0 });
      }
      // The address the brain's owner chose (src/routes.ts): PUT { alias } sets it, DELETE retires it. Either way the
      // address before keeps reaching the brain for the grace period, unless DELETE ?now=1 cuts them all off.
      const aliasCall = url.pathname.match(/^\/admin\/brains\/([^/]+)\/alias$/);
      if (aliasCall && routes && adminToken && typeof route === "function") {
        if (!isAdmin(req, adminToken)) return sendJson(res, 401, { error: "not allowed" });
        if (req.method !== "PUT" && req.method !== "DELETE") return sendJson(res, 405, { error: "method not allowed" });
        if (!(await route(aliasCall[1]!))) return sendJson(res, 404, { error: "no such brain" });
        if (req.method === "DELETE") {
          // ?now=1 cuts every alias off at once, with no grace period.
          await (url.searchParams.get("now") === "1" ? routes.cutAliases(aliasCall[1]!) : routes.dropAlias(aliasCall[1]!));
          return sendJson(res, 200, { alias: null });
        }
        const alias = (await readJson(req))?.alias;
        const refused = await routes.setAlias(aliasCall[1]!, alias);
        if (refused) return sendJson(res, refused.refused === "invalid" ? 400 : 409, { error: refused.reason });
        return sendJson(res, 200, { alias });
      }
      const admin = url.pathname.match(/^\/admin\/brains\/([^/]+)$/);
      const moving = req.method === "PUT" ? routes : undefined;
      if (admin && (req.method === "DELETE" || moving) && adminToken && typeof route === "function") {
        if (!isAdmin(req, adminToken)) return sendJson(res, 401, { error: "not allowed" });
        const engram = await route(admin[1]!);
        if (!engram) return sendJson(res, 404, { error: "no such brain" });
        if (moving) {
          const to = (await readJson(req))?.openbrainUrl;
          if (typeof to !== "string" || !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(to)) throw new HttpError(400, "send { openbrainUrl: \"https://...\" }");
          await moving.move(admin[1]!, to);
          return sendJson(res, 200, { moved: true });
        }
        await engram.purge();
        await linked?.forgetBrain(admin[1]!);
        await routes?.forget(admin[1]!);
        return sendJson(res, 200, { forgotten: true });
      }
      // The token is required before the brain is looked up, so a caller without one costs no database query.
      const token = bearer(req);
      if (!token) return sendJson(res, 401, { error: "send your OpenBrain token as a bearer token" });
      const prefixed = url.pathname.match(/^\/b\/([^/]+)(\/.*)$/);
      // An alias stands for its brain from here on, so the brain's records, reminders and logs use only its own name.
      if (prefixed && routes) {
        const named = await routes.resolve(prefixed[1]!);
        // A name that is neither a brain nor an alias is whatever the caller typed, so the logs leave it out.
        if (!named) { brain = undefined; return sendJson(res, 404, { error: "no such brain" }); }
        prefixed[1] = brain = named;
      }
      const path = prefixed ? prefixed[2]! : url.pathname;
      const engram = typeof route === "function" ? await route(prefixed ? prefixed[1]! : null) : prefixed ? null : route;
      if (!engram) return sendJson(res, 404, { error: "no such brain" });
      // A hosted brain sleeps when idle, and a stream held open would keep it awake, so only a single OpenBrain offers it.
      if (!prefixed && isRelayed(req.method, path)) return await relay(engram.openbrainUrl, url, token, req, res);
      // engramkit keeps links and working memory of its own, which OpenBrain's limits on a pass don't cover.
      if (isPass(token) && req.method !== "GET") return sendJson(res, 403, { error: "a dashboard's pass only reads" });
      const caller = callerOf(req, token);
      asking = { engram, caller };
      const remind = reminders && prefixed ? (input: ReminderInput) => setReminder(reminders, engram, caller, prefixed[1]!, input) : undefined;

      if (path === "/mcp") {
        if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
        await engram.signIn(caller);
        const server = buildMcp(engram, caller, (e) => onError(e, logged()), remind);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { transport.close(); server.close(); });
        await server.connect(transport);
        return transport.handleRequest(req, res, await readJson(req));
      }

      let m: RegExpMatchArray | null;
      // The developer API: an app's key manages its end users here, with no end user named.
      if (path === "/api/end-users" && req.method === "POST") {
        const { endUser, created } = await engram.createEndUser(caller, (await readJson(req))?.id);
        return sendJson(res, created ? 201 : 200, endUser);
      }
      if (path === "/api/end-users" && req.method === "GET") {
        const limit = url.searchParams.get("limit");
        return sendJson(res, 200, await engram.listEndUsers(caller, { after: url.searchParams.get("after") ?? undefined, limit: limit === null ? undefined : Number(limit) }));
      }
      if ((m = path.match(/^\/api\/end-users\/([^/]+)\/export$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.exportEndUser(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/end-users\/([^/]+)$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.getEndUser(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/end-users\/([^/]+)$/)) && req.method === "DELETE")
        return sendJson(res, 200, await engram.eraseEndUser(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/end-users\/([^/]+)\/(disable|enable)$/)) && req.method === "POST")
        return sendJson(res, 200, await engram.setEndUserDisabled(caller, decodeSegment(m[1]!), m[2] === "disable"));
      // OpenBrain's writes over REST, as MCP has them.
      if (path === "/api/reminders" && req.method === "POST") {
        if (!remind) return sendJson(res, 404, { error: "reminders are kept by hosted engramkit" });
        return sendJson(res, 201, await remind(await readJson(req) ?? {}));
      }
      if (path === "/api/memories" && req.method === "POST") {
        await engram.signIn(caller);
        const body = await readJson(req);
        return sendJson(res, 201, await engram.remember(caller, memoryOf(body), body?.session));
      }
      if (path === "/api/memories" && req.method === "GET") {
        const number = (name: string) => url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined;
        return sendJson(res, 200, await engram.list(caller, {
          query: url.searchParams.get("q") ?? undefined, space: url.searchParams.get("space") ?? undefined,
          limit: number("limit"), offset: number("offset"), due: url.searchParams.get("due") === "true",
        }));
      }
      if ((m = path.match(/^\/api\/memories\/([^/]+)$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.get(caller, decodeSegment(m[1]!)));
      // The account's newest memories and the links among them, for a map of what it has learned.
      if (path === "/api/map" && req.method === "GET") {
        const limit = url.searchParams.get("limit");
        return sendJson(res, 200, await engram.map(caller, { limit: limit === null ? undefined : Number(limit) }));
      }
      if ((m = path.match(/^\/api\/memories\/([^/]+)\/history$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.history(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/memories\/([^/]+)\/supersede$/)) && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 201, await engram.supersede(caller, decodeSegment(m[1]!), memoryOf(await readJson(req))));
      }
      if ((m = path.match(/^\/api\/memories\/([^/]+)\/retract$/)) && req.method === "POST") {
        await engram.signIn(caller);
        const body = await readJson(req);
        return sendJson(res, 201, await engram.retract(caller, decodeSegment(m[1]!), body?.reason, body?.source));
      }
      // OpenBrain's shared spaces: the caller's own space and the ones it is in, and those it makes and manages.
      if (path === "/api/spaces" && req.method === "GET") return sendJson(res, 200, await engram.spaces(caller));
      if (path === "/api/spaces" && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 201, await engram.createSpace(caller, await readJson(req)));
      }
      if ((m = path.match(/^\/api\/spaces\/([^/]+)$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.space(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/spaces\/([^/]+)$/)) && req.method === "DELETE") {
        await engram.deleteSpace(caller, decodeSegment(m[1]!));
        return void res.writeHead(204).end();
      }
      if ((m = path.match(/^\/api\/spaces\/([^/]+)\/rename$/)) && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 200, await engram.relabelSpace(caller, decodeSegment(m[1]!), (await readJson(req))?.label));
      }
      if ((m = path.match(/^\/api\/spaces\/([^/]+)\/members$/)) && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 200, await engram.addSpaceMember(caller, decodeSegment(m[1]!), (await readJson(req))?.name));
      }
      if ((m = path.match(/^\/api\/spaces\/([^/]+)\/manager$/)) && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 200, await engram.setSpaceManager(caller, decodeSegment(m[1]!), (await readJson(req))?.name));
      }
      // 204 when the caller removed itself and no longer sees the space.
      if ((m = path.match(/^\/api\/spaces\/([^/]+)\/members\/([^/]+)$/)) && req.method === "DELETE") {
        const still = await engram.removeSpaceMember(caller, decodeSegment(m[1]!), decodeSegment(m[2]!));
        return still ? sendJson(res, 200, still) : void res.writeHead(204).end();
      }
      if ((m = path.match(/^\/api\/spaces\/([^/]+)\/(archive|unarchive)$/)) && req.method === "POST")
        return sendJson(res, 200, await engram.archiveSpace(caller, decodeSegment(m[1]!), m[2] === "archive"));
      // OpenBrain's documents: whether they are on, and the ones the caller sees, adds and deletes.
      if (path === "/api/documents/settings" && req.method === "GET") return sendJson(res, 200, await engram.documentSettings(caller));
      if (path === "/api/documents/settings" && req.method === "PUT") {
        await engram.signIn(caller);
        return sendJson(res, 200, await engram.turnDocuments(caller, (await readJson(req))?.on));
      }
      const param = (name: string) => url.searchParams.get(name) ?? undefined;
      if (path === "/api/documents" && req.method === "GET")
        return sendJson(res, 200, await engram.documents(caller, { space: param("space"), after: param("after"), limit: param("limit"), q: param("q") }));
      if (path === "/api/documents" && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 200, await engram.addDocuments(caller, await readJson(req)));
      }
      if (path === "/api/documents" && req.method === "DELETE") return sendJson(res, 200, await engram.deleteDocuments(caller, param("space")));
      if (path === "/api/documents/search" && req.method === "GET") return sendJson(res, 200, await engram.searchDocuments(caller, param("q") ?? "", param("space")));
      if (path === "/api/documents/export" && req.method === "GET") return sendJson(res, 200, await engram.exportDocuments(caller));
      if ((m = path.match(/^\/api\/documents\/sections\/([^/]+)$/)) && req.method === "GET")
        return sendJson(res, 200, await engram.section(caller, decodeSegment(m[1]!)));
      // The documentation sites whose pages are documents. Reading one runs in OpenBrain's background (202).
      if (path === "/api/documents/sites" && req.method === "GET") return sendJson(res, 200, await engram.documentSites(caller));
      if (path === "/api/documents/sites" && req.method === "POST") {
        await engram.signIn(caller);
        return sendJson(res, 202, await engram.linkSite(caller, await readJson(req)));
      }
      if ((m = path.match(/^\/api\/documents\/sites\/([^/]+)\/refresh$/)) && req.method === "POST")
        return sendJson(res, 202, await engram.refreshSite(caller, decodeSegment(m[1]!)));
      if ((m = path.match(/^\/api\/documents\/sites\/([^/]+)$/)) && req.method === "DELETE") {
        await engram.unlinkSite(caller, decodeSegment(m[1]!));
        return void res.writeHead(204).end();
      }
      if ((m = path.match(/^\/api\/documents\/([^/]+)$/)) && req.method === "DELETE") {
        await engram.deleteDocument(caller, decodeSegment(m[1]!));
        return void res.writeHead(204).end();
      }
      // A body is read only from a caller whose token OpenBrain has accepted.
      if (path === "/api/recall" && req.method === "POST") {
        await engram.signIn(caller);
        const body = await readJson(req);
        return sendJson(res, 200, await engram.recall(caller, { query: String(body?.query ?? ""), limit: body?.limit, space: body?.space }));
      }
      if (path === "/api/use" && req.method === "POST") {
        await engram.signIn(caller);
        const body = await readJson(req);
        return sendJson(res, 200, await engram.use(caller, body?.session, body?.ids));
      }
      if ((m = path.match(/^\/api\/sessions\/([^/]+)\/end$/)) && req.method === "POST")
        return sendJson(res, 200, await engram.consolidate(caller, decodeSegment(m[1]!)));
      if (path === "/api/okf" && req.method === "GET") return await sendBundle(res, await engram.exportOkf(caller));
      // An import runs in the background: it is accepted (202) with its status, which is then at its Location.
      if (path === "/api/okf" && req.method === "POST") {
        await engram.importSpace(caller, param("space"));
        const body = await readJson(req, MAX_OKF_BODY);
        if (!Array.isArray(body?.files)) throw new HttpError(400, "send { rightToCopy: true, files: [{ path, content }] }");
        if (body.rightToCopy !== true) throw new HttpError(400, "rightToCopy: send true to confirm that you have the right to copy these files into the brain and are responsible for them");
        const job = await engram.importOkf(caller, body.files, param("space"));
        res.setHeader("location", `${prefixed ? `/b/${prefixed[1]}` : ""}/api/okf/jobs/${job.id}`);
        return sendJson(res, 202, job);
      }
      if (path === "/api/okf/jobs" && req.method === "GET") return sendJson(res, 200, { jobs: await engram.imports(caller) });
      if ((m = path.match(/^\/api\/okf\/jobs\/([^/]+)$/)) && req.method === "GET") {
        const job = await engram.importStatus(caller, m[1]!);
        return job ? sendJson(res, 200, job) : sendJson(res, 404, { error: "no such import" });
      }
      if (path === "/api/links" && req.method === "DELETE") {
        await engram.reset(caller);
        return sendJson(res, 200, { ok: true });
      }
      sendJson(res, 404, { error: "not found" });
    } catch (e) {
      // Once a status is sent nothing else can be: the connection is cut. A client that hung up early is not an error.
      if (res.headersSent) {
        if ((e as { code?: string }).code !== "ERR_STREAM_PREMATURE_CLOSE") onError(e, logged(res.statusCode));
        return void res.destroy();
      }
      if (e instanceof HttpError) {
        // An oversized body is not read to the end, so don't wait for the caller to finish sending it.
        if (e.status === 413) res.setHeader("connection", "close");
        return sendJson(res, e.status, { error: e.message });
      }
      if (e instanceof InvalidInput || e instanceof BundleError) return sendJson(res, 400, { error: e.message });
      if (e instanceof ImportRunning) return sendJson(res, 409, { error: e.message });
      if (e instanceof Busy) {
        res.setHeader("retry-after", "30");
        return sendJson(res, 503, { error: e.message });
      }
      if (e instanceof OpenBrainError && asking) await asking.engram.noteRefusal(asking.caller, e.status).catch(onError);
      if (e instanceof ReminderRefused) return sendJson(res, e.status, { error: e.message });
      if (e instanceof OpenBrainError) return sendJson(res, [400, 401, 403, 404, 409, 422, 429, 503].includes(e.status) ? e.status : 502, { error: e.message });
      if (e instanceof SyntaxError) return sendJson(res, 400, { error: "invalid JSON" });
      onError(e, logged(500));
      sendJson(res, 500, { error: "internal error" });
    }
  };
}
