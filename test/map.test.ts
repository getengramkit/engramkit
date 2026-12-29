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

// GET /api/map: the account's newest memories, without their content, and the links it learned among them, for the
// account page's map. Only memories OpenBrain lists for the caller are on it, and only links with both ends among them,
// so a space the account has left never shows, even though the links learned while it was in it are still kept.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
let server: Server;
let url = "";
const ids: Record<string, string> = {};

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  const engram = new Engram({
    db: pool, openbrainUrl: brain.url,
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  server = createServer(createHandler(engram, { onError: () => {}, adminToken: "test-admin-token" }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  brain.spaces.set("solar", { label: "Solar project", manager: "bob", members: new Set(["alice", "bob"]), archived: false });
  ids.inverter = brain.add("alice", { title: "Inverter: Victron MultiPlus", content: "In the garage.", tags: ["solar"] }).id;
  ids.permit = brain.add("bob", { title: "Town permit needs a diagram", content: "One-line drawing.", space: "solar" }).id;
  ids.battery = brain.add("bob", { title: "Battery bank 48 V", content: "Four modules.", space: "solar" }).id;
  ids.diary = brain.add("bob", { title: "Bob's diary", content: "Private." }).id;
  await use("tok-alice", "s1", [ids.inverter!, ids.permit!]);
  await use("tok-alice", "s2", [ids.permit!, ids.battery!]);
  await use("tok-alice", "s3", [ids.permit!, ids.battery!]);
  await use("tok-bob", "s4", [ids.diary!, ids.permit!]);
});

after(async () => {
  await clearTenants(pool, brain.url);
  await new Promise<void>((r) => server.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

async function use(token: string, session: string, used: string[]) {
  const post = (path: string, body: unknown) => fetch(`${url}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await post("/api/use", { session, ids: used })).status, 200);
  assert.equal((await post(`/api/sessions/${session}/end`, {})).status, 200);
}

const map = async (query = "", token = "tok-alice") => {
  const res = await fetch(`${url}/api/map${query}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200, query);
  return await res.json() as any;
};
const pairsOf = (body: any) => body.links.map((l: any) => [l.a, l.b].sort().join(" ")).sort();
const pair = (x: string, y: string) => [ids[x]!, ids[y]!].sort().join(" ");

test("the map holds the memories the account sees, without their content, and the links it learned among them, strongest first", async () => {
  const body = await map();
  assert.deepEqual(body.memories.map((m: any) => m.title).sort(), ["Battery bank 48 V", "Inverter: Victron MultiPlus", "Town permit needs a diagram"]);
  assert.deepEqual(Object.keys(body.memories[0]).sort(), ["author", "createdAt", "id", "kind", "space", "tags", "title"]);
  assert.ok(!JSON.stringify(body).includes("In the garage."), "no memory's content is on the map");
  assert.deepEqual(body.memories.find((m: any) => m.id === ids.inverter), {
    id: ids.inverter, title: "Inverter: Victron MultiPlus", kind: "note", space: "alice", author: null,
    createdAt: body.memories.find((m: any) => m.id === ids.inverter).createdAt, tags: ["solar"],
  });
  assert.deepEqual(body.links.map((l: any) => [l.a, l.b].sort().join(" ")), [pair("permit", "battery"), pair("inverter", "permit")]);
  assert.ok(Math.abs(body.links[0].weight - 0.75) < 1e-6, "used together twice: 0.5, then halfway again to 1");
  assert.equal(body.links[0].fired, 2);
  assert.equal(typeof body.links[0].lastFired, "string");
  assert.equal(body.more, false);
});

test("another account's map holds only what it sees and its own links", async () => {
  const body = await map("", "tok-bob");
  assert.deepEqual(body.memories.map((m: any) => m.title).sort(), ["Battery bank 48 V", "Bob's diary", "Town permit needs a diagram"]);
  assert.deepEqual(pairsOf(body), [pair("diary", "permit")], "alice's links are hers");
  assert.ok(!JSON.stringify(await map()).includes(ids.diary!), "and bob's private memory is never on alice's map");
});

test("a link follows its memory to the memory's newest version", async () => {
  const newer = brain.supersede(ids.inverter!, { title: "Inverter: Victron MultiPlus II" });
  try {
    const body = await map();
    assert.ok(body.memories.some((m: any) => m.id === newer.id && m.title === "Inverter: Victron MultiPlus II"));
    assert.ok(!body.memories.some((m: any) => m.id === ids.inverter), "only current versions are on the map");
    assert.ok(pairsOf(body).includes([newer.id, ids.permit!].sort().join(" ")));
  } finally {
    brain.memories = brain.memories.filter((m) => m.id !== newer.id);
    brain.memories.find((m) => m.id === ids.inverter)!.supersededBy = null;
  }
});

test("once the account leaves a space, that space's memories and the links to them are off its map, though the links are kept", async () => {
  brain.spaces.get("solar")!.members.delete("alice");
  try {
    const body = await map();
    assert.deepEqual(body.memories.map((m: any) => m.title), ["Inverter: Victron MultiPlus"]);
    assert.deepEqual(body.links, []);
    const text = JSON.stringify(body);
    for (const gone of [ids.permit!, ids.battery!, "Town permit", "Battery bank"]) assert.ok(!text.includes(gone), gone);
    const { rows } = await pool.query("select count(*)::int as n from link where tenant = $1", [`${brain.url}#alice`]);
    assert.equal(rows[0].n, 2, "the links stay, for if the account is added back");
  } finally {
    brain.spaces.get("solar")!.members.add("alice");
  }
  assert.equal((await map()).links.length, 2, "added back, the account sees them again");
});

test("limit keeps the newest memories, says there are more, and drops links to memories left off", async () => {
  const body = await map("?limit=1");
  assert.equal(body.memories.length, 1);
  assert.equal(body.more, true);
  assert.deepEqual(body.links, [], "a link needs both its memories on the map");
  assert.equal((await map("?limit=3")).more, false, "exactly as many as the account sees is not more");
  assert.equal((await map("?limit=2")).links.length, 1);
});

test("limit is checked before OpenBrain is asked, and the map needs a token OpenBrain accepts", async () => {
  for (const query of ["?limit=0", "?limit=501", "?limit=x", "?limit=1.5"]) {
    const res = await fetch(`${url}/api/map${query}`, { headers: { authorization: "Bearer tok-alice" } });
    assert.equal(res.status, 400, query);
    assert.match(((await res.json()) as any).error, /limit/, query);
  }
  assert.equal((await fetch(`${url}/api/map`)).status, 401);
  assert.equal((await fetch(`${url}/api/map`, { headers: { authorization: "Bearer tok-nobody" } })).status, 401);
});
