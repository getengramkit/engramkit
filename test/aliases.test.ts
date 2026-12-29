import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import type { LogFields } from "../src/log.ts";
import { BrainRoutes, hostedRoute, ALIAS_GRACE_DAYS } from "../src/routes.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// A Business or HIPAA brain can have an address of its owner's choosing, /b/<alias>/, beside its random one. The alias is
// only another way in: the brain's random name stays its name everywhere else. A changed or removed alias keeps working
// for ALIAS_GRACE_DAYS, so agents set up with it have time to move, and nobody else can take it meanwhile.
const one = new FakeOpenBrain(), two = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
const template = "http://127.0.0.1:{brain}";
let server: Server, url = "", brainOne = "", brainTwo = "";

const clear = () => pool.query("delete from brain_alias where brain = any($1)", [[brainOne, brainTwo]]);

before(async () => {
  await one.start();
  await two.start();
  brainOne = new URL(one.url).port;
  brainTwo = new URL(two.url).port;
  await clearTenants(pool, one.url);
  await clearTenants(pool, two.url);
  await clear();
  const working = new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 });
  const routes = new BrainRoutes(pool, template);
  const route = hostedRoute(routes, (openbrainUrl, tenantUrl) => new Engram({
    db: pool, openbrainUrl, tenantUrl, working, links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  }));
  server = createServer(createHandler(route, { onError: () => {}, onRequest: (f) => requests.push(f), adminToken: "admin-secret", routes }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await clear();
  await clearTenants(pool, one.url);
  await clearTenants(pool, two.url);
  await one.stop();
  await two.stop();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
  await valkey.quit();
});

const requests: LogFields[] = [];

const recall = async (name: string) => {
  const res = await fetch(`${url}/b/${name}/api/recall`, {
    method: "POST", headers: { authorization: "Bearer tok-alice", "content-type": "application/json" }, body: JSON.stringify({ query: "sourdough" }),
  });
  return res.status === 200 ? ((await res.json()) as any).memories.map((m: any) => m.id) : res.status;
};
const setAlias = (brain: string, alias: unknown, token = "admin-secret") =>
  fetch(`${url}/admin/brains/${brain}/alias`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ alias }) });
const dropAlias = (brain: string) => fetch(`${url}/admin/brains/${brain}/alias`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
const ageRetired = (alias: string, days: number) =>
  pool.query("update brain_alias set retired_at = now() - make_interval(days => $2) where alias = $1 and retired_at is not null", [alias, days]);

test("an alias reaches its brain, and the brain's own name still does", async () => {
  await clear();
  const memory = one.add("alice", { title: "sourdough starter feeding" });
  const set = await setAlias(brainOne, "acme");
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { alias: "acme" });
  assert.deepEqual(await recall("acme"), [memory.id]);
  assert.deepEqual(await recall(brainOne), [memory.id]);
  assert.equal(await recall("nobody-here"), 404);
});

test("each request's log line names the brain that answered it by its own name, never the alias", async () => {
  await clear();
  one.add("alice", { title: "sourdough starter feeding" });
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  requests.length = 0;
  await recall("acme");
  await recall("nobody-here");
  await fetch(`${url}/healthz`);
  assert.deepEqual(requests.map(({ route, status, brain }) => ({ route, status, brain })), [
    { route: "POST /b/:param/api/recall", status: 200, brain: brainOne },
    { route: "POST /b/:param/api/recall", status: 404, brain: undefined },
  ], "the alias is never written, a name that isn't a brain is left out, and health checks aren't logged");
  assert.ok(requests.every((r) => typeof r.requestId === "string" && typeof r.ms === "number"));
});

test("a changed alias keeps working through the grace period, then stops", async () => {
  await clear();
  const memory = one.add("alice", { title: "sourdough loaf" });
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  assert.equal((await setAlias(brainOne, "acme-labs")).status, 200);
  assert.ok((await recall("acme")).includes(memory.id), "the old alias still works");
  assert.ok((await recall("acme-labs")).includes(memory.id), "the new one works");

  await ageRetired("acme", ALIAS_GRACE_DAYS - 1);
  assert.ok(Array.isArray(await recall("acme")), "still inside the grace period");
  await ageRetired("acme", ALIAS_GRACE_DAYS + 1);
  assert.equal(await recall("acme"), 404, "past the grace period");
});

test("a removed alias keeps working through the grace period, and its brain can take it back", async () => {
  await clear();
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  assert.equal((await dropAlias(brainOne)).status, 200);
  assert.ok(Array.isArray(await recall("acme")));
  assert.equal((await setAlias(brainOne, "acme")).status, 200, "taking its own retired alias back");
  await ageRetired("acme", ALIAS_GRACE_DAYS + 1);
  assert.ok(Array.isArray(await recall("acme")), "back in use, so it no longer runs out");
});

test("cutting a brain's aliases off at once stops every one of them, with no grace period, and frees them", async () => {
  await clear();
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  assert.equal((await setAlias(brainOne, "acme-labs")).status, 200);
  const cut = await fetch(`${url}/admin/brains/${brainOne}/alias?now=1`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
  assert.equal(cut.status, 200);
  assert.equal(await recall("acme"), 404, "the retired one stops too");
  assert.equal(await recall("acme-labs"), 404);
  assert.ok(Array.isArray(await recall(brainOne)), "the brain's own name still works");
  assert.equal((await setAlias(brainTwo, "acme-labs")).status, 200, "free for another brain at once");
});

test("another brain can't take an alias that is in use or in its grace period, but can once it has run out", async () => {
  await clear();
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  assert.equal((await setAlias(brainTwo, "acme")).status, 409);
  assert.equal((await setAlias(brainOne, "acme-labs")).status, 200);
  assert.equal((await setAlias(brainTwo, "acme")).status, 409, "still in its grace period");
  await ageRetired("acme", ALIAS_GRACE_DAYS + 1);
  assert.equal((await setAlias(brainTwo, "acme")).status, 200);
  const memory = two.add("alice", { title: "sourdough for brain two" });
  assert.deepEqual(await recall("acme"), [memory.id]);
});

test("a brain holds a few aliases at a time, counting those in their grace period", async () => {
  await clear();
  for (const alias of ["acme-a", "acme-b", "acme-c", "acme-d", "acme-e"]) assert.equal((await setAlias(brainOne, alias)).status, 200);
  assert.equal((await setAlias(brainOne, "acme-f")).status, 409);
  await ageRetired("acme-a", ALIAS_GRACE_DAYS + 1);
  assert.equal((await setAlias(brainOne, "acme-f")).status, 200);
});

test("an alias is a plain name that can't pass for a brain's, and only the admin token sets one", async () => {
  await clear();
  assert.equal((await setAlias(brainOne, "acme", "wrong")).status, 401);
  for (const bad of ["Acme", "ac", "-acme", "acme-", "9acme", "a".repeat(33), "acme.labs", "b0123456789abcdef0123", "stg-b0123456789abcdef0123", 42, null])
    assert.equal((await setAlias(brainOne, bad)).status, 400, String(bad));
  assert.equal((await setAlias("Not-A-Brain", "acme")).status, 404);
  assert.equal((await pool.query("select 1 from brain_alias where brain = $1", [brainOne])).rowCount, 0, "a refused alias changes nothing");
});

test("deleting a brain forgets its aliases at once", async () => {
  await clear();
  assert.equal((await setAlias(brainOne, "acme")).status, 200);
  assert.equal((await setAlias(brainOne, "acme-labs")).status, 200);
  const forget = await fetch(`${url}/admin/brains/${brainOne}`, { method: "DELETE", headers: { authorization: "Bearer admin-secret" } });
  assert.equal(forget.status, 200);
  assert.equal(await recall("acme"), 404);
  assert.equal(await recall("acme-labs"), 404);
  assert.equal((await setAlias(brainTwo, "acme")).status, 200, "free for another brain");
});
