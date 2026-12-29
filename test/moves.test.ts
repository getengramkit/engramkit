import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { BrainRoutes, hostedRoute } from "../src/routes.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// Hosted brains can move: the control plane rebuilds a brain from its backup in a new place, at a new address,
// and tells engramkit where it went. The customer's /b/<brain>/ path, links and working memory stay as they were.
const original = new FakeOpenBrain(), restored = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
// The template names each brain by a port on this machine, so a brain name here is the original's port.
const template = "http://127.0.0.1:{brain}";
let server: Server, url = "", brain = "", routes: BrainRoutes;

before(async () => {
  await original.start();
  await restored.start();
  await clearTenants(pool, original.url);
  await clearTenants(pool, restored.url);
  brain = new URL(original.url).port;
  await pool.query("delete from brain_route where brain = $1", [brain]);
  const working = new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 });
  routes = new BrainRoutes(pool, template);
  const route = hostedRoute(routes, (openbrainUrl, tenantUrl) => new Engram({
    db: pool, openbrainUrl, tenantUrl, working, links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  }));
  server = createServer(createHandler(route, { onError: () => {}, adminToken: "admin-secret", routes }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await clearTenants(pool, original.url);
  await clearTenants(pool, restored.url);
  await pool.query("delete from brain_route where brain = $1", [brain]);
  await restored.stop();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
  await valkey.quit();
});

const post = (path: string, body: object) =>
  fetch(url + path, { method: "POST", headers: { authorization: "Bearer tok-alice", "content-type": "application/json" }, body: JSON.stringify(body) });
const move = (to: unknown, token = "admin-secret", name = brain) =>
  fetch(`${url}/admin/brains/${name}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ openbrainUrl: to }) });

test("a brain the control plane moves is reached at its new address and keeps what it learned", async () => {
  const one = original.add("alice", { title: "sourdough starter feeding" });
  const two = original.add("alice", { title: "oven at 250C for the first 20 minutes" });
  assert.equal((await post(`/b/${brain}/api/use`, { session: "s1", ids: [one.id, two.id] })).status, 200);
  assert.equal((await post(`/b/${brain}/api/sessions/s1/end`, {})).status, 200);
  assert.equal((await post(`/b/${brain}/api/use`, { session: "open", ids: [one.id] })).status, 200);

  // The rebuilt brain is a restored copy: the same accounts and memories, with the same ids.
  restored.memories = structuredClone(original.memories);
  assert.equal((await move(restored.url)).status, 200);
  await original.stop();

  const recalled = await (await post(`/b/${brain}/api/recall`, { query: "sourdough" })).json() as any;
  assert.deepEqual(recalled.memories.map((m: any) => m.id), [one.id, two.id], "found at the new address");
  assert.deepEqual(recalled.memories[1].via.map((v: any) => v.from), [one.id], "the link learned before the move still lifts its neighbour");
  assert.ok(restored.requests.includes("GET /api/memories"));

  const ended = await (await post(`/b/${brain}/api/sessions/open/end`, {})).json() as any;
  assert.equal(ended.used, 1, "a session opened before the move ends after it with what it used");
});

test("moving a brain takes the admin token and an http address; deleting a brain forgets where it moved", async () => {
  assert.equal((await move(restored.url, "wrong")).status, 401);
  assert.equal((await move("ftp://elsewhere.example")).status, 400);
  assert.equal((await move(42)).status, 400);
  assert.equal((await move(restored.url, "admin-secret", "Not-A-Brain")).status, 404);
  assert.deepEqual(await routes.find(brain), { openbrainUrl: restored.url, tenantUrl: original.url }, "a refused move changes nothing");

  const forget = await fetch(`${url}/admin/brains/${brain}`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
  assert.equal(forget.status, 200);
  assert.deepEqual(await routes.find(brain), { openbrainUrl: original.url, tenantUrl: original.url }, "back to the template's address");
});

test("a brain that never moved is at its template address, and a name unsafe in a host name is no brain", async () => {
  const fresh = new BrainRoutes(pool, "https://openbrain-{brain}.example.internal");
  assert.deepEqual(await fresh.find("b123"), {
    openbrainUrl: "https://openbrain-b123.example.internal", tenantUrl: "https://openbrain-b123.example.internal",
  });
  assert.equal(await fresh.find("a.b"), null);
});
