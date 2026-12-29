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
import { fromBundle, toBundle } from "../src/okf.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, testValkey } from "./helpers.ts";

const brain = new FakeOpenBrain();
const valkey = testValkey();
const pool = new pg.Pool({ connectionString: dbUrl });
let server: Server, url = "";
const auth = { authorization: "Bearer tok-trust", "content-type": "application/json" };
const fields = {
  recheckOn: "2027-03-01", basis: "copied", confidence: "low", outcome: { status: "failed", attempts: 2, error: "exit 1" },
  evidence: [{ type: "url", ref: "https://example.test/a" }], scope: "this deploy", effectiveFrom: "2026-12-01", effectiveTo: "2027-01-31", reopenWhen: "it fails",
};

before(async () => {
  await brain.start();
  await clearTenants(pool, brain.url);
  brain.tokens.set("tok-trust", "trust-user");
  const engram = new Engram({
    db: pool, openbrainUrl: brain.url, working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  server = createServer(createHandler(engram, { onError: () => {} }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await clearTenants(pool, brain.url);
  await new Promise<void>((r) => server.close(() => r()));
  await brain.stop();
  await pool.end();
  await valkey.quit();
});

async function call(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: auth } }));
  try {
    return await client.callTool({ name, arguments: args }) as any;
  } finally {
    await client.close();
  }
}
const picked = (m: any) => Object.fromEntries(Object.keys(fields).map((k) => [k, m[k]]));

test("remember and supersede pass how a memory is known, its outcome, evidence and limits to OpenBrain, over REST and MCP", async () => {
  const memory = { title: "copied fact", content: "c", kind: "fact", source: "test", ...fields };
  const overRest = await (await fetch(`${url}/api/memories`, { method: "POST", headers: auth, body: JSON.stringify(memory) })).json() as any;
  assert.deepEqual(picked(brain.memories.find((m) => m.id === overRest.id)), fields);
  const overMcp = (await call("save_memory", memory)).structuredContent;
  assert.deepEqual(picked(brain.memories.find((m) => m.id === overMcp.id)), fields);
  const next = (await call("supersede_memory", { id: overMcp.id, ...memory, scope: null, confidence: "high" })).structuredContent;
  const stored = brain.memories.find((m) => m.id === next.id)!;
  assert.equal(stored.scope, null);
  assert.equal(stored.confidence, "high");
});

test("recall says what to weigh before relying on a memory, and nothing where there is nothing to say", async () => {
  const guess = brain.add("trust-user", { title: "okapi guess", content: "maybe", qualifiers: "inferred, low confidence" });
  const plain = brain.add("trust-user", { title: "okapi fact", content: "yes" });
  const got = await call("recall_memories", { query: "okapi" });
  const byId = new Map(got.structuredContent.memories.map((m: any) => [m.id, m]));
  assert.equal((byId.get(guess.id) as any).qualifiers, "inferred, low confidence");
  assert.ok(!("qualifiers" in (byId.get(plain.id) as any)));
  assert.match(got.content[0].text, /· \[inferred, low confidence\] okapi guess — maybe/);
  assert.match(got.content[0].text, /\d · okapi fact — yes/);
});

test("due lists memories past their recheck date, also from an OpenBrain that ignores due", async () => {
  brain.memories = [];
  const late = brain.add("trust-user", { title: "late", recheckOn: "2026-01-01", qualifiers: "recheck due since 2026-01-01" });
  brain.add("trust-user", { title: "fresh", recheckOn: "2999-01-01" });
  brain.add("trust-user", { title: "lasting", recheckOn: "never" });
  brain.add("trust-user", { title: "undated" });
  for (const ignoreDue of [false, true]) {
    brain.ignoreDue = ignoreDue;
    const got = await call("list_due_memories", {});
    assert.deepEqual(got.structuredContent.memories.map((m: any) => m.id), [late.id]);
    assert.match(got.content[0].text, /\[recheck due since 2026-01-01\] late/);
    const listed = await (await fetch(`${url}/api/memories?due=true`, { headers: auth })).json() as any;
    assert.deepEqual(listed.memories.map((m: any) => m.id), [late.id]);
  }
  brain.ignoreDue = false;
});

test("an export and import keep them, so an exception doesn't come back as a standing rule", () => {
  const base = { id: "0190aaaa-0000-7000-8000-000000000001", root: "0190aaaa-0000-7000-8000-000000000001", content: "c", kind: "decision", tags: [], source: "test", space: "a", createdAt: "2026-12-01T00:00:00.000Z" };
  const back = fromBundle(toBundle({ title: "t", links: [], memories: [{ ...base, title: "limited", ...fields }, { ...base, id: "x", root: "0190aaaa-0000-7000-8000-000000000002", title: "plain" }] }));
  assert.deepEqual(back.concepts.find((c) => c.title === "limited")!.trust, fields);
  assert.deepEqual(back.concepts.find((c) => c.title === "plain")!.trust, {});
});
