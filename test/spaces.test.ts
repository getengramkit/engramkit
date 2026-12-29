import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// Shared spaces: engramkit passes space names through to OpenBrain, which decides who sees and changes what, and
// mirrors OpenBrain's space endpoints so one connection to engramkit is enough.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
let server: Server;
let url = "";

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  brain.tokens.set("tok-carol", "carol");
  const engram = new Engram({
    db: pool, openbrainUrl: brain.url,
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  server = createServer(createHandler(engram, { onError: () => {} }));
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

const call = (path: string, token: string, init: RequestInit = {}) =>
  fetch(url + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });
const post = (path: string, token: string, body?: unknown) => call(path, token, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
const names = (body: any) => body.spaces.map((s: { name: string }) => s.name);

test("REST lists, makes, relabels, fills and empties shared spaces, as OpenBrain has them", async () => {
  const made = await post("/api/spaces", "tok-alice", { name: "garden", label: "The garden", members: ["bob"] });
  assert.equal(made.status, 201);
  assert.deepEqual(await made.json(), {
    name: "garden", label: "The garden", kind: "space", role: "manager", manager: "alice",
    members: ["alice", "bob"], archived: false, canManage: true, memories: 0,
  });
  assert.deepEqual(names(await (await call("/api/spaces", "tok-alice")).json()), ["alice", "garden"]);
  assert.deepEqual(names(await (await call("/api/spaces", "tok-bob")).json()), ["bob", "garden"]);
  assert.equal((await (await call("/api/spaces/garden", "tok-bob")).json()).role, "member");

  assert.equal((await (await post("/api/spaces/garden/rename", "tok-alice", { label: "Veg patch" })).json()).label, "Veg patch");
  assert.deepEqual((await (await post("/api/spaces/garden/members", "tok-alice", { name: "carol" })).json()).members, ["alice", "bob", "carol"]);
  const handed = await post("/api/spaces/garden/manager", "tok-alice", { name: "carol" });
  assert.equal(handed.status, 200);
  assert.deepEqual(await handed.json().then((s: any) => [s.manager, s.role]), ["carol", "member"]);
  assert.equal((await post("/api/spaces/garden/manager", "tok-alice", { name: "alice" })).status, 403, "no longer alice's to hand on");
  assert.equal((await post("/api/spaces/garden/manager", "tok-carol", { name: "alice" })).status, 200, "carol hands it back");
  const removed = await call("/api/spaces/garden/members/bob", "tok-alice", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.deepEqual((await removed.json()).members, ["alice", "carol"]);
  const left = await call("/api/spaces/garden/members/carol", "tok-carol", { method: "DELETE" });
  assert.equal(left.status, 204, "someone who leaves no longer sees the space");
  assert.equal((await call("/api/spaces/garden", "tok-carol")).status, 404);

  assert.equal((await (await post("/api/spaces/garden/archive", "tok-alice")).json()).archived, true);
  assert.equal((await (await post("/api/spaces/garden/unarchive", "tok-alice")).json()).archived, false);
  assert.equal((await call("/api/spaces/garden", "tok-alice", { method: "DELETE" })).status, 204);
  assert.equal((await call("/api/spaces/garden", "tok-alice")).status, 404);
  assert.ok(brain.requests.includes("DELETE /api/spaces/garden/members/carol"));
});

test("OpenBrain's refusals keep their status, in engramkit's words or OpenBrain's field message", async () => {
  await post("/api/spaces", "tok-alice", { name: "shed", label: "Shed", members: ["bob"] });
  try {
    const notManager = await post("/api/spaces/shed/rename", "tok-bob", { label: "Mine" });
    assert.equal(notManager.status, 403);
    assert.match((await notManager.json()).error, /space's manager or the brain owner/);

    const taken = await post("/api/spaces", "tok-bob", { name: "shed", label: "Again" });
    assert.equal(taken.status, 409);
    assert.equal((await taken.json()).error, "OpenBrain refused this (name: that name is taken).");

    const badLabel = await post("/api/spaces", "tok-alice", { name: "attic", label: "" });
    assert.equal(badLabel.status, 400);
    assert.equal((await badLabel.json()).error, "OpenBrain refused this (label: 1 to 100 characters).");

    await post("/api/memories", "tok-alice", { title: "Rake on the wall", content: "Hook by the door.", kind: "fact", source: "test", space: "shed" });
    const full = await call("/api/spaces/shed", "tok-alice", { method: "DELETE" });
    assert.equal(full.status, 409);
    assert.match((await full.json()).error, /holds memories: archive it instead/);

    assert.equal((await call("/api/spaces/nowhere", "tok-alice")).status, 404);
  } finally {
    brain.spaces.delete("shed");
    brain.memories = brain.memories.filter((m) => m.space !== "shed");
  }
});

test("a space or person name that isn't one is refused before OpenBrain is asked", async () => {
  const asked = brain.requests.length;
  for (const path of ["/api/spaces/Not%20A%20Name", "/api/spaces/garden/members/BAD%2Fname"]) {
    const res = await call(path, "tok-alice", { method: path.includes("members") ? "DELETE" : "GET" });
    assert.equal(res.status, 400, path);
  }
  const listed = await call("/api/memories?space=Household", "tok-alice");
  assert.equal(listed.status, 400);
  assert.match((await listed.json()).error, /shared space you are in/);
  assert.equal(brain.requests.slice(asked).filter((r) => r !== "GET /api/whoami").length, 0);
});

test("members remember into a shared space and recall narrows to it; any member supersedes, only the first author or manager retracts", async () => {
  await post("/api/spaces", "tok-alice", { name: "trip", label: "Summer trip", members: ["bob"] });
  try {
    const ferry = await (await post("/api/memories", "tok-bob", { title: "Ferry at 9", content: "From pier 3.", kind: "fact", source: "test", space: "trip" })).json();
    assert.equal(ferry.space, "trip");
    await post("/api/memories", "tok-bob", { title: "Ferry pass renewal", content: "Due in May.", kind: "fact", source: "test" });

    const all = await (await post("/api/recall", "tok-bob", { query: "ferry" })).json();
    assert.deepEqual(all.memories.map((m: any) => m.title).sort(), ["Ferry at 9", "Ferry pass renewal"]);
    const trip = await (await post("/api/recall", "tok-bob", { query: "ferry", space: "trip" })).json();
    assert.deepEqual(trip.memories.map((m: any) => m.title), ["Ferry at 9"]);
    assert.deepEqual((await (await post("/api/recall", "tok-alice", { query: "ferry" })).json()).memories.map((m: any) => m.title), ["Ferry at 9"], "the other member recalls it");
    assert.equal((await post("/api/recall", "tok-bob", { query: "ferry", space: "Trip!" })).status, 400);

    assert.equal((await post("/api/memories", "tok-carol", { title: "Not mine", content: "x", kind: "fact", source: "test", space: "trip" })).status, 400, "only members write to it");

    // carol joins; she didn't write the memory and doesn't manage the space, so she edits it but can't retract it.
    await post("/api/spaces/trip/members", "tok-alice", { name: "carol" });
    const edited = await post(`/api/memories/${ferry.id}/supersede`, "tok-carol", { title: "Ferry at 10", content: "From pier 4.", kind: "fact", source: "test" });
    assert.equal(edited.status, 201);
    const head = await edited.json();
    assert.equal(head.space, "trip");
    const refused = await post(`/api/memories/${head.id}/retract`, "tok-carol", { reason: "no", source: "test" });
    assert.equal(refused.status, 403, "superseding it doesn't let her retract it");
    assert.match((await refused.json()).error, /author of its first version, its space's manager or the brain owner/);
    assert.equal((await post(`/api/memories/${head.id}/retract`, "tok-alice", { reason: "wrong", source: "test" })).status, 201, "the manager may");
  } finally {
    brain.spaces.delete("trip");
  }
});

test("MCP lists the caller's spaces, recalls one space, and remembers into one", async () => {
  await post("/api/spaces", "tok-alice", { name: "band", label: "The band", members: ["bob"] });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: "Bearer tok-bob" } } }));
  try {
    const tools = (await client.listTools()).tools;
    const listSpaces = tools.find((t) => t.name === "list_spaces");
    assert.ok(listSpaces, "list_spaces is a tool");
    assert.equal(listSpaces.annotations?.readOnlyHint, true);
    assert.ok(tools.find((t) => t.name === "recall_memories")?.inputSchema.properties?.space, "recall takes a space");

    const listed = await client.callTool({ name: "list_spaces", arguments: {} });
    assert.deepEqual(names(listed.structuredContent), ["bob", "band"], "their own space, then the shared ones");
    const kept = await client.callTool({ name: "save_memory", arguments: { title: "Gig on Saturday", content: "At the Crown.", kind: "event", source: "test", space: "band" } });
    assert.equal((kept.structuredContent as any).space, "band");
    const recalled = await client.callTool({ name: "recall_memories", arguments: { query: "gig", space: "band" } });
    assert.deepEqual((recalled.structuredContent as any).memories.map((m: any) => m.space), ["band"]);
  } finally {
    await client.close();
    brain.spaces.delete("band");
  }
});

test("an app's end user gets no list_spaces tool", async () => {
  brain.addEndUser("app", "space-user");
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: "Bearer tok-app", "x-end-user": "space-user" } } }));
  try {
    assert.equal((await client.listTools()).tools.find((t) => t.name === "list_spaces"), undefined);
  } finally {
    await client.close();
  }
});
