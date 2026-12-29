import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler } from "../src/http.ts";

// Hosted engramkit passes /account on to the control plane, and nothing else of it.
const got: { method: string; url: string; headers: Record<string, unknown>; body: string }[] = [];
let plane: Server, on: Server, off: Server;
const listen = (s: Server) => new Promise<Server>((r) => s.listen(0, "127.0.0.1", () => r(s)));
const at = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const handler = (accountUrl?: string) => createHandler(() => null, { accountUrl, onRequest: () => {}, onError: () => {} });

before(async () => {
  plane = await listen(createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    got.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (!req.headers.authorization && req.method === "POST") return res.writeHead(401, { "content-type": "application/json", "www-authenticate": 'Bearer resource_metadata="x"', "set-cookie": "a=b" }).end("{}");
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  }));
  on = await listen(createServer(handler(at(plane))));
  off = await listen(createServer(handler()));
});
after(() => { for (const s of [plane, on, off]) s.close(); });

test("a call goes on with the agent's token and address, and nothing it shouldn't", async () => {
  const res = await fetch(`${at(on)}/account`, { method: "POST", body: '{"a":1}', headers: { authorization: "Bearer t", "content-type": "application/json", "fly-client-ip": "198.51.100.7", "x-client-ip": "1.1.1.1", cookie: "c=1" } });
  assert.deepEqual([res.status, await res.json()], [200, { ok: true }]);
  const last = got.at(-1)!;
  assert.deepEqual([last.method, last.url, last.body, last.headers.authorization, last.headers["x-client-ip"], last.headers.cookie], ["POST", "/api/account-mcp", '{"a":1}', "Bearer t", "198.51.100.7", undefined]);
});

test("without a token the answer says where to sign in, and the metadata is found", async () => {
  const res = await fetch(`${at(on)}/account`, { method: "POST", body: "{}" });
  assert.deepEqual([res.status, res.headers.get("www-authenticate"), res.headers.get("set-cookie")], [401, 'Bearer resource_metadata="x"', null]);
  assert.equal((await fetch(`${at(on)}/.well-known/oauth-protected-resource/account`)).status, 200);
  assert.equal(got.at(-1)!.url, "/.well-known/oauth-protected-resource/account");
});

test("other methods, large bodies and other paths stop here", async () => {
  const before = got.length;
  assert.equal((await fetch(`${at(on)}/account`)).status, 405);
  assert.equal((await fetch(`${at(on)}/account`, { method: "POST", body: "x".repeat(64 * 1024 + 1) })).status, 413);
  assert.equal((await fetch(`${at(on)}/account/x`, { method: "POST" })).status, 401);
  assert.equal(got.length, before);
});

test("with no account server set there is none, and one that is down answers 502", async () => {
  assert.equal((await fetch(`${at(off)}/account`, { method: "POST" })).status, 401);
  const down = await listen(createServer(handler("http://127.0.0.1:1")));
  assert.equal((await fetch(`${at(down)}/account`, { method: "POST", body: "{}" })).status, 502);
  down.close();
});
