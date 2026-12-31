import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler } from "../src/http.ts";
import type { Engram } from "../src/engram.ts";

// A dashboard on another site watches a self-hosted brain through engramkit: the live stream and the connection calls
// are OpenBrain's own, and engramkit only passes them on. The OpenBrain here answers with what it was sent.
const listen = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const PASS = "aGVhZA.Ym9keQ.c2lnbg";
let brain: Server, front: Server, hosted: Server, url = "", hostedUrl = "";
let asked: { method?: string; url?: string; authorization?: string; body: string }[] = [];
let streaming: IncomingMessage | undefined, closed: Promise<void> | undefined;

before(async () => {
  brain = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    asked.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
    if (req.headers.authorization === "Bearer wrong") return void res.writeHead(401, { "content-type": "application/json" }).end('{"error":"missing or wrong bearer token"}');
    if (req.url?.startsWith("/api/stream")) {
      streaming = req;
      closed = new Promise((r) => res.on("close", () => r()));
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" });
      res.write(": connected\n\n");
      return void setTimeout(() => res.write('event: memory\ndata: {"id":"m1"}\n\n'), 50);
    }
    if (req.method === "DELETE") return void res.writeHead(204).end();
    res.writeHead(201, { "content-type": "application/json" }).end('{"id":"c1"}');
  });
  const engram = { openbrainUrl: await listen(brain) } as unknown as Engram;
  front = createServer(createHandler(engram, { onError: () => {}, onRequest: () => {} }));
  hosted = createServer(createHandler(() => engram, { onError: () => {}, onRequest: () => {} }));
  [url, hostedUrl] = [await listen(front), await listen(hosted)];
});
after(() => Promise.all([brain, front, hosted].map((s) => { s.closeAllConnections(); return new Promise((r) => s.close(r)); })));

const call = (path: string, bearer: string, init: RequestInit = {}, at = url) => fetch(at + path, { ...init, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } });

test("the live stream arrives as OpenBrain sends it, and closes there when the reader leaves", async () => {
  asked = [];
  const abort = new AbortController();
  const res = await call("/api/stream?kind=fact", PASS, { signal: abort.signal });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  let text = "";
  while (!text.includes("m1")) text += new TextDecoder().decode((await reader.read()).value);
  assert.equal(text, ': connected\n\nevent: memory\ndata: {"id":"m1"}\n\n');
  assert.deepEqual(asked, [{ method: "GET", url: "/api/stream?kind=fact", authorization: `Bearer ${PASS}`, body: "" }]);
  abort.abort();
  await closed;
  assert.ok(streaming);
});

test("connection calls and their refusals are OpenBrain's", async () => {
  asked = [];
  const made = await call("/api/dashboard-connections", "tok", { method: "POST", body: '{"pass":"p"}' });
  assert.deepEqual([made.status, await made.json()], [201, { id: "c1" }]);
  assert.equal((await call("/api/dashboard-connections/c1", PASS, { method: "DELETE" })).status, 204);
  assert.deepEqual(asked.map((a) => [a.method, a.url, a.body]), [["POST", "/api/dashboard-connections", '{"pass":"p"}'], ["DELETE", "/api/dashboard-connections/c1", ""]]);
  const refused = await call("/api/stream", "wrong");
  assert.deepEqual([refused.status, await refused.json()], [401, { error: "missing or wrong bearer token" }]);
});

test("a caller asks OpenBrain whose token it holds, and what it may do", async () => {
  asked = [];
  await call("/api/whoami", "tok");
  assert.deepEqual(asked.map((a) => [a.method, a.url, a.authorization]), [["GET", "/api/whoami", "Bearer tok"]]);
});

test("a pass only reads: it can't write, clear links or use MCP", async () => {
  asked = [];
  for (const [method, path] of [["POST", "/api/memories"], ["DELETE", "/api/links"], ["POST", "/mcp"], ["POST", "/api/recall"]] as const) {
    const res = await call(path, PASS, { method, body: method === "POST" ? "{}" : undefined });
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.match((await res.json()).error, /only reads/);
  }
  assert.deepEqual(asked, []);
});

test("hosted brains don't offer the stream, which would keep them awake", async () => {
  asked = [];
  assert.equal((await call("/b/demo/api/stream", "tok", {}, hostedUrl)).status, 404);
  assert.deepEqual(asked, []);
});
