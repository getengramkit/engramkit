import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { ImportSlots } from "../src/imports.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// The HTTP tests go through a real connection pool, so they use their own tenant (account) and clean up after it.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
let server: Server;
let url = "";

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  brain.tokens.set("tok-http", "http-user");
  const engram = new Engram({
    db: pool, openbrainUrl: brain.url,
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
    imports: new ImportSlots(2),
  });
  server = createServer(createHandler(engram, { onError: () => {} }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  // Every account these tests used is filed under this run's stand-in OpenBrain; an import's concepts go with it.
  await clearTenants(pool, brain.url);
  await new Promise<void>((r) => server.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

// Polls an import's status, as a client would, until it stops running.
async function settled(location: string, token = "tok-http") {
  for (let tries = 0; tries < 2000; tries++) {
    const res = await fetch(url + location, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const job = await res.json() as any;
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`${location} was still running`);
}

// Holds the stand-in's writes until the function it returns is called.
function holdWrites() {
  let open = () => {};
  const held = new Promise<void>((r) => (open = r));
  brain.hold = (route) => (route === "POST /api/memories" ? held : undefined);
  return () => {
    brain.hold = null;
    open();
  };
}
const concept = (path: string) => ({ path, content: `---\ntype: Note\ntitle: ${path}\n---\n\nbody of ${path}\n` });

async function mcp(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

test("health needs no token, everything else does", async () => {
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await fetch(`${url}/api/okf`)).status, 401);
  assert.equal((await fetch(`${url}/api/okf`, { headers: { authorization: "Bearer wrong" } })).status, 401);
});

test("a request path that isn't a URL, such as //[, is a 400 and the server keeps answering", async () => {
  const { port } = server.address() as AddressInfo;
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.end("GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
    let data = "";
    socket.on("data", (d) => (data += d)).on("end", () => resolve(data)).on("error", reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.match(reply, /bad request path/);
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
});

test("an agent recalls, uses, ends the session, and then gets the linked memory through MCP", async () => {
  const a = brain.add("http-user", { title: "capybara diet", content: "grasses" });
  const b = brain.add("http-user", { title: "vet phone number", content: "555-0100" });
  const client = await mcp("tok-http");
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["add_note", "end_session", "forget_links", "get_memory", "get_working_memory", "list_due_memories", "list_links", "list_spaces", "recall_memories", "record_use", "retract_memory", "save_memory", "supersede_memory"]);

  await client.callTool({ name: "record_use", arguments: { session: "chat-1", ids: [a.id, b.id] } });
  await client.callTool({ name: "add_note", arguments: { session: "chat-1", text: "capybara seems ill" } });
  const working = (await client.callTool({ name: "get_working_memory", arguments: { session: "chat-1" } })).structuredContent as any;
  assert.deepEqual(working.notes, ["capybara seems ill"]);
  await client.callTool({ name: "end_session", arguments: { session: "chat-1" } });

  const recalled = (await client.callTool({ name: "recall_memories", arguments: { query: "capybara" } })).structuredContent as any;
  assert.deepEqual(recalled.memories.map((m: any) => m.title), ["capybara diet", "vet phone number"]);
  assert.equal(recalled.memories[1].via[0].from, a.id);
  await client.close();
});

test("MCP's tools that only read say so, and every memory id is explained", async () => {
  const client = await mcp("tok-http");
  const { tools } = await client.listTools();
  await client.close();
  assert.deepEqual(tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort(), ["get_memory", "get_working_memory", "list_due_memories", "list_links", "list_spaces", "recall_memories"]);
  const unexplained = tools.filter((t) => { const id = t.inputSchema.properties?.id as { description?: string } | undefined; return id && !id.description; });
  assert.deepEqual(unexplained.map((t) => t.name), []);
});

test("MCP's recall says when each memory was last updated, also one reached through a learned link", async () => {
  const tank = brain.add("http-user", { title: "axolotl tank", content: "cold water" });
  const first = brain.add("http-user", { title: "aquarium shop", content: "1 Elm St" });
  const client = await mcp("tok-http");
  await client.callTool({ name: "record_use", arguments: { session: "chat-dates", ids: [tank.id, first.id] } });
  await client.callTool({ name: "end_session", arguments: { session: "chat-dates" } });
  const newer = brain.supersede(first.id, { content: "2 Elm St" });
  tank.createdAt = "2023-12-27T23:30:00.000Z";
  first.createdAt = "2022-01-01T00:00:00.000Z";
  newer.createdAt = "2026-03-02T08:00:00.000Z";

  const got = await client.callTool({ name: "recall_memories", arguments: { query: "axolotl" } }) as any;
  assert.deepEqual(got.structuredContent.memories.map((m: any) => [m.id, m.updated]), [[tank.id, tank.createdAt], [newer.id, newer.createdAt]]);
  assert.equal(got.content[0].text, [
    `${tank.id} · note · updated 2023-12-27 · axolotl tank — cold water`,
    `${newer.id} · note · updated 2026-03-02 · aquarium shop (linked via ${tank.id}) — 2 Elm St`,
  ].join("\n"));
  await client.close();
});

test("an MCP tool's unexpected error reaches the client as \"internal error\", and its details go to the error log", async () => {
  const errors: unknown[] = [];
  const db = { query: async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:5432"); } };
  const engram = new Engram({
    db, openbrainUrl: brain.url,
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  const broken = createServer(createHandler(engram, { onError: (e) => errors.push(e) }));
  await new Promise<void>((r) => broken.listen(0, "127.0.0.1", r));
  brain.add("http-user", { title: "broken db memory" });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(broken.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { authorization: "Bearer tok-http" } } }));
  try {
    const got = await client.callTool({ name: "recall_memories", arguments: { query: "broken" } }) as any;
    assert.equal(got.isError, true);
    assert.equal(got.content[0].text, "internal error");
    assert.ok(errors.some((e) => String(e).includes("10.1.2.3")), "the error log has the details");
  } finally {
    await client.close();
    broken.closeAllConnections();
    await new Promise<void>((r) => broken.close(() => r()));
  }
});

test("an MCP tool's expected error keeps its message", async () => {
  const client = await mcp("tok-http");
  const got = await client.callTool({ name: "get_memory", arguments: { id: "0190ffff-0000-7000-8000-00000000dead" } }) as any;
  assert.equal(got.isError, true);
  assert.match(got.content[0].text, /not found/);
  await client.close();
});

test("the OKF endpoints export and import a bundle", async () => {
  brain.add("http-user", { title: "okf http memory" });
  const auth = { authorization: "Bearer tok-http", "content-type": "application/json" };
  const { files } = await (await fetch(`${url}/api/okf`, { headers: auth })).json() as any;
  assert.ok(files.some((f: any) => f.path === "index.md"));
  const accepted = await fetch(`${url}/api/okf`, { method: "POST", headers: auth, body: JSON.stringify({ rightToCopy: true, files }) });
  assert.equal(accepted.status, 202);
  const job = await accepted.json() as any;
  assert.equal(accepted.headers.get("location"), `/api/okf/jobs/${job.id}`);
  const done = await settled(accepted.headers.get("location")!);
  assert.equal(done.status, "done");
  assert.equal(done.created, 0, "its own export is already there");
  assert.equal((await fetch(`${url}/api/okf`, { method: "POST", headers: auth, body: "{nope" })).status, 400);
});

test("an import is refused unless its sender confirms the right to copy it, and keeps when they did", async () => {
  const files = [concept("confirmed.md")];
  for (const said of [{}, { rightToCopy: false }, { rightToCopy: "true" }]) {
    const refused = await post("/api/okf", JSON.stringify({ files, ...said }));
    assert.deepEqual([refused.status, (await refused.json() as any).error],
      [400, "rightToCopy: send true to confirm that you have the right to copy these files into the brain and are responsible for them"], JSON.stringify(said));
  }
  const accepted = await post("/api/okf", JSON.stringify({ files, rightToCopy: true }));
  assert.equal(accepted.status, 202);
  const job = await settled(accepted.headers.get("location")!);
  assert.ok(Math.abs(Date.now() - Date.parse(job.confirmedAt)) < 60_000);
});

test("an import's status is only for its own account, and an id that isn't one is not found", async () => {
  const accepted = await post("/api/okf", JSON.stringify({ rightToCopy: true, files: [concept("status-only-mine.md")] }));
  const location = accepted.headers.get("location")!;
  await settled(location);
  assert.equal((await fetch(url + location, { headers: { authorization: "Bearer tok-bob" } })).status, 404);
  for (const id of ["not-a-job", crypto.randomUUID(), "%E0%A4%A"])
    assert.equal((await fetch(`${url}/api/okf/jobs/${id}`, { headers: { authorization: "Bearer tok-http" } })).status, 404, id);
});

test("while an account's import runs, another bundle is a 409; with every slot busy, an import is a 503 to try again", async () => {
  brain.tokens.set("tok-http-2", "http-user-2");
  brain.tokens.set("tok-http-3", "http-user-3");
  const as = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
  const release = holdWrites();
  const running: string[] = [];
  try {
    for (const token of ["tok-http", "tok-http-2"]) {
      const res = await post("/api/okf", JSON.stringify({ rightToCopy: true, files: [concept(`slot-${token}.md`)] }), as(token));
      assert.equal(res.status, 202);
      running.push(res.headers.get("location")!);
    }
    const again = await post("/api/okf", JSON.stringify({ rightToCopy: true, files: [concept("another.md")] }));
    assert.equal(again.status, 409);
    assert.match(((await again.json()) as any).error, /already running/);
    const busy = await post("/api/okf", JSON.stringify({ rightToCopy: true, files: [concept("busy.md")] }), as("tok-http-3"));
    assert.equal(busy.status, 503);
    assert.equal(busy.headers.get("retry-after"), "30");
  } finally {
    release();
  }
  for (const [i, location] of running.entries()) assert.equal((await settled(location, ["tok-http", "tok-http-2"][i])).status, "done");
});

test("an export is streamed: it starts arriving while the server is still reading OpenBrain", { timeout: 10_000 }, async () => {
  brain.add("http-user", { title: "okf streamed memory" });
  let lists = 0, release = () => {}, reached = () => {};
  const held = new Promise<void>((r) => (release = r));
  const waiting = new Promise<void>((r) => (reached = r));
  // The first list is the export's first pass; the second, its first page of concepts, is held.
  brain.hold = (route) => (route === "GET /api/memories" && ++lists === 2 ? (reached(), held) : undefined);
  try {
    const res = await fetch(`${url}/api/okf`, { headers: { authorization: "Bearer tok-http" } });
    await waiting;
    assert.equal(res.status, 200, "the response began while its concepts were still being read");
    release();
    const { files } = await res.json() as any;
    assert.ok(files.some((f: any) => f.content.includes("title: okf streamed memory")));
  } finally {
    brain.hold = null;
    release();
  }
});

test("an export that fails partway is cut off, so a client never takes part of a bundle for all of it", async () => {
  brain.add("http-user", { title: "okf cut off memory" });
  let lists = 0;
  // The first list is the export's first pass; the second, its first page of concepts.
  brain.fail = (route) => (route === "GET /api/memories" && ++lists === 2 ? 500 : undefined);
  try {
    const res = await fetch(`${url}/api/okf`, { headers: { authorization: "Bearer tok-http" } });
    assert.equal(res.status, 200);
    await assert.rejects(res.text());
  } finally {
    brain.fail = null;
  }
});

test("an OpenBrain that can't be reached is a 502 that says so, without its address; the details go to the log", async () => {
  const { Engram } = await import("../src/engram.ts");
  const logs: string[] = [];
  const gone = createServer();
  await new Promise<void>((r) => gone.listen(0, "127.0.0.1", r));
  const closedPort = (gone.address() as AddressInfo).port;
  await new Promise<void>((r) => gone.close(() => r()));
  const engram = new Engram({
    db: pool, openbrainUrl: `http://127.0.0.1:${closedPort}`, log: (line) => logs.push(line),
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 1, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  const down = createServer(createHandler(engram, { onError: () => {} }));
  await new Promise<void>((r) => down.listen(0, "127.0.0.1", r));
  const res = await fetch(`http://127.0.0.1:${(down.address() as AddressInfo).port}/api/recall`, {
    method: "POST", headers: { authorization: "Bearer secret-token-value", "content-type": "application/json" }, body: JSON.stringify({ query: "a" }),
  });
  assert.equal(res.status, 502);
  const { error } = await res.json() as any;
  assert.match(error, /can't be reached/);
  assert.doesNotMatch(error, /127\.0\.0\.1|ECONNREFUSED/, "the caller is not told where OpenBrain is");
  assert.ok(logs.some((l) => l.includes(`127.0.0.1:${closedPort}`) && l.includes("ECONNREFUSED")), "the log has the address and the reason");
  assert.ok(logs.every((l) => !l.includes("secret-token-value")), "no token in the log");
  await new Promise<void>((r) => down.close(() => r()));
});

// Sends a recall through the gateway to an OpenBrain stand-in that answers with `answer`. Anything the gateway logs goes into `logs`.
async function recallAgainst(answer: (res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage) => void, logs: string[] = []) {
  const brain = createServer((req, res) => answer(res, req));
  await new Promise<void>((r) => brain.listen(0, "127.0.0.1", r));
  const engram = new Engram({
    db: pool, openbrainUrl: `http://127.0.0.1:${(brain.address() as AddressInfo).port}`, log: (line) => logs.push(line),
    working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 1, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  const front = createServer(createHandler(engram, { onError: () => {} }));
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/api/recall`, {
      method: "POST", headers: { authorization: "Bearer x", "content-type": "application/json" }, body: JSON.stringify({ query: "a" }),
    });
    return { status: res.status, error: (await res.json() as any).error as string };
  } finally {
    front.closeAllConnections(); brain.closeAllConnections();
    await new Promise<void>((r) => front.close(() => r()));
    await new Promise<void>((r) => brain.close(() => r()));
  }
}

test("a whoami answer without an account name is a 502, so no token is filed under a made-up account", async () => {
  for (const body of ["{}", '{"account":""}', '{"account":7}', "null"]) {
    const logs: string[] = [];
    const { status, error } = await recallAgainst((res) => res.writeHead(200, { "content-type": "application/json" }).end(body), logs);
    assert.equal(status, 502, body);
    assert.match(error, /OpenBrain/, body);
    assert.ok(logs.some((l) => l.includes("whoami")), `the log says what came back for ${body}`);
  }
});

test("a brain paused at its spend limit is a 503 that says why", async () => {
  // A hosting platform answers 503 for a brain stopped at its spend limit, or one that is still starting.
  const { status, error } = await recallAgainst((res) => res.writeHead(503, { "content-type": "application/json" }).end('{"error":"spend_limit_reached"}'));
  assert.equal(status, 503);
  assert.match(error, /paused.*spend limit/);
});

test("a brain whose address was made private is a 503 that says it is paused, not a bad-token 401", async () => {
  // A suspended brain's private address is refused by its host's proxy, with a 401, before OpenBrain sees the request.
  const { status, error } = await recallAgainst((res) => res.writeHead(401, { "content-type": "application/json; charset=utf-8" }).end('{"error":"unauthorized"}'));
  assert.equal(status, 503);
  assert.match(error, /paused/);
});

test("OpenBrain's own refusal of a wrong token stays a 401, in engramkit's words", async () => {
  const { status, error } = await recallAgainst((res) => res.writeHead(401, { "content-type": "application/json" }).end('{"error":"missing or wrong bearer token"}'));
  assert.equal(status, 401);
  assert.match(error, /rejected the token/);
  assert.doesNotMatch(error, /missing or wrong/, "what OpenBrain said is not echoed");
});

test("an OpenBrain error body, address and path stay out of the response; the log has the status and route, not the body", async () => {
  const logs: string[] = [];
  const { status, error } = await recallAgainst((res) => res.writeHead(500, { "content-type": "text/plain" }).end("relation memories_idx does not exist at db-internal.example:5432"), logs);
  assert.equal(status, 502);
  assert.doesNotMatch(error, /memories_idx|db-internal|127\.0\.0\.1|\/api\//);
  assert.ok(logs.some((l) => l.includes("500") && l.includes("GET /api/whoami")), "the log has the status and route");
  assert.ok(logs.every((l) => !l.includes("memories_idx")), "what OpenBrain said stays out of the log: it can quote a memory");
  assert.ok(logs.every((l) => !l.includes("Bearer")), "no credentials in the log");
});

test("a brain that takes 17 seconds to wake from a cold stop still answers", { timeout: 60_000 }, async () => {
  // A cold-stopped hosted brain took 16.5 s to answer its first request.
  const { status } = await recallAgainst((res, req) => {
    if (req.url !== "/api/whoami") return res.writeHead(200, { "content-type": "application/json" }).end("[]");
    setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end('{"account":"cold"}'), 17_000);
  });
  assert.equal(status, 200);
});

const asHttpUser = (extra: Record<string, string> = {}) => ({ authorization: "Bearer tok-http", "content-type": "application/json", ...extra });
const post = (path: string, body: string, headers: Record<string, string> = asHttpUser()) => fetch(`${url}${path}`, { method: "POST", headers, body });

test("a caller whose token OpenBrain rejects is refused before the server reads its body", async () => {
  const wrong = { authorization: "Bearer not-a-token", "content-type": "application/json" };
  for (const path of ["/api/recall", "/api/use", "/api/okf", "/mcp"])
    assert.equal((await post(path, "{nope", wrong)).status, 401, `${path} refuses a bad token before it parses a malformed body`);
  assert.equal((await post("/api/recall", JSON.stringify({ query: "x".repeat(2_000_000) }), wrong)).status, 401);
});

test("a body over 1 MB is refused everywhere except an authenticated OKF import", async () => {
  const big = "x".repeat(1_100_000);
  assert.equal((await post("/api/recall", JSON.stringify({ query: big }))).status, 413);
  assert.equal((await post("/api/use", JSON.stringify({ session: "s", ids: [big] }))).status, 413);
  assert.equal((await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: big } }), asHttpUser({ accept: "application/json, text/event-stream" }))).status, 413);
  // Each concept stays within OpenBrain's 20,000 characters of content; together they are over 1 MB.
  const files = Array.from({ length: 60 }, (_, i) => ({ path: `big-${i}.md`, content: `---\ntype: Note\ntitle: big import ${i}\n---\n\n${"x".repeat(19_000)}\n` }));
  const res = await post("/api/okf", JSON.stringify({ rightToCopy: true, files }));
  assert.equal(res.status, 202);
  assert.equal((await settled(res.headers.get("location")!)).created, 60);
});

test("/api/use takes 1 to 50 string ids of at most 200 characters, and a session id", async () => {
  const a = brain.add("http-user", { title: "use validation memory" });
  const use = async (body: unknown) => (await post("/api/use", JSON.stringify(body))).status;
  assert.equal(await use({ session: "v1", ids: [a.id] }), 200);
  assert.equal(await use({ session: "v1", ids: Array.from({ length: 51 }, (_, i) => `id-${i}`) }), 400);
  assert.equal(await use({ session: "v1", ids: ["x".repeat(201)] }), 400);
  assert.equal(await use({ session: "v1", ids: [] }), 400);
  assert.equal(await use({ session: "v1", ids: "nope" }), 400);
  assert.equal(await use({ session: "v1", ids: [42] }), 400);
  assert.equal(await use({ session: "", ids: [a.id] }), 400);
  assert.equal(await use({ ids: [a.id] }), 400);
  assert.equal(await use(null), 400);
});

test("a memory id that isn't valid text, such as a lone surrogate, is a 400 and never reaches OpenBrain", async () => {
  const before = brain.requests.length;
  const res = await post("/api/use", JSON.stringify({ session: "v3", ids: ["\ud800"] }));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /memory id/);
  assert.ok(brain.requests.slice(before).every((r) => !r.includes("/api/memories/")), "OpenBrain was not asked about it");
});

test("a memory OpenBrain has no history for is a 404 through /api/use", async () => {
  const m = brain.add("http-user", { title: "no history here" });
  brain.emptyHistory.add(m.id);
  assert.equal((await post("/api/use", JSON.stringify({ session: "v2", ids: [m.id] }))).status, 404);
});

test("a bundle that can't be read is a 400 and writes nothing", async () => {
  const before = brain.memories.length;
  const note = (path: string, extra = "") => ({ path, content: `---\ntype: Note\n${extra}---\n\nbody\n` });
  for (const files of [
    [note("a.md", "x-engramkit-links:\n  - target: b%E0%A4%A.md\n    weight: 0.5\n"), note("b.md")],
    [note("a.md", "x-engramkit-links:\n  - target: b.md\n    weight: .nan\n"), note("b.md")],
    [note("a.md"), { path: "b.md", content: 7 }],
  ]) {
    const res = await post("/api/okf", JSON.stringify({ rightToCopy: true, files }));
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error, /bundle|link|file/i);
  }
  assert.equal(brain.memories.length, before);
});

test("clearing links needs a token OpenBrain accepts right now, not one it accepted a minute ago", async () => {
  brain.tokens.set("tok-http-rev", "http-rev");
  const hdr = { authorization: "Bearer tok-http-rev", "content-type": "application/json" };
  const a = brain.add("http-rev", { title: "revoked reset a" });
  const b = brain.add("http-rev", { title: "revoked reset b" });
  assert.equal((await post("/api/use", JSON.stringify({ session: "r", ids: [a.id, b.id] }), hdr)).status, 200);
  assert.equal((await post("/api/sessions/r/end", "{}", hdr)).status, 200);
  const tenant = `${brain.url}#http-rev`;
  const links = async () => (await pool.query("select count(*)::int as n from link where tenant = $1", [tenant])).rows[0].n;
  assert.equal(await links(), 1);

  brain.tokens.delete("tok-http-rev");
  assert.equal((await fetch(`${url}/api/links`, { method: "DELETE", headers: hdr })).status, 401);
  assert.equal(await links(), 1, "a revoked token can't wipe the account's links");

  brain.tokens.set("tok-http-rev", "http-rev");
  assert.equal((await fetch(`${url}/api/links`, { method: "DELETE", headers: hdr })).status, 200);
  assert.equal(await links(), 0);
  await pool.query("delete from lineage where tenant = $1", [tenant]);
});

test("recall takes a limit that is a whole number from 1 to 50, and returns 10 without one", async () => {
  for (let i = 0; i < 12; i++) brain.add("http-user", { title: `narwhal ${i}` });
  const recall = async (limit?: unknown) => {
    const res = await post("/api/recall", JSON.stringify({ query: "narwhal", limit }));
    return { status: res.status, ...(await res.json() as any) };
  };
  for (const limit of [0, -1, 51, 1.5, "5", "abc", true, null]) {
    const { status, error } = await recall(limit);
    assert.equal(status, 400, String(limit));
    assert.match(error, /limit/, String(limit));
  }
  assert.equal((await recall()).memories.length, 10);
  assert.equal((await recall(1)).memories.length, 1);
  assert.equal((await recall(50)).memories.length, 12);
});

test("a session id with a bad percent-escape is a 400, not a server error", async () => {
  const bad = await post("/api/sessions/%E0%A4%A/end", "");
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "bad request path" });
  assert.equal((await post("/api/sessions/chat%201/end", "")).status, 200);
});

test("an OpenBrain 200 that isn't JSON is a 502, not the caller's invalid JSON; the log gets its type and size, not its text", async () => {
  for (const body of ["<html>gateway page</html>", "", '{"account":"cut off']) {
    const logs: string[] = [];
    const { status, error } = await recallAgainst((res) => res.writeHead(200, { "content-type": "text/html" }).end(body), logs);
    assert.equal(status, 502, body);
    assert.equal(error, "OpenBrain sent an answer engramkit couldn't read.", body);
    assert.ok(logs.some((l) => l.includes("GET /api/whoami") && l.includes("text/html") && l.includes(`${Buffer.byteLength(body)} bytes`)), `the log says what came back for ${body}`);
    if (body) assert.ok(logs.every((l) => !l.includes(body)), "the answer's text, which may be a customer's memory, stays out of the log");
    assert.ok(logs.every((l) => !l.includes("Bearer")), "no token in the log");
  }
});

test("OpenBrain's 409 and 422 refusals reach REST clients with their status in engramkit's words, and a 400 with OpenBrain's field message", async () => {
  const m = brain.add("http-user", { title: "superseded already" });
  const memory = JSON.stringify({ title: "t", content: "c", kind: "note", source: "test" });
  try {
    brain.fail = (route) => (route.endsWith("/supersede") ? 409 : undefined);
    let res = await post(`/api/memories/${m.id}/supersede`, memory);
    assert.deepEqual([res.status, ((await res.json()) as any).error], [409, "that memory is already superseded: supersede its newest version instead."]);
    brain.fail = (route) => (route === "POST /api/memories" ? 422 : undefined);
    res = await post("/api/memories", memory);
    assert.equal(res.status, 422);
    assert.match(((await res.json()) as any).error, /looks like it holds a secret/);
  } finally {
    brain.fail = null;
  }
  const res = await post("/api/memories", JSON.stringify({ title: "t", content: "x".repeat(20_001), kind: "note", source: "test" }));
  assert.deepEqual([res.status, ((await res.json()) as any).error], [400, "OpenBrain refused this (content: at most 20000 characters)."]);
});
