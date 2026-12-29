import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Engram, InvalidInput, type EngramOptions } from "../src/engram.ts";
import { OpenBrainError } from "../src/openbrain.ts";
import { BundleError, type BundleFile } from "../src/okf.ts";
import { Busy, ImportRunning, ImportSlots, bundleHash } from "../src/imports.ts";
import { WorkingMemory, type WorkingOptions } from "../src/working.ts";
import { FakeOpenBrain } from "./fake-openbrain.ts";
import { withTx, testValkey } from "./helpers.ts";

const brain = new FakeOpenBrain();
const valkey = testValkey();
before(() => brain.start());
after(async () => { await brain.stop(); await valkey.quit(); });

const engram = (db: any, extra: Partial<EngramOptions> = {}, working: Partial<WorkingOptions> = {}) => new Engram({
  db, openbrainUrl: brain.url,
  working: new WorkingMemory(valkey, { prefix: `ektest:${crypto.randomUUID()}:`, ttlSeconds: 60, ...working }),
  links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
  ...extra,
});

const whoamis = () => brain.requests.filter((r) => r === "GET /api/whoami").length;
const exported = async (e: Engram, token: string) => Array.fromAsync(await e.exportOkf(token));
const titleOf = (file: { content: string }) => file.content.match(/^title: (.*)$/m)?.[1];

// Waits for an import to stop running, as a client polling its status would.
async function settled(e: Engram, token: string, id: string) {
  for (let tries = 0; tries < 2000; tries++) {
    const job = await e.importStatus(token, id);
    assert.ok(job, `import ${id} is visible to its own account`);
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`import ${id} was still running`);
}
const imported = async (e: Engram, token: string, files: BundleFile[]) => settled(e, token, (await e.importOkf(token, files)).id);

// Holds the stand-in's writes until the function it returns is called.
function holdWrites() {
  let open = () => {};
  const held = new Promise<void>((r) => (open = r));
  brain.hold = (route) => (route === "POST /api/memories" ? held : undefined);
  return () => {
    brain.hold = null;
    open();
  };
}
const concept = (path: string, content = `body of ${path}`) => ({ path, content: `---\ntype: Note\ntitle: ${path}\n---\n\n${content}\n` });
const memoriesOf = (owner: string) => brain.memories.filter((m) => m.owner === owner);

test("recall without learned links returns OpenBrain's search order", () => withTx(async (db) => {
  const a = brain.add("alice", { title: "kettle descaling", content: "vinegar works" });
  const b = brain.add("alice", { title: "kettle brand", content: "Fellow Stagg" });
  const got = await engram(db).recall("tok-alice", { query: "kettle" });
  assert.deepEqual(got.memories.map((m) => m.id).filter((id) => ([a.id, b.id] as string[]).includes(id)), [a.id, b.id]);
}));

test("memories used together in a session come back together after consolidation", () => withTx(async (db) => {
  const e = engram(db);
  const solar = brain.add("alice", { title: "solar inverter choice", content: "Victron MultiPlus" });
  const permit = brain.add("alice", { title: "Riverton building permit", content: "needs a one-line diagram" });
  assert.equal((await e.recall("tok-alice", { query: "inverter" })).memories.some((m) => m.id === permit.id), false);
  await e.use("tok-alice", "s1", [solar.id, permit.id]);
  assert.deepEqual(await e.consolidate("tok-alice", "s1"), { used: 2, pairs: 1 });
  const got = await e.recall("tok-alice", { query: "inverter" });
  const linked = got.memories.find((m) => m.id === permit.id);
  assert.ok(linked, "the permit memory is recalled through its link");
  assert.equal(linked.via.length, 1);
  assert.equal(linked.via[0]!.from, solar.id);
  assert.ok(Math.abs(linked.via[0]!.weight - 0.5) < 1e-6, "one co-use at eta 0.5, decayed for a few milliseconds");
}));

test("superseding a memory keeps its links, and recall shows the current version", () => withTx(async (db) => {
  const e = engram(db);
  const x = brain.add("alice", { title: "zymurgy yeast", content: "US-05" });
  const y = brain.add("alice", { title: "fermenter temperature", content: "18C" });
  await e.use("tok-alice", "s1", [x.id, y.id]);
  await e.consolidate("tok-alice", "s1");
  const y2 = brain.supersede(y.id, { content: "19C" });
  const got = await e.recall("tok-alice", { query: "zymurgy" });
  assert.ok(got.memories.some((m) => m.id === y2.id));
  assert.equal(got.memories.some((m) => m.id === y.id), false);
}));

test("a retracted memory is not recalled through links, and its links are forgotten", () => withTx(async (db) => {
  const e = engram(db);
  const p = brain.add("alice", { title: "quokka habitat", content: "Rottnest" });
  const q = brain.add("alice", { title: "wrong fact", content: "nope" });
  await e.use("tok-alice", "s1", [p.id, q.id]);
  await e.consolidate("tok-alice", "s1");
  brain.retract(q.id);
  assert.equal((await e.recall("tok-alice", { query: "quokka" })).memories.length, 1);
  const { rows } = await db.query("select count(*)::int as n from link where tenant = $1", [`${brain.url}#alice`]);
  assert.equal(rows[0].n, 0);
}));

test("one account's learning never shows up for another", () => withTx(async (db) => {
  const e = engram(db);
  const m1 = brain.add("alice", { title: "marmot one" });
  const m2 = brain.add("alice", { title: "other thing" });
  await e.use("tok-alice", "s1", [m1.id, m2.id]);
  await e.consolidate("tok-alice", "s1");
  const t1 = brain.add("bob", { title: "marmot bob" });
  const got = await e.recall("tok-bob", { query: "marmot" });
  assert.deepEqual(got.memories.map((m) => m.id), [t1.id]);
}));

test("a session can't use a memory its account can't see", () => withTx(async (db) => {
  const theirs = brain.add("bob", { title: "bob private" });
  await assert.rejects(engram(db).use("tok-alice", "s1", [theirs.id]), /not found|404/i);
}));

test("a bad token is refused", () => withTx(async (db) => {
  await assert.rejects(engram(db).recall("nope", { query: "x" }), /rejected the token/);
}));

test("sweep consolidates sessions that went idle", () => withTx(async (db) => {
  const e = engram(db);
  const a = brain.add("alice", { title: "axolotl tank" });
  const b = brain.add("alice", { title: "axolotl food" });
  await e.use("tok-alice", "s9", [a.id, b.id], 1_000);
  assert.deepEqual(await e.sweep(2_000), { sessions: 1, pairs: 1 });
  const { rows } = await db.query("select count(*)::int as n from link where tenant = $1", [`${brain.url}#alice`]);
  assert.equal(rows[0].n, 1);
}));

test("an OKF export carries the learned links, and importing it into another account rebuilds them", () => withTx(async (db) => {
  const e = engram(db);
  brain.tokens.set("tok-okf1", "okf1");
  brain.tokens.set("tok-okf2", "okf2");
  const a = brain.add("okf1", { title: "heat pump sizing", content: "Manual J says 3 tons", kind: "fact" });
  const b = brain.add("okf1", { title: "heat pump rebate", content: "NYSERDA", kind: "reference" });
  await e.use("tok-okf1", "s1", [a.id, b.id]);
  await e.consolidate("tok-okf1", "s1");
  const files = await exported(e, "tok-okf1");
  assert.ok(files.some((f) => f.path === "index.md"));
  assert.equal(files.filter((f) => f.content.includes("x-engramkit-links")).length, 2);

  const result = await imported(e, "tok-okf2", files);
  assert.deepEqual({ created: result.created, linked: result.linked, skipped: result.skipped }, { created: 2, linked: 1, skipped: 0 });
  const got = await e.recall("tok-okf2", { query: "sizing" });
  assert.deepEqual(got.memories.map((m) => m.title), ["heat pump sizing", "heat pump rebate"]);
}));

test("an export holds every memory, past 20,000 of them", () => withTx(async (db) => {
  brain.tokens.set("tok-big", "big");
  const ids = Array.from({ length: 20_001 }, (_, i) => brain.add("big", { title: `bulk ${i}`, content: `bulk ${i}` }).id);
  try {
    // Lineage is filled in up front, as earlier calls would have, so the test spends its time on the export itself.
    await db.query("insert into lineage (tenant, memory_id, root) select $1, id, id from unnest($2::text[]) as id", [`${brain.url}#big`, ids]);
    const files = await exported(engram(db), "tok-big");
    assert.equal(files.filter((f) => f.path.startsWith("note/") && f.path !== "note/index.md").length, 20_001);
    assert.equal(files.find((f) => f.path === "note/index.md")!.content.split("\n* ").length - 1, 20_001);
  } finally {
    brain.memories = brain.memories.filter((m) => m.owner !== "big");
  }
}));

test("a memory superseded while an export runs is exported as it was when the export began, and one gone is left out", () => withTx(async (db) => {
  brain.tokens.set("tok-drift", "drift");
  brain.add("drift", { title: "drift kept" });
  const changed = brain.add("drift", { title: "drift changed" });
  const gone = brain.add("drift", { title: "drift gone" });
  const files = await engram(db).exportOkf("tok-drift");
  brain.supersede(changed.id, { title: "drift changed again" });
  brain.memories = brain.memories.filter((m) => m.id !== gone.id);
  const all = await Array.fromAsync(files);
  assert.deepEqual(all.filter((f) => !f.path.endsWith("index.md")).map(titleOf).sort(), ["drift changed", "drift kept"]);
  assert.doesNotMatch(all.find((f) => f.path === "note/index.md")!.content, /drift gone/);
}));

test("an import runs in the background: it is accepted at once, and its status shows its progress until it is done", () => withTx(async (db) => {
  brain.tokens.set("tok-bg", "bg");
  const e = engram(db);
  const release = holdWrites();
  let id = "";
  try {
    const job = await e.importOkf("tok-bg", [concept("one.md"), concept("two.md")]);
    assert.deepEqual([job.status, job.total, job.done], ["running", 2, 0]);
    id = job.id;
  } finally {
    release();
  }
  const { status, total, done, created, existing, skipped, linked, errors, error } = await settled(e, "tok-bg", id);
  assert.deepEqual({ status, total, done, created, existing, skipped, linked, errors, error },
    { status: "done", total: 2, done: 2, created: 2, existing: 0, skipped: 0, linked: 0, errors: [], error: null });
}));

test("a bundle of more than 20,000 concepts is accepted, and a token revoked while it runs fails the import with the reason", () => withTx(async (db) => {
  brain.tokens.set("tok-huge", "huge");
  const e = engram(db);
  const release = holdWrites();
  let id = "";
  try {
    const job = await e.importOkf("tok-huge", Array.from({ length: 20_001 }, (_, i) => concept(`n${i}.md`)));
    assert.deepEqual([job.status, job.total], ["running", 20_001]);
    id = job.id;
    brain.tokens.delete("tok-huge");
  } finally {
    release();
  }
  const failed = await settled(e, "tok-huge", id);
  assert.deepEqual([failed.status, failed.error, failed.done], ["failed", "OpenBrain rejected the token.", 0]);
  assert.equal(memoriesOf("huge").length, 0);
}));

test("a concept OpenBrain refuses is skipped with the reason, and the rest are imported", () => withTx(async (db) => {
  brain.tokens.set("tok-refused", "refused");
  const logs: string[] = [];
  const job = await imported(engram(db, { log: (l) => logs.push(l) }), "tok-refused", [concept("fine.md"), concept("huge.md", "x".repeat(20_001))]);
  assert.deepEqual([job.status, job.created, job.skipped], ["done", 1, 1]);
  assert.deepEqual(job.errors, [{ path: "huge.md", reason: "OpenBrain refused this (content: at most 20000 characters)." }]);
  assert.match(logs.join("\n"), /POST \/api\/memories: 400/, "what OpenBrain said goes to the log");
}));

test("an account runs one import at a time, and another account's import is not held up by it", () => withTx(async (db) => {
  brain.tokens.set("tok-one1", "one1");
  brain.tokens.set("tok-one2", "one2");
  const e = engram(db);
  const release = holdWrites();
  let first = "", other = "";
  try {
    first = (await e.importOkf("tok-one1", [concept("first.md")])).id;
    await assert.rejects(e.importOkf("tok-one1", [concept("second.md")]), ImportRunning);
    assert.equal((await e.importOkf("tok-one1", [concept("first.md")])).id, first, "sending the running bundle again names the running import");
    other = (await e.importOkf("tok-one2", [concept("second.md")])).id;
  } finally {
    release();
  }
  assert.equal((await settled(e, "tok-one1", first)).status, "done");
  assert.equal((await settled(e, "tok-one2", other)).status, "done");
  assert.equal((await imported(e, "tok-one1", [concept("second.md")])).created, 1, "once the first is done the next one runs");
}));

test("a process runs at most as many imports at once as it has slots, across every brain it serves", () => withTx(async (db) => {
  brain.tokens.set("tok-slot1", "slot1");
  brain.tokens.set("tok-slot2", "slot2");
  const imports = new ImportSlots(1);
  const here = engram(db, { imports }), there = engram(db, { imports, tenantUrl: "http://another-brain" });
  const release = holdWrites();
  let first = "";
  try {
    first = (await here.importOkf("tok-slot1", [concept("a.md")])).id;
    await assert.rejects(there.importOkf("tok-slot2", [concept("b.md")]), Busy);
  } finally {
    release();
  }
  await settled(here, "tok-slot1", first);
  assert.equal((await imported(there, "tok-slot2", [concept("b.md")])).status, "done", "a slot is free again once its import ends");
}));

test("an import keeps going, still one per account, when its Engram is dropped and a new one is made for the brain", () => withTx(async (db) => {
  brain.tokens.set("tok-evict", "evict");
  const later = engram(db);
  const release = holdWrites();
  let id = "";
  try {
    id = (await engram(db).importOkf("tok-evict", [concept("kept.md")])).id;
    assert.equal((await later.importStatus("tok-evict", id))!.status, "running");
    await assert.rejects(later.importOkf("tok-evict", [concept("other.md")]), ImportRunning);
  } finally {
    release();
  }
  assert.equal((await settled(later, "tok-evict", id)).created, 1);
}));

test("an import whose process stopped is reported interrupted, and sending its bundle again finishes it without writing anything twice", () => withTx(async (db) => {
  brain.tokens.set("tok-resume", "resume");
  const e = engram(db);
  const tenant = `${brain.url}#resume`;
  const files = [concept("a.md"), concept("b.md"), concept("c.md")];
  const job = crypto.randomUUID();
  // What a process that stopped partway leaves: a.md written and recorded, b.md written but not yet recorded, c.md not begun.
  const written = (path: string) => brain.add("resume", { title: path, content: `body of ${path}`, source: "okf-import", metadata: { okf_path: path, okf_import: job } });
  const a = written("a.md");
  written("b.md");
  await db.query("insert into import_job (id, tenant, bundle_hash, status, total, runner, heartbeat_at) values ($1, $2, $3, 'running', 3, $4, now() - interval '5 minutes')",
    [job, tenant, bundleHash(files), crypto.randomUUID()]);
  await db.query("insert into import_concept (tenant, job, path, outcome, memory_id) values ($1, $2, 'a.md', 'created', $3), ($1, $2, 'b.md', null, null)", [tenant, job, a.id]);
  await db.query("insert into lineage (tenant, memory_id, root) values ($1, $2, $2)", [tenant, a.id]);

  assert.equal((await e.importStatus("tok-resume", job))!.status, "interrupted");
  assert.equal((await e.importOkf("tok-resume", [...files].reverse())).id, job, "the same bundle, in any order, picks up its own import");
  const done = await settled(e, "tok-resume", job);
  assert.deepEqual([done.status, done.done, done.created], ["done", 3, 3]);
  assert.deepEqual(memoriesOf("resume").map((m) => m.title).sort(), ["a.md", "b.md", "c.md"], "nothing was written twice");
}));

test("the same bundle sent again after its import is done names that import and writes nothing", () => withTx(async (db) => {
  brain.tokens.set("tok-twice", "twice");
  const e = engram(db);
  const files = [concept("x.md"), concept("y.md")];
  const first = await imported(e, "tok-twice", files);
  const again = await e.importOkf("tok-twice", [...files].reverse());
  assert.deepEqual([again.id, again.status], [first.id, "done"]);
  assert.equal(memoriesOf("twice").length, 2);
}));

test("a later export of another brain writes only what an earlier import of it didn't, unless that is gone", () => withTx(async (db) => {
  brain.tokens.set("tok-later", "later");
  const e = engram(db);
  const roots = [1, 2, 3].map((n) => `019b0000-0000-7000-8000-00000000000${n}`);
  const from = (n: number, title: string) => ({ path: `note/${title}-${roots[n]!.slice(-12)}.md`, content: `---\ntype: note\ntitle: ${title}\nx-openbrain:\n  root: ${roots[n]}\n---\n${title}\n` });
  await imported(e, "tok-later", [from(0, "one"), from(1, "two")]);
  await e.retract("tok-later", memoriesOf("later").find((m) => m.title === "two")!.id, "not wanted", "test");
  const again = await imported(e, "tok-later", [from(0, "one-renamed"), from(1, "two"), from(2, "three")]);
  assert.deepEqual([again.created, again.existing], [2, 1]);
  assert.deepEqual(memoriesOf("later").filter((m) => m.kind !== "retraction").map((m) => m.title).sort(), ["one", "three", "two", "two"]);
}));

test("a bundle goes to the space named, refused before it starts when the caller isn't in it, and the latest imports are listed", () => withTx(async (db) => {
  brain.tokens.set("tok-into", "into");
  brain.spaces.set("garden", { label: "Garden", manager: "into", members: new Set(["into"]), archived: false });
  brain.spaces.set("secret", { label: "Secret", manager: "bob", members: new Set(["bob"]), archived: false });
  const e = engram(db);
  const files = [concept("into.md")];
  const mine = await imported(e, "tok-into", files);
  const garden = await e.importOkf("tok-into", files, "garden");
  assert.notEqual(garden.id, mine.id, "into another space it is another import");
  await settled(e, "tok-into", garden.id);
  assert.deepEqual(brain.memories.filter((m) => m.title === "into.md").map((m) => m.space).sort(), ["garden", "into"]);
  await assert.rejects(e.importOkf("tok-into", files, "secret"), /space: your own/);
  await assert.rejects(e.importOkf("tok-into", files, "No Such"));
  assert.deepEqual((await e.imports("tok-into")).map((j) => j.id).sort(), [garden.id, mine.id].sort());
  assert.deepEqual(await e.imports("tok-alice"), []);
}));

test("an import's status is only for its own account, and its bundle starts a separate import in another account", () => withTx(async (db) => {
  brain.tokens.set("tok-mine", "mine");
  const e = engram(db);
  const files = [concept("mine.md")];
  const mine = await imported(e, "tok-mine", files);
  assert.equal(await e.importStatus("tok-bob", mine.id), null);
  assert.equal(await e.importStatus("tok-mine", "not-a-job"), null);
  assert.equal(await e.importStatus("tok-mine", crypto.randomUUID()), null);
  const theirs = await imported(e, "tok-bob", files);
  assert.notEqual(theirs.id, mine.id);
  assert.equal(theirs.created, 1);
}));

test("purging a brain removes its imports", () => withTx(async (db) => {
  brain.tokens.set("tok-purge", "purge");
  const e = engram(db);
  const job = await imported(e, "tok-purge", [concept("p.md")]);
  await e.purge();
  assert.equal(await e.importStatus("tok-purge", job.id), null);
  assert.equal((await db.query("select count(*)::int as n from import_concept where job = $1", [job.id])).rows[0].n, 0);
}));

test("importing an account's own export again creates nothing new", () => withTx(async (db) => {
  const e = engram(db);
  brain.tokens.set("tok-okf3", "okf3");
  brain.add("okf3", { title: "only one" });
  const result = await imported(e, "tok-okf3", await exported(e, "tok-okf3"));
  assert.equal(result.created, 0);
  assert.equal(result.existing, 1);
}));

test("a memory remembered during a session is linked to the ones the session used", () => withTx(async (db) => {
  const e = engram(db);
  const recalled = brain.add("alice", { title: "pangolin rescue contact" });
  await e.use("tok-alice", "s1", [recalled.id]);
  const created = await e.remember("tok-alice", { title: "pangolin rescue address", content: "Unit 4", kind: "fact", source: "test" }, "s1");
  await e.consolidate("tok-alice", "s1");
  const got = await e.recall("tok-alice", { query: "pangolin rescue contact" });
  assert.deepEqual(got.memories.map((m) => m.id).sort(), [recalled.id, created.id].sort());
}));

test("supersede and retract through engramkit go to OpenBrain, and a retraction drops the links", () => withTx(async (db) => {
  const e = engram(db);
  const a = brain.add("alice", { title: "wombat burrow depth" });
  const b = brain.add("alice", { title: "wombat diet" });
  await e.use("tok-alice", "s1", [a.id, b.id]);
  await e.consolidate("tok-alice", "s1");
  const a2 = await e.supersede("tok-alice", a.id, { title: "wombat burrow depth", content: "up to 3 m", kind: "fact", source: "test" });
  assert.equal((await e.get("tok-alice", a2.id)).content, "up to 3 m");
  assert.equal((await e.neighbors("tok-alice", a2.id)).length, 1, "the new version keeps the link");
  await e.retract("tok-alice", b.id, "wrong", "test");
  assert.equal((await e.neighbors("tok-alice", a2.id)).length, 0);
}));

test("a revoked token keeps working only until its cache entry expires", () => withTx(async (db) => {
  brain.tokens.set("tok-rev1", "rev1");
  let clock = 1_000_000;
  const e = engram(db, { tokenTtlMs: 60_000, now: () => clock });
  await e.note("tok-rev1", "s1", "first");
  const before = whoamis();
  await e.note("tok-rev1", "s1", "second");
  assert.equal(whoamis(), before, "inside the TTL the cached sign-in is reused");

  brain.tokens.delete("tok-rev1");
  clock += 59_000;
  await e.note("tok-rev1", "s1", "still inside the TTL");
  clock += 2_000;
  for (const call of [
    () => e.note("tok-rev1", "s1", "late"), () => e.working("tok-rev1", "s1"), () => e.consolidate("tok-rev1", "s1"),
    () => e.use("tok-rev1", "s1", ["x"]), () => e.exportOkf("tok-rev1"),
  ]) await assert.rejects(call(), (err: unknown) => err instanceof OpenBrainError && err.status === 401);
}));

test("destructive calls check the token with OpenBrain every time, even inside the cache TTL", () => withTx(async (db) => {
  brain.tokens.set("tok-rev2", "rev2");
  const e = engram(db, { tokenTtlMs: 60_000, now: () => 1_000_000 });
  const a = brain.add("rev2", { title: "revoked link a" });
  const b = brain.add("rev2", { title: "revoked link b" });
  await e.use("tok-rev2", "s1", [a.id, b.id]);
  await e.consolidate("tok-rev2", "s1");
  const links = async () => (await db.query("select count(*)::int as n from link where tenant = $1", [`${brain.url}#rev2`])).rows[0].n;
  assert.equal(await links(), 1);

  brain.tokens.delete("tok-rev2");
  await assert.rejects(e.reset("tok-rev2"), (err: unknown) => err instanceof OpenBrainError && err.status === 401);
  await assert.rejects(e.forget("tok-rev2", a.id), (err: unknown) => err instanceof OpenBrainError && err.status === 401);
  assert.equal(await links(), 1, "a refused reset or forget deletes nothing");

  brain.tokens.set("tok-rev2", "rev2");
  await e.reset("tok-rev2");
  assert.equal(await links(), 0);
}));

test("a memory whose history comes back empty is a 404, not a crash", () => withTx(async (db) => {
  const m = brain.add("alice", { title: "history went missing" });
  brain.emptyHistory.add(m.id);
  await assert.rejects(engram(db).use("tok-alice", "s1", [m.id]), (err: unknown) => err instanceof OpenBrainError && err.status === 404);
  await assert.rejects(engram(db).neighbors("tok-alice", m.id), (err: unknown) => err instanceof OpenBrainError && err.status === 404);
}));

test("a session that has used its limit of distinct memories is refused more, but still takes a remembered one", () => withTx(async (db) => {
  const e = engram(db, {}, { maxUsed: 2, maxNotes: 1 });
  const [a, b, c] = ["cap a", "cap b", "cap c"].map((title) => brain.add("alice", { title }));
  await e.use("tok-alice", "s1", [a!.id, b!.id]);
  await e.use("tok-alice", "s1", [a!.id]);
  await assert.rejects(e.use("tok-alice", "s1", [c!.id]), (err: unknown) => err instanceof InvalidInput && /2 distinct memories/.test(err.message));
  const remembered = await e.remember("tok-alice", { title: "cap d", content: "x", kind: "note", source: "test" }, "s1");
  assert.ok(remembered.id, "remember still stores the memory");
  assert.deepEqual((await e.working("tok-alice", "s1")).used, [a!.id, b!.id]);

  await e.note("tok-alice", "s1", "one");
  await assert.rejects(e.note("tok-alice", "s1", "two"), (err: unknown) => err instanceof InvalidInput && /1 notes/.test(err.message));
  assert.deepEqual((await e.working("tok-alice", "s1")).notes, ["one"]);
}));

test("use takes between 1 and 50 ids, each a string of at most 200 characters", () => withTx(async (db) => {
  const e = engram(db);
  const bad = (ids: unknown[], session = "s1") => assert.rejects(e.use("tok-alice", session, ids as string[]), InvalidInput);
  await bad([]);
  await bad(Array.from({ length: 51 }, (_, i) => `id-${i}`));
  await bad(["x".repeat(201)]);
  await bad([42]);
  await bad([""]);
  await bad(["a"], "");
  await bad(["a"], "s".repeat(201));
}));

const okfFile = (path: string, links: string) => ({ path, content: `---\ntype: Note\ntitle: ${path}\n${links}---\n\nbody\n` });

test("an import with a bad link is refused whole: no import starts, and nothing is written to OpenBrain, links or lineage", () => withTx(async (db) => {
  brain.tokens.set("tok-okf-bad", "okfbad");
  const e = engram(db);
  const before = brain.memories.length;
  const bundles: Record<string, { path: unknown; content: unknown }[]> = {
    "an undecodable percent escape": [okfFile("a.md", "x-engramkit-links:\n  - target: b%E0%A4%A.md\n    weight: 0.5\n"), okfFile("b.md", "")],
    "a weight that is not a number": [okfFile("a.md", "x-engramkit-links:\n  - target: b.md\n    weight: .nan\n"), okfFile("b.md", "")],
    "a weight that is text": [okfFile("a.md", "x-engramkit-links:\n  - target: b.md\n    weight: heavy\n"), okfFile("b.md", "")],
    "a link with no target": [okfFile("a.md", "x-engramkit-links:\n  - weight: 0.5\n"), okfFile("b.md", "")],
    "a link that is not an object": [okfFile("a.md", "x-engramkit-links:\n  - nope\n"), okfFile("b.md", "")],
    "a file with no text content": [okfFile("a.md", ""), { path: "b.md", content: 7 }],
    "a file with no path": [okfFile("a.md", ""), { path: undefined, content: "x" }],
    "two files at the same path": [okfFile("a.md", ""), okfFile("a.md", "")],
  };
  for (const [what, files] of Object.entries(bundles))
    await assert.rejects(e.importOkf("tok-okf-bad", files as any), BundleError, what);
  assert.equal(brain.memories.length, before, "no memory was created by any refused import");
  assert.equal((await db.query("select count(*)::int as n from lineage where tenant = $1", [`${brain.url}#okfbad`])).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int as n from import_job where tenant = $1", [`${brain.url}#okfbad`])).rows[0].n, 0);
}));
