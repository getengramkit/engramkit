import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Engram } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { errorFields, routeOf } from "../src/log.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { dbUrl, testValkey } from "./helpers.ts";

// Everything written to stdout and stderr while fn runs, still passed through so the test's own output is kept.
async function captured(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const tee = (write: typeof out) => ((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof out;
  process.stdout.write = tee(out);
  process.stderr.write = tee(err);
  try {
    await fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return chunks.join("");
}

const listen = (server: Server) => new Promise<string>((resolve) =>
  server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

test("no request, success or failure, puts what was stored, searched for or named into stdout or stderr", async () => {
  const canary = `canary-${randomUUID()}`;
  const trip = `trip${randomUUID().slice(0, 8)}`;
  const fake = new FakeOpenBrain();
  await fake.start();
  fake.tokens.set("tok-logs", "logs-user");
  fake.addEndUser("app", `${canary}-${trip}`);
  // An OpenBrain that refuses every memory and says why in words that quote it, as its secret check does.
  const refusing = createServer((req, res) => {
    const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === "/api/whoami") return send(200, { account: "logs-user" });
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => send(422, { error: `content looks like a secret: ${JSON.parse(body || "{}").content}` }));
  });
  const refusingUrl = await listen(refusing);
  const pool = new pg.Pool({ connectionString: dbUrl });
  const valkey = testValkey();
  const engramFor = (openbrainUrl: string) => new Engram({
    db: pool, openbrainUrl,
    working: new WorkingMemory(valkey, { prefix: `ektest:${randomUUID()}:`, ttlSeconds: 60 }),
    links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  });
  const engrams = new Map([["fake", engramFor(fake.url)], ["refusing", engramFor(refusingUrl)]]);
  // No onError: what is under test is what engramkit logs by default.
  const server = createServer(createHandler(async (brain) => engrams.get(brain ?? "") ?? null));
  const url = await listen(server);
  // A row the database refuses, as a constraint engramkit doesn't check first would: an end user whose id holds trip
  // can't be metered, and the error carries Postgres's "Failing row contains (...)" detail.
  const constraint = `log_test_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`alter table usage add constraint ${constraint} check (strpos(end_user, '${trip}') = 0) not valid`);
  const api = (path: string, init: RequestInit & { token?: string; endUser?: string } = {}) => fetch(url + path, {
    ...init,
    headers: {
      authorization: `Bearer ${init.token ?? "tok-logs"}`, "content-type": "application/json",
      ...(init.endUser ? { "x-end-user": init.endUser } : {}),
    },
  });
  const memory = { title: `Title ${canary}`, content: `Content ${canary}`, kind: "note", tags: [], source: "test" };
  const statuses: Record<string, number> = {};
  try {
    const output = await captured(async () => {
      const created = await api("/b/fake/api/memories", { method: "POST", body: JSON.stringify(memory) });
      statuses.remember = created.status;
      const { id } = await created.json() as { id: string };
      statuses.search = (await api(`/b/fake/api/memories?q=${canary}`)).status;
      statuses.recall = (await api("/b/fake/api/recall", { method: "POST", body: JSON.stringify({ query: canary }) })).status;
      statuses.get = (await api(`/b/fake/api/memories/${id}`)).status;
      statuses.history = (await api(`/b/fake/api/memories/${id}/history`)).status;
      // Failures: OpenBrain refusing in words that quote the memory, a body that isn't JSON, and a row the database
      // refuses, through REST and MCP.
      statuses.refused = (await api("/b/refusing/api/memories", { method: "POST", body: JSON.stringify(memory) })).status;
      statuses.badJson = (await api("/b/fake/api/memories", { method: "POST", body: `{"title": "${canary}"` })).status;
      statuses.refusedRow = (await api("/b/fake/api/memories", { method: "POST", body: JSON.stringify(memory), token: "tok-app", endUser: `${canary}-${trip}` })).status;
      const client = new Client({ name: "log-test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/b/fake/mcp`), {
        requestInit: { headers: { authorization: "Bearer tok-app", "x-end-user": `${canary}-${trip}` } },
      }));
      try {
        await client.callTool({ name: "recall_memories", arguments: { query: canary } });
        const refused = await client.callTool({ name: "save_memory", arguments: memory });
        statuses.mcpRefusedRow = refused.isError ? 500 : 200;
      } finally {
        await client.close();
      }
    });
    assert.deepEqual(statuses, { remember: 201, search: 200, recall: 200, get: 200, history: 200, refused: 422, badJson: 400, refusedRow: 500, mcpRefusedRow: 500 });
    assert.ok(!output.includes(canary), `stdout or stderr holds the canary:\n${output.split("\n").filter((l) => l.includes(canary)).join("\n")}`);
    // The failure was logged, by class and SQLSTATE, with the route and brain.
    assert.match(output, /"event":"request failed".*"route":"POST \/b\/:param\/api\/memories".*"status":500.*"brain":"fake".*"error":"DatabaseError","code":"23514"/);
  } finally {
    await pool.query(`alter table usage drop constraint ${constraint}`);
    await pool.query("delete from usage where brain = any($1)", [[fake.url, refusingUrl]]);
    for (const table of ["link", "lineage"]) await pool.query(`delete from ${table} where left(tenant, length($1)) = $1`, [`${fake.url}#`]);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    refusing.closeAllConnections();
    await new Promise((r) => refusing.close(r));
    await fake.stop();
    await pool.end();
    await valkey.quit();
  }
});

test("an error nothing caught stops the process with its class and code on stderr, not its message or detail", () => {
  const canary = `canary-${randomUUID()}`;
  for (const thrown of [
    `throw Object.assign(new Error("${canary}"), { code: "23514", detail: "Failing row contains (${canary})" });`,
    `Promise.reject(Object.assign(new Error("${canary}"), { code: "23514", detail: "Failing row contains (${canary})" }));`,
  ]) {
    const run = spawnSync(process.execPath, ["--input-type=module"], {
      input: `import { exitOnUncaught } from "${new URL("../src/log.ts", import.meta.url).href}"; exitOnUncaught(); ${thrown}`,
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.ok(!(run.stdout + run.stderr).includes(canary), run.stderr);
    assert.match(run.stderr, /"level":"error","event":"(uncaught exception|unhandled rejection)","error":"Error","code":"23514"/);
  }
});

test("an error's log fields are its class and code only; a route's are its fixed words", () => {
  const e = Object.assign(new pg.DatabaseError("new row violates check constraint", 1, "error"), { code: "23514", detail: "Failing row contains (secret)" });
  assert.deepEqual(errorFields(e), { error: "DatabaseError", code: "23514" });
  assert.deepEqual(errorFields(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), { error: "TypeError", code: "ECONNREFUSED" });
  assert.deepEqual(errorFields(Object.assign(new Error("x"), { code: "has spaces in it" })), { error: "Error" });
  assert.equal(routeOf("GET", "/b/acme/api/end-users/alice@example.com/export"), "GET /b/:param/api/end-users/:param/export");
});
