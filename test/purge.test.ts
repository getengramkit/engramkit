import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { LinkedBrains } from "../src/linked.ts";
import { BrainRoutes, hostedRoute } from "../src/routes.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// A removal request: the control plane purges a memory in the brain, then tells engramkit the ids of every version it
// deleted, and engramkit forgets them for every account in that brain: learned links, lineage, imports and the
// sessions that used them, and the record of what each search through a link into that brain returned.
const openbrain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
const template = "http://127.0.0.1:{brain}";
let server: Server, url = "", brain = "", working: WorkingMemory;

before(async () => {
  await openbrain.start();
  await clearTenants(pool, openbrain.url);
  openbrain.tokens.set("tok-alice", "alice");
  openbrain.tokens.set("tok-bob", "bob");
  brain = new URL(openbrain.url).port;
  working = new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 });
  const routes = new BrainRoutes(pool, template);
  const route = hostedRoute(routes, (openbrainUrl, tenantUrl) => new Engram({
    db: pool, openbrainUrl, tenantUrl, working, links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  }));
  const linked = new LinkedBrains({ db: pool, find: async () => null });
  server = createServer(createHandler(route, { onError: () => {}, adminToken: "admin-secret", routes, linked }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await pool.query("delete from brain_link where brain = $1 or target = $1", [brain]);
  await clearTenants(pool, openbrain.url);
  await new Promise<void>((r) => server.close(() => r()));
  await openbrain.stop();
  await pool.end();
  await valkey.quit();
});

const as = (token: string) => (path: string, body: object) =>
  fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const purge = (body: unknown, token = "admin-secret", name = brain) =>
  fetch(`${url}/admin/brains/${name}/purge`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const rows = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows;

test("purging a memory forgets its links, lineage and session use for every account in the brain, and nothing else", async () => {
  const alice = as("tok-alice"), bob = as("tok-bob");
  const allergy = openbrain.add("alice", { title: "Sam's allergy" });
  const newer = openbrain.supersede(allergy.id, { title: "Sam's allergies" });
  const bins = openbrain.add("alice", { title: "Bins go out Tuesday" });
  const oven = openbrain.add("alice", { title: "Oven at 250C" });
  assert.equal((await alice(`/b/${brain}/api/use`, { session: "s1", ids: [newer.id, bins.id, oven.id] })).status, 200);
  assert.equal((await alice(`/b/${brain}/api/sessions/s1/end`, {})).status, 200);
  assert.equal((await alice(`/b/${brain}/api/use`, { session: "open", ids: [newer.id, bins.id] })).status, 200);
  const bobs = openbrain.add("bob", { title: "Bob's note" });
  assert.equal((await bob(`/b/${brain}/api/use`, { session: "b1", ids: [bobs.id] })).status, 200);
  // In a household's brain, another member's session uses the memory too; the stand-in keeps accounts apart.
  await working.use(`${openbrain.url}#bob`, "b1", [newer.id]);
  const tenant = `${openbrain.url}#alice`;
  assert.equal((await rows("select count(*)::int as n from link where tenant = $1", [tenant]))[0].n, 3, "three pairs learned");

  const res = await purge({ ids: [allergy.id, newer.id] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { links: 2, lineage: 2, imports: 0, sessions: 2, linkAccess: 0 });

  const links = await rows("select a, b from link where tenant = $1", [tenant]);
  assert.deepEqual(links.map((l) => [l.a, l.b].sort()), [[bins.id, oven.id].sort()], "only the pair without it is left");
  assert.equal((await rows("select count(*)::int as n from lineage where left(tenant, length($1)) = $1 and (memory_id = any($2) or root = any($2))",
    [`${openbrain.url}#`, [allergy.id, newer.id]]))[0].n, 0);
  assert.deepEqual((await working.peek(tenant, "open")).used, [bins.id], "an open session keeps the rest of what it used");
  assert.deepEqual((await working.peek(`${openbrain.url}#bob`, "b1")).used, [bobs.id], "another account's session forgets it too");

  const again = await purge({ ids: [allergy.id, newer.id] });
  assert.deepEqual(await again.json(), { links: 0, lineage: 0, imports: 0, sessions: 0, linkAccess: 0 }, "a purge run again finds nothing left");
});

test("purging a memory takes it out of what each search through a link into its brain returned, keeping each search", async () => {
  const secret = openbrain.add("alice", { title: "Sam's diagnosis" });
  const other = openbrain.add("alice", { title: "Tomato seedlings" });
  // A link from another brain into this one, and one from this brain out, whose ids are that other brain's memories.
  const into = crypto.randomUUID(), out = crypto.randomUUID();
  await pool.query(
    `insert into brain_link (id, tenant, brain, target, target_account, label, token) values
       ($1, 'http://elsewhere#kim', 'ektest-elsewhere', $3, 'alice', 'Home', 'sealed'), ($2, $4, $3, 'ektest-elsewhere', 'kim', 'Work', 'sealed')`,
    [into, out, brain, `${openbrain.url}#alice`]);
  await pool.query(
    "insert into link_access (link, at, memories) values ($1, now(), $3), ($1, now(), $4), ($2, now(), $3)",
    [into, out, [secret.id, other.id], [secret.id]]);

  const res = await purge({ ids: [secret.id] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).linkAccess, 2);
  const access = await rows("select link, memories from link_access where link = any($1) order by link = $2 desc, cardinality(memories) desc", [[into, out], into]);
  assert.deepEqual(access.map((a) => [a.link, a.memories]), [[into, [other.id]], [into, []], [out, [secret.id, other.id]]],
    "every search into the brain is kept, for the day's cap, without the memory; a search out of it names another brain's");
  assert.equal((await (await purge({ ids: [secret.id] })).json()).linkAccess, 0);
});

test("a purge takes the admin token, a brain and a list of memory ids", async () => {
  assert.equal((await purge({ ids: ["x"] }, "wrong")).status, 401);
  assert.equal((await purge({ ids: ["x"] }, "admin-secret", "Not-A-Brain")).status, 404);
  for (const body of [{}, { ids: [] }, { ids: "x" }, { ids: [42] }, { ids: ["x".repeat(201)] }, { ids: Array(1001).fill("x") }])
    assert.equal((await purge(body)).status, 400, JSON.stringify(body).slice(0, 40));
});
