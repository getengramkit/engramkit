import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { dbUrl, valkeyUrl } from "./helpers.ts";

const freePort = async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

test("the server logs a database connection that drops while idle, and keeps running", { timeout: 30_000 }, async () => {
  const brain = new FakeOpenBrain();
  await brain.start();
  brain.add("alice", { title: "idle connection memory" });
  const app = `ektest-${crypto.randomUUID()}`;
  const db = new URL(dbUrl);
  db.searchParams.set("application_name", app);
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.ts"], {
    env: { ...process.env, DATABASE_URL: db.href, VALKEY_URL: valkeyUrl, OPENBRAIN_URL: brain.url, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "", exited = false;
  child.stderr.on("data", (c) => (stderr += c));
  child.on("exit", () => (exited = true));
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  try {
    await new Promise<void>((resolve) => child.stdout.on("data", (c) => String(c).includes("listening") && resolve()));
    const res = await fetch(`http://127.0.0.1:${port}/api/recall`, {
      method: "POST", headers: { authorization: "Bearer tok-alice", "content-type": "application/json" }, body: JSON.stringify({ query: "idle" }),
    });
    assert.equal(res.status, 200);
    const { rowCount } = await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1", [app]);
    assert.ok(rowCount! > 0, "the server held an idle database connection");
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(exited, false, `the server is still running; it wrote:\n${stderr}`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    // By class and SQLSTATE (57P01, terminated by an administrator), not by its message.
    assert.match(stderr, /idle database connection failed: \w+ 57P01/);
  } finally {
    child.kill();
    await admin.query("delete from lineage where tenant = $1", [`${brain.url}#alice`]);
    await admin.end();
    await brain.stop();
  }
});

test("a setting that is empty, as compose passes one that isn't set, has its default", { timeout: 30_000 }, async () => {
  const port = await freePort();
  const id = crypto.randomUUID();
  const child = spawn(process.execPath, ["src/server.ts"], {
    env: {
      ...process.env, DATABASE_URL: dbUrl, VALKEY_URL: valkeyUrl, PORT: String(port), OPENBRAIN_URL_TEMPLATE: "http://127.0.0.1:1/{brain}",
      ENGRAMKIT_ADMIN_TOKEN: "admin-secret", LINK_TOKEN_KEY: "ab".repeat(32), LINK_TIMEOUT_MS: "", LINK_DAILY_SEARCHES: "",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const admin = new pg.Client({ connectionString: dbUrl });
  await admin.connect();
  try {
    await new Promise<void>((resolve) => child.stdout.on("data", (c) => String(c).includes("listening") && resolve()));
    const headers = { authorization: "Bearer admin-secret", "content-type": "application/json" };
    const put = await fetch(`http://127.0.0.1:${port}/admin/brains/alpha/links/${id}`, {
      method: "PUT", headers, body: JSON.stringify({ account: "alice", target: "beta", targetAccount: "alice", label: "Beta", token: "t" }),
    });
    assert.equal(put.status, 200, await put.clone().text());
    const link = (await (await fetch(`http://127.0.0.1:${port}/admin/links/${id}`, { headers })).json()) as any;
    assert.equal(link.dailyCap, 1000);
  } finally {
    child.kill();
    await admin.query("delete from brain_link where id = $1", [id]);
    await admin.end();
  }
});
