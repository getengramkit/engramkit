import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type pg from "pg";
import { Engram, type EngramOptions } from "../src/engram.ts";
import { WorkingMemory } from "../src/working.ts";
import { createHandler } from "../src/http.ts";
import { LinkedBrains } from "../src/linked.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { withTx, testValkey } from "./helpers.ts";

// Every read through engramkit is recorded in read_access: who, when, which brain, what kind of read and which
// memories came back. These run in rolled-back transactions, so the append-only log keeps none of their rows.
const alpha = new FakeOpenBrain();
const beta = new FakeOpenBrain();
const valkey = testValkey();
before(async () => { await alpha.start(); await beta.start(); });
after(async () => { await alpha.stop(); await beta.stop(); await valkey.quit(); });

const engram = (db: pg.Client, brain: FakeOpenBrain, extra: Partial<EngramOptions> = {}) => new Engram({
  db, openbrainUrl: brain.url,
  working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
  links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  ...extra,
});
const brief = (r: { actor: string; account: string; endUser: string; action: string; memories: string[] }) =>
  [r.actor, r.account, r.endUser, r.action, [...r.memories].sort()];

test("every read records who read, how, and which memories came back, and never what was searched for", () =>
  withTx(async (db) => {
    const query = `kettle-${crypto.randomUUID()}`;
    const kettle = alpha.add("alice", { title: `Kettle ${query}`, content: "descale monthly" });
    const newer = alpha.add("alice", { title: `Kettle ${query}`, content: "descale weekly" }, kettle.id);
    alpha.addEndUser("app", "user-42");
    const e = engram(db, alpha);
    await e.recall("tok-alice", { query });
    await e.list("tok-alice", { query });
    await e.list("tok-alice", {});
    await e.get("tok-alice", newer.id);
    await e.history("tok-alice", newer.id);
    await e.map("tok-alice");
    await Array.fromAsync(await e.exportOkf("tok-alice"));
    // The account page's own token reads as the person's session; an app's key, as the app, for its end user.
    await e.recall("tok-alice-dashboard", { query });
    await e.recall({ token: "tok-app", endUser: "user-42" }, { query });
    await e.exportEndUser("tok-app", "user-42");
    const { reads, next } = await e.reads();
    assert.equal(next, null);
    assert.deepEqual(reads.map(brief), [
      ["agent-token", "app", "user-42", "export", []],
      ["agent-token", "app", "user-42", "recall", []],
      ["member-session", "alice", "", "recall", [newer.id]],
      ["agent-token", "alice", "", "export", [newer.id]],
      ["agent-token", "alice", "", "map", [newer.id]],
      ["agent-token", "alice", "", "history", [kettle.id, newer.id].sort()],
      ["agent-token", "alice", "", "get", [newer.id]],
      ["agent-token", "alice", "", "list", [newer.id]],
      ["agent-token", "alice", "", "search", [newer.id]],
      ["agent-token", "alice", "", "recall", [newer.id]],
    ]);
    assert.ok(reads.every((r) => r.link === null && !Number.isNaN(Date.parse(r.at))));
    const { rows } = await db.query("select row_to_json(r)::text as row from read_access r where brain = $1", [alpha.url]);
    assert.ok(rows.length === 10 && rows.every((r) => !r.row.includes(query)), "no row holds the query");
  }));

test("a read that fails records nothing", () =>
  withTx(async (db) => {
    const e = engram(db, alpha);
    await assert.rejects(e.get("tok-alice", crypto.randomUUID()));
    await assert.rejects(e.recall("not-a-token", { query: "x" }));
    assert.deepEqual((await e.reads()).reads, []);
  }));

test("a read through a linked brain is recorded in that brain's log, with the link and the person's account there", () =>
  withTx(async (db) => {
    const fakes: Record<string, FakeOpenBrain> = { alpha, beta };
    const find = async (brain: string) => (fakes[brain] ? { openbrainUrl: fakes[brain].url, tenantUrl: fakes[brain].url } : null);
    const linked = new LinkedBrains({ db, find, key: "ab".repeat(32), timeoutMs: 1000 });
    beta.tokens.set("tok-alice-beta", "alice-b");
    beta.clients.set("tok-alice-beta", "xbrain-0123456789abcdef");
    const theirs = beta.add("alice-b", { title: "shed: oil the hinges" });
    const id = crypto.randomUUID();
    await linked.put("alpha", id, { account: "alice", target: "beta", targetAccount: "alice-b", label: "Household", token: "tok-alice-beta" });
    const own = engram(db, alpha, { linked });
    const target = engram(db, beta);
    const answer = await own.recall("tok-alice", { query: "shed" });
    assert.equal(answer.linked?.[0]?.status, "ok");
    assert.deepEqual((await target.reads()).reads.map((r) => [r.actor, r.account, r.endUser, r.link, r.action, r.memories]),
      [["linked-brain", "alice-b", "", id, "search", [theirs.id]]]);
    // The person's own brain records their own recall, not the linked brain's memories.
    assert.deepEqual((await own.reads()).reads.map((r) => [r.actor, r.action]), [["agent-token", "recall"]]);
    // Deleting either brain forgets its links, and the reads made through them.
    await linked.forgetBrain("alpha");
    assert.deepEqual((await target.reads()).reads, []);
  }));

test("the log refuses changes and deletes; deleting a brain or erasing an end user removes its rows, and only those", () =>
  withTx(async (db) => {
    alpha.addEndUser("app", "user-7");
    alpha.addEndUser("app", "user-8");
    const e = engram(db, alpha);
    const other = engram(db, alpha, { tenantUrl: "http://other-brain.test" });
    await e.recall("tok-alice", { query: "x" });
    await e.recall({ token: "tok-app", endUser: "user-7" }, { query: "x" });
    await e.recall({ token: "tok-app", endUser: "user-8" }, { query: "x" });
    await other.recall("tok-alice", { query: "x" });
    for (const sql of [
      "update read_access set memories = '{}' where brain = $1",
      "delete from read_access where brain = $1",
      "truncate read_access",
    ]) {
      await db.query("savepoint s");
      await assert.rejects(db.query(sql, sql.includes("$1") ? [alpha.url] : []), /read_access is append-only/, sql);
      await db.query("rollback to savepoint s");
    }
    await e.eraseEndUser("tok-app", "user-7");
    assert.deepEqual((await e.reads()).reads.map((r) => [r.account, r.endUser]), [["app", "user-8"], ["alice", ""]]);
    await e.purge();
    assert.deepEqual((await e.reads()).reads, []);
    assert.equal((await other.reads()).reads.length, 1, "another brain's log is kept");
  }));

test("the log is in the order of its numbers, not their digits, and pages without skipping or repeating", () =>
  withTx(async (db) => {
    const e = engram(db, alpha);
    const ids = ["999999999998", "999999999999", "1000000000000", "1000000000001"];
    for (const id of ids)
      await db.query(`insert into read_access (id, brain, actor, account, action, memories) overriding system value
        values ($1, $2, 'agent-token', 'alice', 'recall', '{}')`, [id, alpha.url]);
    assert.deepEqual((await e.reads()).reads.map((r) => r.id), ids.toReversed());
    const paged: string[] = [];
    for (let before: string | undefined, page; ; before = page.next) {
      page = await e.reads({ before, limit: 1 });
      paged.push(...page.reads.map((r) => r.id));
      if (!page.next) break;
    }
    assert.deepEqual(paged, ids.toReversed());
  }));

test("the admin API pages through a brain's reads, newest first, and only with the admin token", () =>
  withTx(async (db) => {
    const e = engram(db, alpha);
    for (let i = 0; i < 3; i++) await e.recall("tok-alice", { query: `q${i}` });
    const server = createServer(createHandler(async (brain) => (brain === "alpha" ? e : null), { adminToken: "admin-secret", onError: () => {} }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string, token = "admin-secret") => fetch(url + path, { headers: { authorization: `Bearer ${token}` } });
    try {
      assert.equal((await get("/admin/brains/alpha/reads", "wrong")).status, 401);
      assert.equal((await get("/admin/brains/nope/reads")).status, 404);
      assert.equal((await get("/admin/brains/alpha/reads?limit=0")).status, 400);
      const first = await (await get("/admin/brains/alpha/reads?limit=2")).json() as { reads: { id: string }[]; next: string | null };
      assert.equal(first.reads.length, 2);
      assert.ok(first.next);
      const rest = await (await get(`/admin/brains/alpha/reads?limit=2&before=${first.next}`)).json() as { reads: { id: string }[]; next: string | null };
      assert.equal(rest.reads.length, 1);
      assert.equal(rest.next, null);
      const ids = [...first.reads, ...rest.reads].map((r) => BigInt(r.id));
      assert.deepEqual(ids, [...ids].sort((a, b) => (a > b ? -1 : 1)), "newest first");
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  }));
