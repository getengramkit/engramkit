import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler, brainRouter } from "../src/http.ts";
import { BrainRoutes, hostedRoute, MAX_ENGINES } from "../src/routes.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

test("a URL template names each brain's OpenBrain, and only safe brain names are accepted", () => {
  const urlFor = brainRouter("http://openbrain-{brain}.internal:8787");
  assert.equal(urlFor("acme-7"), "http://openbrain-acme-7.internal:8787");
  for (const bad of ["", "UPPER", "a.b", "a/b", "-lead", "x".repeat(64)]) assert.equal(urlFor(bad), null, bad);
});

// Hosted engramkit serves many customers' OpenBrains: /b/<brain>/... goes to that brain's OpenBrain.
const brains = { alpha: new FakeOpenBrain(), beta: new FakeOpenBrain() };
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
let server: Server, url = "", working: WorkingMemory, lookups = 0;

before(async () => {
  for (const b of Object.values(brains)) await b.start();
  for (const b of Object.values(brains)) await clearTenants(pool, b.url);
  working = new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 });
  const engines = new Map<string, Engram>();
  const route = (brain: string | null) => {
    lookups++;
    const fake = brain ? brains[brain as keyof typeof brains] : undefined;
    if (!fake) return null;
    if (!engines.has(brain!)) engines.set(brain!, new Engram({ db: pool, openbrainUrl: fake.url, working, links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5 }));
    return engines.get(brain!)!;
  };
  server = createServer(createHandler(route, { onError: () => {}, adminToken: "admin-secret" }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const b of Object.values(brains)) await clearTenants(pool, b.url);
  for (const b of Object.values(brains)) await b.stop();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
  await valkey.quit();
});

const recall = (path: string, query: string) =>
  fetch(url + path, { method: "POST", headers: { authorization: "Bearer tok-alice", "content-type": "application/json" }, body: JSON.stringify({ query }) });

test("each brain's path reaches only its own OpenBrain", async () => {
  brains.alpha.add("alice", { title: "alpha secret recipe" });
  brains.beta.add("alice", { title: "beta secret recipe" });
  const a = await (await recall("/b/alpha/api/recall", "recipe")).json() as any;
  const b = await (await recall("/b/beta/api/recall", "recipe")).json() as any;
  assert.deepEqual(a.memories.map((m: any) => m.title), ["alpha secret recipe"]);
  assert.deepEqual(b.memories.map((m: any) => m.title), ["beta secret recipe"]);
});

test("an unknown brain, or no brain when routing by brain, is not found", async () => {
  assert.equal((await recall("/b/gamma/api/recall", "x")).status, 404);
  assert.equal((await recall("/api/recall", "x")).status, 404);
  assert.equal((await fetch(url + "/healthz")).status, 200);
});

test("a request without a bearer token is refused before its brain is looked up", async () => {
  const before = lookups;
  for (const path of ["/b/alpha/api/recall", "/b/gamma/api/recall", "/b/alpha/mcp", "/api/recall"])
    assert.equal((await fetch(url + path, { method: "POST", body: "{}" })).status, 401, path);
  assert.equal(lookups, before);
});

test("hosted routing keeps a bounded number of engines, dropping the least recently used", async () => {
  const made: string[] = [];
  const routes = { find: async (brain: string) => ({ openbrainUrl: `http://ob-${brain}`, tenantUrl: `http://ob-${brain}` }) } as unknown as BrainRoutes;
  const route = hostedRoute(routes, (openbrainUrl) => (made.push(openbrainUrl), { openbrainUrl } as unknown as Engram)) as (brain: string) => Promise<Engram | null>;
  const first = await route("b0");
  for (let i = 1; i < MAX_ENGINES; i++) await route(`b${i}`);
  assert.equal(await route("b0"), first, "a cached engine is reused");
  await route("one-more");
  assert.equal(made.length, MAX_ENGINES + 1);
  assert.equal(await route("b0"), first, "the most recently used engine is kept");
  await route("b1");
  assert.equal(made.length, MAX_ENGINES + 2, "the least recently used engine was dropped and is made again");
});

const post = (path: string, body: object) =>
  fetch(url + path, { method: "POST", headers: { authorization: "Bearer tok-alice", "content-type": "application/json" }, body: JSON.stringify(body) });

test("a hosted import's status is at its brain's path, and the same account in another brain can't see it", async () => {
  const content = "---\ntype: Note\ntitle: hosted import\n---\n\nbody\n";
  const accepted = await post("/b/beta/api/okf", { rightToCopy: true, files: [{ path: "hosted.md", content }] });
  assert.equal(accepted.status, 202);
  const { id } = await accepted.json() as any;
  const location = accepted.headers.get("location");
  assert.equal(location, `/b/beta/api/okf/jobs/${id}`);
  const status = (path: string) => fetch(url + path, { headers: { authorization: "Bearer tok-alice" } });
  let job: any;
  for (let tries = 0; tries < 2000 && job?.status !== "done"; tries++) job = await (await status(location!)).json();
  assert.equal(job.created, 1);
  assert.equal((await status(`/b/alpha/api/okf/jobs/${id}`)).status, 404);
});
const linkCount = async (fake: FakeOpenBrain) =>
  (await pool.query("select count(*)::int as n from link where tenant = $1", [`${fake.url}#alice`])).rows[0].n;

test("deleting a brain removes its learned links and working memory, and only that brain's", async () => {
  for (const [name, fake] of Object.entries(brains)) {
    const ids = [fake.add("alice", { title: `${name} one` }).id, fake.add("alice", { title: `${name} two` }).id];
    assert.equal((await post(`/b/${name}/api/use`, { session: "s1", ids })).status, 200);
    assert.equal((await post(`/b/${name}/api/sessions/s1/end`, {})).status, 200);
    assert.equal((await post(`/b/${name}/api/use`, { session: "open", ids })).status, 200);
  }
  assert.equal(await linkCount(brains.alpha), 1);

  const forget = (token: string) => fetch(url + "/admin/brains/alpha", { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  assert.equal((await forget("wrong")).status, 401);
  assert.equal(await linkCount(brains.alpha), 1, "a wrong admin token deletes nothing");
  assert.equal((await forget("admin-secret")).status, 200);

  assert.equal(await linkCount(brains.alpha), 0);
  assert.equal(await linkCount(brains.beta), 1, "other brains keep their links");
  assert.deepEqual((await working.peek(`${brains.alpha.url}#alice`, "open")).used, []);
  assert.equal((await working.peek(`${brains.beta.url}#alice`, "open")).used.length, 2);
});
