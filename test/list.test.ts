import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// GET /api/memories lists what the caller's account sees, a page at a time, optionally one space only or matching a
// search. OpenBrain decides what the account sees; engramkit only pages through it.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
const ADMIN = "test-admin-token";
let server: Server;
let url = "";

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  const engram = new Engram({
    db: pool, openbrainUrl: brain.url,
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  server = createServer(createHandler(engram, { onError: () => {}, adminToken: ADMIN }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  brain.add("alice", { title: "Seeds go in the shed", content: "On the left shelf." });
  brain.add("alice", { title: "Seed order", content: "Tomatoes and beans.", space: "household" });
  brain.add("alice", { title: "Dentist on Friday", content: "At 3pm." });
  brain.add("bob", { title: "Bob's seeds", content: "In the garage." });
});

after(async () => {
  await clearTenants(pool, brain.url);
  await pool.query("delete from usage where brain = $1", [brain.url]);
  await new Promise<void>((r) => server.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

const list = (query: string, token = "tok-alice") => fetch(`${url}/api/memories${query}`, { headers: { authorization: `Bearer ${token}` } });
const titles = (body: any) => body.memories.map((m: { title: string }) => m.title);
const searches = async () => Number((await pool.query("select coalesce(sum(searches), 0) as n from usage where brain = $1", [brain.url])).rows[0].n);

test("a list holds the account's memories in OpenBrain's order, a page at a time, with the offset of the next page", async () => {
  const first = await list("?limit=2");
  assert.equal(first.status, 200);
  const page = await first.json() as any;
  assert.deepEqual(titles(page), ["Seeds go in the shed", "Seed order"]);
  assert.equal(page.next, 2);
  assert.deepEqual(Object.keys(page.memories[0]).sort(), ["content", "createdAt", "id", "kind", "metadata", "source", "space", "supersededBy", "tags", "title"]);

  const last = await (await list("?limit=2&offset=2")).json() as any;
  assert.deepEqual(titles(last), ["Dentist on Friday"]);
  assert.equal(last.next, null, "a short page is the last");
  assert.ok(brain.requests.includes("GET /api/memories"));
});

test("space= and q= are passed to OpenBrain, and only a search is metered", async () => {
  const before = await searches();
  assert.deepEqual(titles(await (await list("?space=household")).json()), ["Seed order"]);
  assert.deepEqual(titles(await (await list("?space=alice")).json()), ["Seeds go in the shed", "Dentist on Friday"]);
  assert.equal(await searches(), before, "a plain list is not a search");
  assert.deepEqual(titles(await (await list("?q=seed")).json()), ["Seeds go in the shed", "Seed order"]);
  assert.deepEqual(titles(await (await list("?q=seed&space=household")).json()), ["Seed order"]);
  assert.equal(await searches(), before + 2, "each search counts once");
});

test("a page from an OpenBrain that ignores space= still holds only that space, and still says where the next page is", async () => {
  brain.ignoreSpace = true;
  try {
    const page = await (await list("?space=household&limit=2")).json() as any;
    assert.deepEqual(titles(page), ["Seed order"]);
    assert.equal(page.next, 2, "the page OpenBrain sent was full, so there may be more");
  } finally {
    brain.ignoreSpace = false;
  }
});

test("the account page's own token (a dashboard- client) searches without being metered", async () => {
  const before = await searches();
  assert.deepEqual(titles(await (await list("?q=seed", "tok-alice-dashboard")).json()), ["Seeds go in the shed", "Seed order"]);
  assert.equal(await searches(), before, "not metered, so not the person's last use either");
  await list("?q=seed");
  assert.equal(await searches(), before + 1, "the same person's own token still is");
});

test("one account never sees another's memories in a list", async () => {
  assert.deepEqual(titles(await (await list("?q=seeds", "tok-bob")).json()), ["Bob's seeds"]);
});

test("limit, offset, q and space are checked before OpenBrain is asked", async () => {
  for (const query of ["?limit=0", "?limit=101", "?limit=x", "?offset=-1", "?offset=1.5", "?offset=10001", `?q=${"a".repeat(501)}`, "?space=Not%20a%20space"]) {
    const res = await list(query);
    assert.equal(res.status, 400, query);
    assert.match(((await res.json()) as any).error, /limit|offset|q |space/, query);
  }
});

test("a list without a token, or with one OpenBrain refuses, is refused", async () => {
  assert.equal((await fetch(`${url}/api/memories`)).status, 401);
  assert.equal((await list("", "tok-nobody")).status, 401);
});

test("a memory's history lists every version the account can see, oldest first", async () => {
  const first = brain.add("alice", { title: "Gate code", content: "1234" });
  const second = brain.supersede(first.id, { title: "Gate code", content: "5678" });
  const res = await fetch(`${url}/api/memories/${second.id}/history`, { headers: { authorization: "Bearer tok-alice" } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as any[]).map((m) => m.content), ["1234", "5678"]);
  assert.equal((await fetch(`${url}/api/memories/${first.id}/history`, { headers: { authorization: "Bearer tok-bob" } })).status, 404, "nor another account's");
  assert.equal((await fetch(`${url}/api/memories/${first.id}/history`)).status, 401);
});
