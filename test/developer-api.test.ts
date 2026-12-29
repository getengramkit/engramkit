import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Engram, InvalidInput, type EngramOptions } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { BrainRoutes, hostedRoute } from "../src/routes.ts";
import { ImportSlots } from "../src/imports.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey, withTx } from "./helpers.ts";

// A developer's app key acts for one of its end users per request (X-End-User). engramkit keeps each end user's
// links, lineage and working memory apart, and meters adds, searches and bytes added per key and end user.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
const ADMIN = "test-admin-token";
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 25, 10, 15);
let server: Server;
let url = "";

const engramWith = (db: EngramOptions["db"], extra: Partial<EngramOptions> = {}) => new Engram({
  db, openbrainUrl: brain.url, now: () => clock,
  working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
  links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  imports: new ImportSlots(2), ...extra,
});

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  for (const id of ["alice", "bob", "carol"]) brain.addEndUser("app", id);
  brain.addEndUser("app-2", "alice");
  server = createServer(createHandler(engramWith(pool), { onError: () => {}, adminToken: ADMIN }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await clearTenants(pool, brain.url);
  await pool.query("delete from usage where brain = $1", [brain.url]);
  await new Promise<void>((r) => server.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

const as = (endUser?: string, token = "tok-app") => ({ token, ...(endUser !== undefined ? { endUser } : {}) });
const note = (title: string) => ({ title, content: `${title}.`, kind: "fact", source: "test" });
const call = (path: string, { endUser, token = "tok-app", body, method = body ? "POST" : "GET" }: { endUser?: string; token?: string; body?: unknown; method?: string } = {}) =>
  fetch(url + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(endUser ? { "x-end-user": endUser } : {}) },
  });

test("each end user of one key has its own links, lineage and working memory", () => withTx(async (db) => {
  // A row another account left under this address, as an earlier run on the same port can: not this test's to count.
  await db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $2)", [`${brain.url}#someone-else`, crypto.randomUUID()]);
  const e = engramWith(db);
  const a1 = await e.remember(as("alice"), note("Alice likes tea"));
  const a2 = await e.remember(as("alice"), note("Alice drinks it at noon"));
  await e.use(as("alice"), "s", [a1.id, a2.id]);
  await e.note(as("alice"), "s", "alice's scratch");
  assert.deepEqual((await e.working(as("bob"), "s")).notes, [], "bob's session of the same name is his own");
  assert.equal((await e.consolidate(as("alice"), "s")).pairs, 1);
  assert.equal((await e.neighbors(as("alice"), a1.id)).length, 1);

  // Bob can't see Alice's memories, so he can't reach her links either.
  await assert.rejects(e.neighbors(as("bob"), a1.id), /not found/);
  assert.deepEqual((await e.recall(as("bob"), { query: "alice" })).memories, []);
  const { rows } = await db.query("select distinct tenant from lineage where memory_id = any($1)", [[a1.id, a2.id]]);
  assert.equal(rows.length, 1, "lineage is filed under alice's account only");
  assert.equal(rows[0].tenant, (await e.signIn(as("alice"))).tenant);
  assert.notEqual(rows[0].tenant, `${brain.url}#app`);
}));

test("the token cache never gives one end user's account to another end user of the same key", () => withTx(async (db) => {
  const e = engramWith(db);
  const before = brain.requests.length;
  const alice = await e.signIn(as("alice"));
  const bob = await e.signIn(as("bob"));
  const aliceAgain = await e.signIn(as("alice"));
  assert.notEqual(alice.tenant, bob.tenant);
  assert.equal(aliceAgain.tenant, alice.tenant);
  assert.equal(brain.requests.slice(before).filter((r) => r === "GET /api/whoami").length, 2, "each end user is asked about once, then cached");
}));

test("an app key must name an end user to reach memories, and the name is checked before OpenBrain is asked", () => withTx(async (db) => {
  const e = engramWith(db);
  await assert.rejects(e.recall("tok-app", { query: "x" }), (err) => err instanceof InvalidInput && /X-End-User/.test(err.message));
  await assert.rejects(e.note({ token: "tok-app" }, "s", "x"), InvalidInput);
  const before = brain.requests.length;
  for (const bad of ["", "has space", "x".repeat(129), "tab\there", "é"]) {
    await assert.rejects(e.recall(as(bad), { query: "x" }), InvalidInput, JSON.stringify(bad));
  }
  assert.equal(brain.requests.length, before, "a malformed end user never reaches OpenBrain");
  await assert.rejects(e.recall(as("nobody"), { query: "x" }), (err: any) => err.status === 403);
  await assert.rejects(e.recall(as("alice", "tok-alice"), { query: "x" }), (err: any) => err.status === 403, "only an app's key names an end user");
}));

test("REST and MCP pass the end user through, and a person's token still works as it did", async () => {
  const made = await call("/api/memories", { endUser: "carol", body: { ...note("Carol's plan"), session: "rest" } });
  assert.equal(made.status, 201);
  const memory = await made.json() as any;
  assert.equal(brain.endUserHeaders.at(-1), "carol");
  assert.equal((await call(`/api/memories/${memory.id}`, { endUser: "carol" })).status, 200);
  assert.equal((await call(`/api/memories/${memory.id}`, { endUser: "bob" })).status, 404);
  const next = await call(`/api/memories/${memory.id}/supersede`, { endUser: "carol", body: note("Carol's new plan") });
  assert.equal(next.status, 201);
  const recalled = await (await call("/api/recall", { endUser: "carol", body: { query: "plan" } })).json() as any;
  assert.deepEqual(recalled.memories.map((m: any) => m.title), ["Carol's new plan"]);
  const gone = await call(`/api/memories/${(await next.json() as any).id}/retract`, { endUser: "carol", body: { reason: "done", source: "test" } });
  assert.equal(gone.status, 201);

  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: "Bearer tok-app", "x-end-user": "carol" } } }));
  try {
    const r: any = await client.callTool({ name: "save_memory", arguments: note("Carol via MCP") });
    assert.equal(r.isError ?? false, false);
    assert.equal(brain.memories.find((m) => m.id === r.structuredContent.id)?.owner, brain.endUsers.get("app\ncarol")!.account);
  } finally {
    await client.close();
  }

  assert.equal((await call("/api/recall", { token: "tok-alice", body: { query: "x" } })).status, 200);
  assert.equal((await call("/api/memories", { token: "tok-alice", body: note("Alice's own") })).status, 201);
});

test("a malformed end user is a 400, and one OpenBrain refuses is a 403, in engramkit's words", async () => {
  const bad = await call("/api/recall", { endUser: "has space", body: { query: "x" } });
  assert.equal(bad.status, 400);
  assert.match((await bad.json() as any).error, /X-End-User/);
  assert.equal((await call("/api/recall", { body: { query: "x" } })).status, 400, "an app key naming no end user");
  const refused = await call("/api/recall", { endUser: "nobody", body: { query: "x" } });
  assert.equal(refused.status, 403);
  assert.doesNotMatch((await refused.json() as any).error, /no such end user, or disabled/, "what OpenBrain said is not echoed");
  const mcp = await fetch(`${url}/mcp`, { method: "POST", headers: { authorization: "Bearer tok-app", "x-end-user": "nobody", accept: "application/json, text/event-stream", "content-type": "application/json" }, body: "{}" });
  assert.equal(mcp.status, 403);
});

test("an app key creates, lists, disables and enables its end users through engramkit", async () => {
  const made = await call("/api/end-users", { body: { id: "dave@example.test" } });
  assert.equal(made.status, 201);
  assert.equal((await made.json() as any).id, "dave@example.test");
  assert.equal((await call("/api/end-users", { body: { id: "dave@example.test" } })).status, 200);
  const page = await (await call("/api/end-users?limit=2")).json() as any;
  assert.deepEqual(page.endUsers.map((u: any) => u.id), ["alice", "bob"]);
  const rest = await (await call(`/api/end-users?limit=2&after=${encodeURIComponent(page.next)}`)).json() as any;
  assert.deepEqual(rest.endUsers.map((u: any) => u.id), ["carol", "dave@example.test"]);

  assert.equal((await call(`/api/end-users/${encodeURIComponent("dave@example.test")}/disable`, { method: "POST" })).status, 200);
  assert.equal((await call("/api/recall", { endUser: "dave@example.test", body: { query: "x" } })).status, 403);
  assert.equal((await call(`/api/end-users/${encodeURIComponent("dave@example.test")}/enable`, { method: "POST" })).status, 200);
  assert.equal((await call("/api/recall", { endUser: "dave@example.test", body: { query: "x" } })).status, 200);
  assert.equal((await call("/api/end-users/nobody/disable", { method: "POST" })).status, 404);

  assert.equal((await call("/api/end-users", { token: "tok-alice" })).status, 403, "a person's token");
  assert.equal((await call("/api/end-users", { endUser: "alice" })).status, 403, "an app key acting for an end user");
  assert.equal((await call("/api/end-users", { body: { id: "has space" } })).status, 400);
});

test("adds, searches and bytes added are metered per key and end user, in hourly buckets", () => withTx(async (db) => {
  const e = engramWith(db);
  // A day the other tests, whose rows are committed, don't use.
  clock = Date.UTC(2026, 11, 20, 10, 15);
  const m = await e.remember(as("alice"), { ...note("Tea"), content: "Earl Grey, née bergamot." });
  await e.supersede(as("alice"), m.id, { ...note("Tea"), content: "Green." });
  await e.recall(as("alice"), { query: "tea" });
  await e.recall(as("alice"), { query: "tea" });
  await e.recall(as("bob"), { query: "tea" });
  await e.recall({ token: "tok-app-2", endUser: "alice" }, { query: "tea" });
  clock += HOUR;
  await e.remember("tok-alice", note("A person's own"));

  const day = new Date(Date.UTC(2026, 11, 20));
  const { usage, next } = await e.usage({ since: day, until: new Date(Date.UTC(2026, 11, 21)) });
  assert.equal(next, null);
  const bytes = (title: string, content: string) => Buffer.byteLength(title) + Buffer.byteLength(content);
  assert.deepEqual(usage, [
    { hour: "2026-12-20T10:00:00.000Z", account: "app", endUser: "alice", adds: 2, searches: 2, bytesAdded: bytes("Tea", "Earl Grey, née bergamot.") + bytes("Tea", "Green.") },
    { hour: "2026-12-20T10:00:00.000Z", account: "app", endUser: "bob", adds: 0, searches: 1, bytesAdded: 0 },
    { hour: "2026-12-20T10:00:00.000Z", account: "app-2", endUser: "alice", adds: 0, searches: 1, bytesAdded: 0 },
    { hour: "2026-12-20T11:00:00.000Z", account: "alice", endUser: null, adds: 1, searches: 0, bytesAdded: bytes("A person's own", "A person's own.") },
  ]);
  const later = await e.usage({ since: new Date(Date.UTC(2026, 11, 20, 11)), until: new Date(Date.UTC(2026, 11, 21)) });
  assert.deepEqual(later.usage.map((u) => u.account), ["alice"]);
  const paged = await e.usage({ since: day, until: new Date(Date.UTC(2026, 11, 21)), limit: 3 });
  assert.equal(paged.usage.length, 3);
  assert.deepEqual((await e.usage({ since: day, until: new Date(Date.UTC(2026, 11, 21)), after: paged.next! })).usage.map((u) => u.account), ["alice"]);
  await assert.rejects(e.usage({ since: day, after: "not-a-cursor" }), InvalidInput);

  // A refused call is not metered.
  await assert.rejects(e.recall(as("nobody"), { query: "x" }));
  assert.equal((await e.usage({ since: day, until: new Date(Date.UTC(2026, 11, 21)) })).usage.length, 4);
  clock = Date.UTC(2026, 11, 25, 10, 15);
}));

test("an import meters each concept it creates as an add", () => withTx(async (db) => {
  const e = engramWith(db);
  clock = Date.UTC(2026, 11, 21, 10, 15);
  const files = ["a", "b"].map((p) => ({ path: `${p}.md`, content: `---\ntype: Note\ntitle: ${p}\n---\n\nbody of ${p}\n` }));
  let job = await e.importOkf(as("bob"), files);
  for (let tries = 0; job.status === "running" && tries < 2000; tries++) {
    await new Promise((r) => setTimeout(r, 5));
    job = (await e.importStatus(as("bob"), job.id))!;
  }
  assert.equal(job.status, "done");
  const [row] = (await e.usage({ since: new Date(clock - HOUR), until: new Date(clock + HOUR) })).usage;
  assert.deepEqual({ account: row!.account, endUser: row!.endUser, adds: row!.adds }, { account: "app", endUser: "bob", adds: 2 });
  const written = brain.memories.filter((m) => m.metadata.okf_import === job.id);
  assert.equal(written.length, 2);
  assert.equal(row!.bytesAdded, written.reduce((n, m) => n + Buffer.byteLength(m.title) + Buffer.byteLength(m.content), 0));
  clock = Date.UTC(2026, 11, 25, 10, 15);
}));

test("usage is read with the admin token, for one OpenBrain or for each hosted brain", async () => {
  await call("/api/recall", { endUser: "alice", body: { query: "metered" } });
  const since = new Date(clock - HOUR).toISOString();
  assert.equal((await fetch(`${url}/admin/usage?since=${since}`)).status, 401);
  assert.equal((await fetch(`${url}/admin/usage?since=${since}`, { headers: { authorization: "Bearer tok-app" } })).status, 401);
  const read = await fetch(`${url}/admin/usage?since=${since}`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(read.status, 200);
  const { usage } = await read.json() as any;
  assert.ok(usage.some((u: any) => u.account === "app" && u.endUser === "alice" && u.searches >= 1));
  assert.equal((await fetch(`${url}/admin/usage?since=yesterday`, { headers: { authorization: `Bearer ${ADMIN}` } })).status, 400);
  assert.equal((await fetch(`${url}/admin/usage`, { headers: { authorization: `Bearer ${ADMIN}` } })).status, 400, "since is required");

  // Hosted: each brain's usage is its own.
  const routes = new BrainRoutes(pool, brain.url.replace(/:\d+$/, ":{brain}"));
  const port = brain.url.match(/:(\d+)$/)![1]!;
  const hosted = createServer(createHandler(hostedRoute(routes, (openbrainUrl, tenantUrl) => engramWith(pool, { openbrainUrl, tenantUrl })), { onError: () => {}, adminToken: ADMIN, routes }));
  await new Promise<void>((r) => hosted.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/b/${port}/api/recall`, { method: "POST", headers: { authorization: "Bearer tok-app", "x-end-user": "bob" }, body: '{"query":"x"}' })).status, 200);
    const own = await (await fetch(`${base}/admin/brains/${port}/usage?since=${since}`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as any;
    assert.ok(own.usage.some((u: any) => u.endUser === "bob"));
    const other = await (await fetch(`${base}/admin/brains/other/usage?since=${since}`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as any;
    assert.deepEqual(other.usage, []);
  } finally {
    await new Promise<void>((r) => hosted.close(() => r()));
  }
});

test("an app exports one end user: its memories and events from OpenBrain, and its links and working memory", () => withTx(async (db) => {
  const e = engramWith(db);
  brain.addEndUser("app", "erin");
  brain.addEndUser("app", "fred");
  const erin = as("erin");
  const a = await e.remember(erin, note("Erin's cat"));
  const b = await e.remember(erin, note("Erin's cat's vet"));
  await e.use(erin, "past", [a.id, b.id]);
  await e.consolidate(erin, "past");
  await e.use(erin, "now", [a.id]);
  await e.note(erin, "now", "erin mentioned a move");
  await e.remember(as("fred"), note("Fred's dog"));
  await e.note(as("fred"), "now", "fred's scratch");

  const out = await e.exportEndUser("tok-app", "erin");
  assert.equal(out.endUser.id, "erin");
  assert.deepEqual(out.memories.map((m: any) => m.title), ["Erin's cat", "Erin's cat's vet"]);
  assert.deepEqual(out.events, []);
  assert.equal(out.links.length, 1);
  assert.deepEqual(new Set([out.links[0]!.a, out.links[0]!.b]), new Set([a.id, b.id]));
  assert.deepEqual(out.workingMemory, [{ session: "now", used: [a.id], notes: ["erin mentioned a move"] }]);
  assert.ok(!JSON.stringify(out).includes("Fred") && !JSON.stringify(out).includes("fred's"), "nothing of fred's");

  await assert.rejects(e.exportEndUser("tok-app", "nobody"), (err: any) => err.status === 404);
  await assert.rejects(e.exportEndUser("tok-app-2", "erin"), (err: any) => err.status === 404, "another app's key");
  await assert.rejects(e.exportEndUser(erin, "erin"), (err: any) => err.status === 403, "a key acting for an end user");
}));

test("erasing an end user clears engramkit's records of it and keeps its usage only without its id", () => withTx(async (db) => {
  const e = engramWith(db);
  clock = Date.UTC(2026, 11, 22, 10, 15);
  brain.addEndUser("app", "gina");
  brain.addEndUser("app", "hank");
  const gina = as("gina"), hank = as("hank");
  const a = await e.remember(gina, note("Gina's plan"));
  const b = await e.remember(gina, note("Gina's other plan"));
  await e.use(gina, "s", [a.id, b.id]);
  await e.consolidate(gina, "s");
  await e.note(gina, "open", "gina's scratch");
  await e.recall(gina, { query: "plan" });
  const h = await e.remember(hank, note("Hank's plan"));
  await e.note(hank, "open", "hank's scratch");
  const { tenant } = await e.signIn(gina);

  const erased = await e.eraseEndUser("tok-app", "gina");
  assert.equal(erased.id, "gina");
  assert.equal(erased.erased, true);
  for (const table of ["link", "lineage", "import_job"]) {
    assert.equal((await db.query(`select count(*)::int as n from ${table} where tenant = $1`, [tenant])).rows[0].n, 0, table);
  }
  assert.deepEqual((await e.working(hank, "open")).notes, ["hank's scratch"], "hank's working memory stays");
  assert.ok((await db.query("select 1 from lineage where memory_id = $1", [h.id])).rows.length, "hank's lineage stays");
  assert.equal(brain.endUsers.has("app\ngina"), false, "OpenBrain erased it");
  assert.ok(!(await e.recall(as("gina"), { query: "plan" }).then(() => true, () => false)), "gina can't sign in any more");

  const day = { since: new Date(Date.UTC(2026, 11, 22)), until: new Date(Date.UTC(2026, 11, 23)) };
  const { usage } = await e.usage(day);
  assert.ok(!JSON.stringify(usage).includes("gina"), "the id is gone from usage");
  assert.deepEqual(usage.map((u) => [u.account, u.endUser, u.erased ?? false, u.adds, u.searches]), [
    ["app", null, true, 2, 1],
    ["app", "hank", false, 1, 0],
  ]);
  // A second erased end user in the same hour adds to the same anonymous row.
  await e.remember(hank, note("Hank's second plan"));
  await e.eraseEndUser("tok-app", "hank");
  const after = (await e.usage(day)).usage;
  assert.deepEqual(after.map((u) => [u.endUser, u.erased ?? false, u.adds]), [[null, true, 4]]);

  await assert.rejects(e.eraseEndUser("tok-app", "gina"), (err: any) => err.status === 404);
  await assert.rejects(e.eraseEndUser("tok-app-2", "nobody"), (err: any) => err.status === 404);
  clock = Date.UTC(2026, 11, 25, 10, 15);
}));

test("export and erase are routes for an app's key, under /b/<brain> when hosted too", async () => {
  brain.addEndUser("app", "ivy");
  await call("/api/memories", { endUser: "ivy", body: note("Ivy's note") });
  const exported = await call("/api/end-users/ivy/export");
  assert.equal(exported.status, 200);
  assert.deepEqual((await exported.json() as any).memories.map((m: any) => m.title), ["Ivy's note"]);
  assert.equal((await call("/api/end-users/ivy/export", { endUser: "ivy" })).status, 403);
  assert.equal((await call("/api/end-users/ivy", { token: "tok-alice", method: "DELETE" })).status, 403);
  const erased = await call("/api/end-users/ivy", { method: "DELETE" });
  assert.equal(erased.status, 200);
  assert.equal((await erased.json() as any).erased, true);
  assert.equal((await call("/api/end-users/ivy", { method: "DELETE" })).status, 404);
  assert.equal((await call("/api/end-users/ivy/export")).status, 404);

  const routes = new BrainRoutes(pool, brain.url.replace(/:\d+$/, ":{brain}"));
  const port = brain.url.match(/:(\d+)$/)![1]!;
  const hosted = createServer(createHandler(hostedRoute(routes, (openbrainUrl, tenantUrl) => engramWith(pool, { openbrainUrl, tenantUrl })), { onError: () => {}, routes }));
  await new Promise<void>((r) => hosted.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}`;
  try {
    brain.addEndUser("app", "jo");
    const auth = { authorization: "Bearer tok-app" };
    assert.equal((await fetch(`${base}/b/${port}/api/end-users/jo/export`, { headers: auth })).status, 200);
    assert.equal((await fetch(`${base}/b/${port}/api/end-users/jo`, { method: "DELETE", headers: auth })).status, 200);
  } finally {
    await new Promise<void>((r) => hosted.close(() => r()));
  }
});

test("each key's last metered hour and totals are read in one call, for a key list", () => withTx(async (db) => {
  const e = engramWith(db, { tenantUrl: "http://accounts-check.example" });
  clock = Date.UTC(2026, 11, 23, 9, 5);
  await e.remember(as("alice"), note("one"));
  clock = Date.UTC(2026, 11, 23, 14, 40);
  await e.recall(as("bob"), { query: "x" });
  await e.recall({ token: "tok-app-2", endUser: "alice" }, { query: "x" });
  assert.deepEqual(await e.accounts(), [
    { account: "app", lastUsed: "2026-12-23T14:00:00.000Z", adds: 1, searches: 1, bytesAdded: Buffer.byteLength("one") + Buffer.byteLength("one.") },
    { account: "app-2", lastUsed: "2026-12-23T14:00:00.000Z", adds: 0, searches: 1, bytesAdded: 0 },
  ]);
  clock = Date.UTC(2026, 11, 25, 10, 15);
}));

test("the admin token reads each key's last use, for one OpenBrain or a hosted brain", async () => {
  await call("/api/recall", { endUser: "alice", body: { query: "accounts" } });
  assert.equal((await fetch(`${url}/admin/accounts`)).status, 401);
  const { accounts } = await (await fetch(`${url}/admin/accounts`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as any;
  assert.ok(accounts.some((a: any) => a.account === "app" && a.lastUsed));
});
