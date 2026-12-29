import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { clearTenants, dbUrl, valkeyUrl } from "./helpers.ts";

// Runs the server as an MCP client would start it, with only these settings.
async function withStdio(settings: Record<string, string>, fn: (client: Client) => Promise<void>) {
  const client = new Client({ name: "stdio-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/server.ts", "--stdio"], env: { ...getDefaultEnvironment(), ...settings }, stderr: "ignore" }));
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

test("over stdio the tools are listed before anything else is reached", { timeout: 20_000 }, () =>
  withStdio({ DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", VALKEY_URL: "redis://127.0.0.1:1", OPENBRAIN_URL: "http://127.0.0.1:1", OPENBRAIN_TOKEN: "unused" }, async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(),
      ["add_note", "end_session", "forget_links", "get_memory", "get_working_memory", "list_due_memories", "list_links", "list_spaces", "recall_memories", "record_use", "retract_memory", "save_memory", "supersede_memory"]);
  }));

test("over stdio a call acts as the token's person, and a token OpenBrain refuses reaches nothing", { timeout: 20_000 }, async () => {
  const brain = new FakeOpenBrain();
  await brain.start();
  brain.add("alice", { title: "a stdio memory" });
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  const settings = { DATABASE_URL: dbUrl, VALKEY_URL: valkeyUrl, OPENBRAIN_URL: brain.url };
  try {
    await withStdio({ ...settings, OPENBRAIN_TOKEN: "tok-alice" }, async (client) => {
      const { structuredContent } = await client.callTool({ name: "recall_memories", arguments: { query: "stdio" } });
      assert.deepEqual((structuredContent as { memories: { title: string }[] }).memories.map((m) => m.title), ["a stdio memory"]);
    });
    // A call still running when the client closes stdin is answered before the process ends.
    brain.hold = () => new Promise((r) => setTimeout(r, 200));
    const child = spawn(process.execPath, ["src/server.ts", "--stdio"], { env: { ...getDefaultEnvironment(), ...settings, OPENBRAIN_TOKEN: "tok-alice" }, stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.end([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall_memories", arguments: { query: "stdio" } } },
    ].map((m) => JSON.stringify(m) + "\n").join(""));
    assert.match(await text(child.stdout), /a stdio memory/);
    brain.hold = null;
    await withStdio({ ...settings, OPENBRAIN_TOKEN: "tok-nobody" }, async (client) => {
      const answer = await client.callTool({ name: "recall_memories", arguments: { query: "stdio" } });
      assert.equal(answer.isError, true);
    });
  } finally {
    await clearTenants(admin, brain.url);
    for (const table of ["usage", "refusal"]) await admin.query(`delete from ${table} where brain = $1`, [brain.url]);
    await admin.end();
    await brain.stop();
  }
});

test("over stdio every answer is delivered to a client that closes stdin and reads late", { timeout: 20_000 }, async () => {
  await Promise.all(Array.from({ length: 24 }, async (_, n) => {
    // Through a shell's pipe, with answers from under to over what it holds: what isn't handed over at exit is lost.
    const asked = n + 1;
    const requests = [
      { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      ...Array.from({ length: asked }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" })),
    ].map((m) => JSON.stringify(m) + "\n").join("");
    const child = spawn("/bin/sh", ["-c", '"$0" src/server.ts --stdio | (sleep 1; cat)', process.execPath], {
      env: { ...getDefaultEnvironment(), DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", VALKEY_URL: "redis://127.0.0.1:1", OPENBRAIN_URL: "http://127.0.0.1:1", OPENBRAIN_TOKEN: "unused" }, stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.end(requests);
    const ids = (await text(child.stdout)).trim().split("\n").map((line) => JSON.parse(line).id);
    assert.deepEqual(ids.sort((a, b) => a - b), Array.from({ length: asked + 1 }, (_, i) => i));
  }));
});

const unreachable = { DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", VALKEY_URL: "redis://127.0.0.1:1", OPENBRAIN_URL: "http://127.0.0.1:1" };

test("a missing setting is named on stderr, and no other error is said", { timeout: 20_000 }, async () => {
  for (const [args, settings, missing] of [
    [["src/server.ts"], {}, "DATABASE_URL is not set"],
    [["src/server.ts", "--stdio"], { ...unreachable, OPENBRAIN_URL: "" }, "OPENBRAIN_URL is not set"],
    [["src/server.ts", "--stdio"], unreachable, "OPENBRAIN_TOKEN is not set"],
    [["src/server.ts", "--stdio"], { ...unreachable, OPENBRAIN_URL_TEMPLATE: "http://{brain}.test" }, "--stdio serves one OpenBrain: set OPENBRAIN_URL, not OPENBRAIN_URL_TEMPLATE"],
  ] as const) {
    const child = spawn(process.execPath, args, { env: { ...getDefaultEnvironment(), ...settings }, stdio: ["ignore", "pipe", "pipe"] });
    const [out, err, code] = await Promise.all([text(child.stdout), text(child.stderr), new Promise((r) => child.on("close", r))]);
    assert.deepEqual([out, err, code], ["", `${missing}\n`, 1]);
  }
});
