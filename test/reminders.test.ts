import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Engram, type EngramOptions } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { BrainRoutes, hostedRoute } from "../src/routes.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

// A person's agent sets a reminder on a memory through the remind tool (MCP) or POST /api/reminders, and hosted
// engramkit hands it to the control plane once it has read the memory as that person. engramkit also counts the requests
// OpenBrain refuses, by hour, account and kind, for the control plane's security alerts: never what was asked for.
const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
const ADMIN = "test-admin-token";
const SERVICE = "test-service-token";
const sent: { auth?: string; body: any }[] = [];
let answer = { status: 201, body: {} as unknown };
const controlPlane = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  sent.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
  res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
});
let server: Server, base = "", name = "";
let tenantUrl = "";

const engramWith = (openbrainUrl: string, tenant: string) => new Engram({
  db: pool, openbrainUrl, tenantUrl: tenant,
  working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
  links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
} as EngramOptions);

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  brain.addEndUser("app", "erin");
  await new Promise<void>((r) => controlPlane.listen(0, "127.0.0.1", r));
  const routes = new BrainRoutes(pool, brain.url.replace(/:\d+$/, ":{brain}"));
  name = brain.url.match(/:(\d+)$/)![1]!;
  server = createServer(createHandler(hostedRoute(routes, (openbrainUrl, tenant) => { tenantUrl = tenant; return engramWith(openbrainUrl, tenant); }), {
    onError: () => {}, adminToken: ADMIN, routes,
    reminders: { url: `http://127.0.0.1:${(controlPlane.address() as AddressInfo).port}`, token: SERVICE },
  }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await clearTenants(pool, brain.url);
  await pool.query("delete from refusal where brain = $1", [tenantUrl]);
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => controlPlane.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

const call = (path: string, token: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${base}/b/${name}${path}`, {
  method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
});
const remember = async (token: string, title: string) => (await (await call("/api/memories", token, { title, content: `${title}.`, kind: "fact", source: "test" })).json() as any).id as string;

let alices = "";

test("a person's agent sets a reminder over REST, which the control plane is given once the memory reads as theirs", async () => {
  alices = await remember("tok-alice", "Renew the passport");
  answer = { status: 201, body: { reminder: { id: 7, dueAt: "2027-01-08T14:30:00.000Z", status: "scheduled" } } };
  const res = await call("/api/reminders", "tok-alice", { memoryId: alices, at: "2027-01-08T09:30", timeZone: "America/New_York", note: "before the trip" });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { reminder: { id: 7, dueAt: "2027-01-08T14:30:00.000Z", status: "scheduled" } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.auth, `Bearer ${SERVICE}`);
  assert.deepEqual(sent[0]!.body, { brain: name, account: "alice", memoryId: alices, at: "2027-01-08T09:30", timeZone: "America/New_York", note: "before the trip" });
});

test("a reminder is refused on a memory the person can't see, for an app's end user, and with the control plane's reason", async () => {
  sent.length = 0;
  assert.equal((await call("/api/reminders", "tok-bob", { memoryId: alices, at: "2027-01-08T09:30", timeZone: "UTC" })).status, 404);
  const app = await call("/api/reminders", "tok-app", { memoryId: alices, at: "2027-01-08T09:30", timeZone: "UTC" }, { "x-end-user": "erin" });
  assert.equal(app.status, 400);
  assert.match(((await app.json()) as any).error, /people/);
  assert.equal(sent.length, 0, "nothing reaches the control plane");
  answer = { status: 400, body: { error: "that time has passed" } };
  const late = await call("/api/reminders", "tok-alice", { memoryId: alices, at: "2020-01-01T09:00", timeZone: "UTC" });
  assert.equal(late.status, 400);
  assert.equal(((await late.json()) as any).error, "that time has passed");
});

test("the remind tool is offered to agents when reminders are set up, and does the same", async () => {
  sent.length = 0;
  answer = { status: 201, body: { reminder: { id: 8, dueAt: "2027-02-01T09:00:00.000Z", status: "scheduled" } } };
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/b/${name}/mcp`), { requestInit: { headers: { authorization: "Bearer tok-alice" } } }));
  try {
    const { tools } = await client.listTools();
    const remind = tools.find((t) => t.name === "set_reminder");
    assert.ok(remind, "remind is listed");
    assert.match(remind!.description!, /time zone/);
    const done = await client.callTool({ name: "set_reminder", arguments: { memoryId: alices, at: "2027-02-01T09:00", timeZone: "UTC" } }) as any;
    assert.equal(done.isError, undefined);
    assert.equal(done.structuredContent.reminder.id, 8);
    assert.equal(sent[0]!.body.account, "alice");
  } finally {
    await client.close();
  }
});

test("refused requests are counted by hour, account and kind, and read with the admin token", async () => {
  await call(`/api/memories/${alices}`, "tok-bob");
  await call(`/api/memories/${alices}`, "tok-bob");
  await call("/api/recall", "tok-nobody", { query: "x" });
  const since = new Date(Date.now() - 3600_000).toISOString();
  assert.equal((await fetch(`${base}/admin/brains/${name}/refusals?since=${since}`)).status, 401);
  const read = await fetch(`${base}/admin/brains/${name}/refusals?since=${since}`, { headers: { authorization: `Bearer ${ADMIN}` } });
  assert.equal(read.status, 200);
  const { refusals } = await read.json() as any;
  const count = (account: string, kind: string) => refusals.find((r: any) => r.account === account && r.kind === kind)?.count;
  assert.equal(count("bob", "not-found"), 3, "two reads, and the reminder he tried");
  assert.equal(count("", "token-refused"), 1);
  assert.ok(refusals.every((r: any) => /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(r.hour)));
  const { rows } = await pool.query("select * from refusal where brain = $1", [tenantUrl]);
  assert.ok(!JSON.stringify(rows).includes(alices), "what was asked for isn't kept");
});
