import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHandler } from "../src/http.ts";

// A browser page on an allowed origin, such as the docs' API playground, may call the REST API with a key the reader
// types in. Nothing here reaches a brain: the route knows none, so every request ends before one would be used.
const DOCS = "https://engramkit.com";
let server: Server;
let url = "";

before(async () => {
  server = createServer(createHandler(() => null, { onError: () => {}, corsOrigins: [DOCS] }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((r) => server.close(() => r())));

const preflight = (path: string, origin: string, headers = "authorization, content-type, x-end-user") =>
  fetch(url + path, { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": headers } });

test("a preflight from an allowed origin is answered for the REST API, hosted and single", async () => {
  for (const path of ["/b/demo/api/recall", "/api/recall", "/b/demo/api/end-users/u-1"]) {
    const res = await preflight(path, DOCS);
    assert.equal(res.status, 204, path);
    assert.equal(res.headers.get("access-control-allow-origin"), DOCS);
    assert.deepEqual(res.headers.get("access-control-allow-methods")?.split(/,\s*/).sort(), ["DELETE", "GET", "POST"]);
    assert.deepEqual(res.headers.get("access-control-allow-headers")?.split(/,\s*/).sort(), ["authorization", "content-type", "x-end-user"]);
    assert.equal(res.headers.get("access-control-allow-credentials"), null);
    assert.match(res.headers.get("vary") ?? "", /origin/i);
    assert.equal(await res.text(), "");
  }
});

test("a preflight from any other origin, or for a path outside the REST API, gets no CORS headers", async () => {
  for (const [path, origin] of [["/b/demo/api/recall", "https://evil.example"], ["/b/demo/api/recall", "http://engramkit.com"],
    ["/b/demo/mcp", DOCS], ["/admin/brains/demo", DOCS], ["/b/demo/apix", DOCS]]) {
    const res = await preflight(path!, origin!);
    assert.notEqual(res.status, 204, `${path} from ${origin}`);
    assert.equal(res.headers.get("access-control-allow-origin"), null, `${path} from ${origin}`);
    await res.body?.cancel();
  }
});

test("answers to an allowed origin, refusals included, can be read by the page, without credentials", async () => {
  const noToken = await fetch(url + "/b/demo/api/recall", { method: "POST", headers: { origin: DOCS }, body: "{}" });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.headers.get("access-control-allow-origin"), DOCS);
  assert.equal(noToken.headers.get("access-control-allow-credentials"), null);
  assert.match(noToken.headers.get("vary") ?? "", /origin/i);
  // An import answers with Location and a busy server with Retry-After; a page can only read headers it is shown.
  assert.deepEqual(noToken.headers.get("access-control-expose-headers")?.split(/,\s*/).sort(), ["location", "retry-after"]);

  const noBrain = await fetch(url + "/b/demo/api/okf", { headers: { origin: DOCS, authorization: "Bearer t" } });
  assert.equal(noBrain.status, 404);
  assert.equal(noBrain.headers.get("access-control-allow-origin"), DOCS);
});

test("answers to other origins carry no allow-origin, though caches are told the answer depends on the origin", async () => {
  const res = await fetch(url + "/b/demo/api/recall", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  assert.match(res.headers.get("vary") ?? "", /origin/i);
  await res.body?.cancel();
});

test("with no origins configured, nothing changes", async () => {
  const plain = createServer(createHandler(() => null, { onError: () => {} }));
  await new Promise<void>((r) => plain.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
  try {
    const pre = await fetch(base + "/b/demo/api/recall", { method: "OPTIONS", headers: { origin: DOCS, "access-control-request-method": "POST" } });
    assert.equal(pre.status, 401);
    assert.equal(pre.headers.get("access-control-allow-origin"), null);
    assert.equal(pre.headers.get("vary"), null);
    await pre.body?.cancel();
  } finally {
    await new Promise<void>((r) => plain.close(() => r()));
  }
});
