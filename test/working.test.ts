import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WorkingMemory, type WorkingOptions } from "../src/working.ts";
import { testValkey } from "./helpers.ts";

const client = testValkey();
const prefixes: string[] = [];
// Every test gets its own key prefix, and everything under it is deleted at the end, `active` set included.
after(async () => {
  for (const prefix of prefixes) {
    const keys = [];
    for await (const batch of client.scanStream({ match: `${prefix}*` })) keys.push(...(batch as string[]));
    if (keys.length) await client.del(...keys);
  }
  await client.quit();
});
const fresh = (extra: Partial<WorkingOptions> = {}) => {
  const prefix = `ektest:${crypto.randomUUID()}:`;
  prefixes.push(prefix);
  return new WorkingMemory(client, { prefix, ttlSeconds: 60, ...extra });
};

test("a test client for a Valkey that isn't running fails at once instead of retrying forever", { timeout: 5_000 }, async () => {
  const down = createServer();
  await new Promise<void>((r) => down.listen(0, "127.0.0.1", r));
  const { port } = down.address() as AddressInfo;
  await new Promise<void>((r) => down.close(() => r()));
  const valkey = testValkey(`redis://127.0.0.1:${port}`);
  const start = performance.now();
  await assert.rejects(valkey.ping());
  assert.ok(performance.now() - start < 2_000);
  valkey.disconnect();
});

test("a session holds at most maxUsed distinct memories: ids it already has don't count, and a use that would overflow records none of its ids", async () => {
  const wm = fresh({ maxUsed: 3 });
  assert.equal(await wm.use("t1", "s1", ["a", "b"]), true);
  assert.equal(await wm.use("t1", "s1", ["b", "c"]), true);
  assert.equal(await wm.use("t1", "s1", ["a", "d", "e"]), false);
  assert.equal(await wm.use("t1", "s1", ["c", "a"]), true);
  assert.deepEqual((await wm.peek("t1", "s1")).used, ["a", "b", "c"]);
  assert.equal(await wm.use("t1", "s2", ["x"]), true, "another session has its own room");
});

test("a session holds at most maxNotes notes", async () => {
  const wm = fresh({ maxNotes: 2 });
  assert.equal(await wm.note("t1", "s1", "one"), true);
  assert.equal(await wm.note("t1", "s1", "two"), true);
  assert.equal(await wm.note("t1", "s1", "three"), false);
  assert.deepEqual((await wm.peek("t1", "s1")).notes, ["one", "two"]);
});

test("without limits set, a session may use 200 distinct memories and keep 100 notes", async () => {
  const wm = fresh();
  assert.equal(await wm.use("t1", "s1", Array.from({ length: 200 }, (_, i) => `m${i}`)), true);
  assert.equal(await wm.use("t1", "s1", ["one more"]), false);
  for (let i = 0; i < 100; i++) assert.equal(await wm.note("t1", "s1", `n${i}`), true);
  assert.equal(await wm.note("t1", "s1", "one more"), false);
});

test("a session remembers which memories were used, once each, in first-use order", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["b", "a"]);
  await wm.use("t1", "s1", ["a", "c"]);
  assert.deepEqual((await wm.peek("t1", "s1")).used, ["b", "a", "c"]);
});

test("first-use order holds when two uses land in the same millisecond", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["z"], 1_000);
  await wm.use("t1", "s1", ["a", "z", "m"], 1_000);
  assert.deepEqual((await wm.peek("t1", "s1")).used, ["z", "a", "m"]);
});

test("an id repeated within one use is kept once, at its first position", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["b", "a", "b"]);
  assert.deepEqual((await wm.peek("t1", "s1")).used, ["b", "a"]);
});

test("notes are kept in order, and sessions and tenants are separate", async () => {
  const wm = fresh();
  await wm.note("t1", "s1", "first");
  await wm.note("t1", "s1", "second");
  await wm.note("t1", "s2", "other session");
  await wm.note("t2", "s1", "other tenant");
  assert.deepEqual((await wm.peek("t1", "s1")).notes, ["first", "second"]);
  assert.deepEqual((await wm.peek("t1", "s2")).notes, ["other session"]);
  assert.deepEqual((await wm.peek("t2", "s1")).notes, ["other tenant"]);
});

test("used memories are separate per session and per tenant", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"]);
  await wm.use("t1", "s2", ["b"]);
  await wm.use("t2", "s1", ["c"]);
  assert.deepEqual(await wm.peek("t1", "s1"), { used: ["a"], notes: [] });
  assert.deepEqual(await wm.peek("t1", "s2"), { used: ["b"], notes: [] });
  assert.deepEqual(await wm.peek("t2", "s1"), { used: ["c"], notes: [] });
});

test("a colon in a tenant or session name can't reach another tenant's session", async () => {
  const wm = fresh();
  await wm.note("t:x", "y", "t:x's note");
  assert.deepEqual((await wm.peek("t", "x:y")).notes, []);
  await wm.note("http://brain:8787#bob", "s", "bob's note");
  assert.deepEqual((await wm.peek("http://brain", "8787#bob:s")).notes, []);
  assert.deepEqual(await wm.drain("http://brain", "8787#bob:s"), { used: [], notes: [] });
  assert.deepEqual((await wm.peek("http://brain:8787#bob", "s")).notes, ["bob's note"]);
});

test("keys live under the prefix, and two prefixes don't see each other's sessions", async () => {
  const one = fresh();
  const two = fresh();
  assert.ok(one.key("t1", "s1", "used").startsWith(prefixes.at(-2)!));
  assert.notEqual(one.key("t1", "s1", "used"), one.key("t1", "s1", "notes"));
  await one.use("t1", "s1", ["a"], 1_000);
  await one.note("t1", "s1", "n", 1_000);
  assert.deepEqual(await two.peek("t1", "s1"), { used: [], notes: [] });
  assert.deepEqual(await two.idle(2_000), []);
  assert.deepEqual(await one.idle(2_000), [{ tenant: "t1", session: "s1" }]);
});

test("peek on a session that never existed is empty, and does not make it active", async () => {
  const wm = fresh();
  assert.deepEqual(await wm.peek("t1", "nobody"), { used: [], notes: [] });
  assert.deepEqual(await wm.idle(Number.MAX_SAFE_INTEGER), []);
});

test("drain hands back the session once and clears it", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a", "b"]);
  await wm.note("t1", "s1", "n");
  assert.deepEqual(await wm.drain("t1", "s1"), { used: ["a", "b"], notes: ["n"] });
  assert.deepEqual(await wm.drain("t1", "s1"), { used: [], notes: [] });
});

test("drain deletes the session's keys and takes it out of the active set, and nothing else", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"], 1_000);
  await wm.note("t1", "s1", "n", 1_000);
  await wm.use("t1", "s2", ["b"], 1_000);
  await wm.drain("t1", "s1");
  assert.equal(await client.exists(wm.key("t1", "s1", "used"), wm.key("t1", "s1", "notes")), 0);
  assert.deepEqual(await wm.idle(2_000), [{ tenant: "t1", session: "s2" }]);
  assert.deepEqual((await wm.peek("t1", "s2")).used, ["b"]);
});

test("drain of a session that never existed is empty", async () => {
  const wm = fresh();
  assert.deepEqual(await wm.drain("t1", "nobody"), { used: [], notes: [] });
});

test("two consolidators draining the same session at once: one gets it all, the other nothing", async () => {
  const wm = fresh();
  const other = client.duplicate();
  try {
    const wm2 = new WorkingMemory(other, { prefix: prefixes.at(-1)!, ttlSeconds: 60 });
    for (let round = 0; round < 20; round++) {
      const session = `s${round}`;
      await wm.use("t1", session, ["a", "b", "c"]);
      await wm.note("t1", session, "n");
      const results = await Promise.all([wm.drain("t1", session), wm2.drain("t1", session)]);
      const full = results.filter((r) => r.used.length > 0);
      assert.equal(full.length, 1, `round ${round}: exactly one drain gets the session`);
      assert.deepEqual(full[0], { used: ["a", "b", "c"], notes: ["n"] });
      assert.deepEqual(results.find((r) => r !== full[0]), { used: [], notes: [] });
    }
  } finally {
    await other.quit();
  }
});

test("idle lists sessions with no activity since the cutoff", async () => {
  const wm = fresh();
  await wm.use("t1", "old", ["a"], 1_000);
  await wm.use("t1", "new", ["a"], 5_000);
  assert.deepEqual(await wm.idle(2_000), [{ tenant: "t1", session: "old" }]);
  await wm.drain("t1", "old");
  assert.deepEqual(await wm.idle(2_000), []);
});

test("idle's cutoff is exclusive: activity exactly at the cutoff is not idle", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"], 2_000);
  assert.deepEqual(await wm.idle(2_000), []);
  assert.deepEqual(await wm.idle(2_001), [{ tenant: "t1", session: "s1" }]);
});

test("any use or note moves the session's last activity forward", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"], 1_000);
  await wm.note("t1", "s1", "n", 3_000);
  assert.deepEqual(await wm.idle(2_000), []);
  await wm.use("t1", "s1", ["b"], 5_000);
  assert.deepEqual(await wm.idle(4_000), []);
  assert.deepEqual(await wm.idle(6_000), [{ tenant: "t1", session: "s1" }]);
});

test("idle hands back tenant and session names exactly, colons and all", async () => {
  const wm = fresh();
  await wm.note("http://brain:8787#bob", "a:b", "n", 1_000);
  assert.deepEqual(await wm.idle(2_000), [{ tenant: "http://brain:8787#bob", session: "a:b" }]);
});

test("session keys expire after the TTL", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"]);
  await wm.note("t1", "s1", "n");
  for (const part of ["used", "notes"] as const) {
    const ttl = await client.ttl(wm.key("t1", "s1", part));
    assert.ok(ttl > 0 && ttl <= 60, `${part} has a TTL of ${ttl}`);
  }
});

test("activity on a session refreshes the TTL of all its keys", async () => {
  const wm = fresh();
  await wm.use("t1", "s1", ["a"]);
  await wm.note("t1", "s1", "n");
  // Stand in for time passing: both keys are close to expiring.
  await client.expire(wm.key("t1", "s1", "used"), 5);
  await client.expire(wm.key("t1", "s1", "notes"), 5);
  await wm.use("t1", "s1", ["b"]);
  assert.ok((await client.ttl(wm.key("t1", "s1", "used"))) > 5, "use refreshes the used key");
  assert.ok((await client.ttl(wm.key("t1", "s1", "notes"))) > 5, "use refreshes the notes key too");
  await client.expire(wm.key("t1", "s1", "used"), 5);
  await wm.note("t1", "s1", "m");
  assert.ok((await client.ttl(wm.key("t1", "s1", "used"))) > 5, "a note refreshes the used key too");
});
