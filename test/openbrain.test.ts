import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenBrain, OpenBrainError } from "../src/openbrain.ts";

// What callers are told when OpenBrain refuses a request: engramkit's own words for the refusals it knows, and for a
// 400 OpenBrain's own field message when it is a plain one, so a client can see which field to fix.
let answer: { status: number; body: string } = { status: 200, body: "{}" };
const upstream = createServer((req, res) => {
  req.resume();
  req.on("end", () => res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body));
});
let server: Server = upstream;
let url = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const memory = { title: "t", content: "c", kind: "note", source: "test" };
async function refusal(status: number, body: unknown, call: (ob: OpenBrain) => Promise<unknown> = (ob) => ob.remember(memory)) {
  answer = { status, body: typeof body === "string" ? body : JSON.stringify(body) };
  const logs: string[] = [];
  const err = await call(new OpenBrain(url, "tok", (l) => logs.push(l))).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof OpenBrainError, `expected an OpenBrainError, got ${err}`);
  return { status: err.status, message: err.message, logs };
}

test("a 400 with a plain field message passes the message on", async () => {
  assert.deepEqual((await refusal(400, { error: "content: at most 20000 characters" })).message,
    "OpenBrain refused this (content: at most 20000 characters).");
  assert.deepEqual((await refusal(400, { error: "title: Too big: expected string to have <=200 characters; kind: Invalid input" })).message,
    "OpenBrain refused this (title: Too big: expected string to have <=200 characters; kind: Invalid input).");
});

test("a 400 whose text isn't a plain field message stays generic, and the log has only its status", async () => {
  for (const body of [
    { error: "Error: boom\n    at Object.<anonymous> (/srv/openbrain/src/http.ts:12:5)" },
    { error: "something broke" },
    { error: `content: ${"x".repeat(400)}` },
    { error: "content: bad \u0007 bell" },
    { error: 42 },
    "<html>Bad Request</html>",
    "",
  ]) {
    const r = await refusal(400, body);
    assert.deepEqual([r.status, r.message], [400, "OpenBrain answered 400."], JSON.stringify(body));
    assert.match(r.logs.join("\n"), /: 400$/m);
    assert.ok(r.logs.every((l) => !/boom|broke|xxx|bell|Bad Request/.test(l)), "what OpenBrain said stays out of the log");
  }
});

test("superseding a memory that is already superseded is a 409, in engramkit's words, naming the version that superseded it", async () => {
  const newer = "019b5a3c-1f02-7e94-b0a7-23c6e8d4f9a2";
  const r = await refusal(409, { error: `Memory 019b5a3c-1f00-7a11-8c3e-5d2f9a7b1c01 is already superseded by ${newer}; supersede that one instead.` },
    (ob) => ob.supersede("019b5a3c-1f00-7a11-8c3e-5d2f9a7b1c01", memory));
  assert.deepEqual([r.status, r.message], [409, `that memory is already superseded by ${newer}: supersede its newest version instead.`]);
  const plain = await refusal(409, { error: "conflict" }, (ob) => ob.supersede("x", memory));
  assert.deepEqual([plain.status, plain.message], [409, "that memory is already superseded: supersede its newest version instead."]);
});

test("a memory refused as secret-looking is a 422, in engramkit's words, without OpenBrain's preview of the secret", async () => {
  const r = await refusal(422, { error: "Rejected: this looks like it contains a secret (aws-access-key: AKIA…MPLE). Store a reference instead: the env var name, the secret manager path, or the file path." });
  assert.equal(r.status, 422);
  assert.equal(r.message, "OpenBrain refused this memory: it looks like it holds a secret, such as a password, token or key. Store a reference instead: the env var name, the secret manager path or the file path.");
  assert.doesNotMatch(r.message, /AKIA/);
});
