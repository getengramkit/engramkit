import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Engram } from "../../src/engram.ts";
import { WorkingMemory } from "../../src/working.ts";
import { dbUrl, testValkey } from "../helpers.ts";

// Against a real OpenBrain (scripts/integration.sh starts a throwaway one).
const url = process.env.OPENBRAIN_IT_URL!;
const token = process.env.OPENBRAIN_IT_TOKEN!;
const token2 = process.env.OPENBRAIN_IT_TOKEN2!;
// The first person's tool, limited to household=tasks: it reads the household and files tasks there, and nothing else.
const toolToken = process.env.OPENBRAIN_IT_TOOL_TOKEN!;
// An app account's key, which acts for the end users it creates.
const appToken = process.env.OPENBRAIN_IT_APP_TOKEN!;
const pool = new pg.Pool({ connectionString: dbUrl });
const valkey = testValkey();
const engram = new Engram({
  db: pool, openbrainUrl: url,
  working: new WorkingMemory(valkey, { prefix: `ekit:${crypto.randomUUID()}:`, ttlSeconds: 60 }),
  links: { eta: 0.5, halfLifeMs: 30 * 86_400_000, floor: 0.01, maxDegree: 50 }, boost: 0.5,
});

const call = async (method: string, path: string, body?: unknown, t = token) => {
  const res = await fetch(url + path, { method, headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
  return res.json() as Promise<any>;
};
const remember = (title: string, content: string) => call("POST", "/api/memories", { title, content, kind: "fact", source: "engramkit-it" });

// The throwaway OpenBrain is new each run, so its tenants' rows in engramkit's database are cleared before and after.
const clear = async () => {
  for (const table of ["link", "lineage", "import_job"]) await pool.query(`delete from ${table} where left(tenant, length($1)) = $1`, [`${url}#`]);
  await pool.query("delete from usage where brain = $1", [url]);
};
before(clear);
after(async () => { await clear(); await pool.end(); await valkey.quit(); });

// Starts an import and waits for it to stop running, as a client polling its status would.
async function imported(t: string, files: { path: string; content: string }[]) {
  const { id } = await engram.importOkf(t, files);
  for (let tries = 0; tries < 600; tries++) {
    const job = (await engram.importStatus(t, id))!;
    if (job.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`import ${id} was still running`);
}

test("learned links work on a real OpenBrain, and survive a supersede", async () => {
  const a = await remember("Harbor seal pup rescue", "Call the stranding hotline, do not touch.");
  const b = await remember("Stranding hotline number", "NOAA regional line.");
  const first = await engram.recall(token, { query: "harbor seal" });
  assert.equal(first.memories.some((m) => m.id === b.id), false);

  await engram.use(token, "it-1", [a.id, b.id]);
  assert.deepEqual(await engram.consolidate(token, "it-1"), { used: 2, pairs: 1 });
  const b2 = await call("POST", `/api/memories/${b.id}/supersede`, { title: "Stranding hotline number", content: "NOAA regional line, 24/7.", kind: "fact", source: "engramkit-it" });

  const second = await engram.recall(token, { query: "harbor seal" });
  const linked = second.memories.find((m) => m.id === b2.id);
  assert.ok(linked, "the superseded memory's current version comes back through the link");
  assert.equal(linked.via[0]!.from, a.id);
});

test("an OKF export from one account imports into another with its links", async () => {
  const files = await Array.fromAsync(await engram.exportOkf(token));
  assert.ok(files.find((f) => f.path === "index.md")!.content.includes('okf_version: "0.3"'));
  const again = await imported(token, files);
  assert.equal(again.status, "done");
  assert.equal(again.created, 0);

  const moved = await imported(token2, files);
  assert.equal(moved.status, "done");
  assert.ok(moved.created >= 2);
  assert.ok(moved.linked >= 1);
  const got = await engram.recall(token2, { query: "harbor seal" });
  assert.deepEqual(got.memories.slice(0, 2).map((m) => m.title), ["Harbor seal pup rescue", "Stranding hotline number"]);
});

test("a memory from another account can't be used", async () => {
  const theirs = await call("POST", "/api/memories", { title: "second's own", content: "x", kind: "fact", source: "engramkit-it" }, token2);
  await assert.rejects(engram.use(token, "it-2", [theirs.id]), (e: { status?: number }) => e.status === 404);
});

test("remember, supersede and retract through engramkit work on a real OpenBrain", async () => {
  const fact = { kind: "fact", source: "engramkit-it" };
  const a = await engram.remember(token, { ...fact, title: "Narwhal tusk", content: "A tooth." }, "it-3");
  const b = await engram.remember(token, { ...fact, title: "Narwhal range", content: "Arctic." }, "it-3");
  await engram.consolidate(token, "it-3");
  const b2 = await engram.supersede(token, b.id, { ...fact, title: "Narwhal range", content: "Arctic waters around Greenland." });
  assert.equal((await engram.neighbors(token, b2.id)).length, 1);
  await engram.retract(token, a.id, "test cleanup", "engramkit-it");
  assert.equal((await engram.neighbors(token, b2.id)).length, 0);
  assert.equal((await engram.get(token, b2.id)).content, "Arctic waters around Greenland.");
});

test("documents are added, recalled, read, exported and deleted on a real OpenBrain, and not by an app's end user", async (t) => {
  if ((await fetch(`${url}/api/documents/settings`, { headers: { authorization: `Bearer ${token}` } })).status === 404) return t.skip("this OpenBrain has no documents");
  const recalled = async (caller: Parameters<typeof engram.recall>[0] = token) => (await engram.recall(caller, { query: "beluga feeding schedule" })).documents;
  assert.equal(await recalled(), undefined, "off to start with");
  await assert.rejects(engram.addDocuments(token, { files: [{ path: "a.md", content: "x" }] }), (e: { status?: number }) => e.status === 403);
  await assert.rejects(engram.turnDocuments(token2, true), (e: { status?: number }) => e.status === 403);
  assert.equal((await engram.turnDocuments(token, true)).on, true);

  const content = "# Belugas\n\n## Feeding schedule\n\nThe beluga feeding schedule is herring at nine and capelin at four.\n\n## Tank\n\nKeep it cold.";
  assert.deepEqual(await engram.addDocuments(token, { files: [{ path: "care/belugas.md", content }] }), { files: [{ path: "care/belugas.md", result: "added", sections: 2 }] });
  const [found, ...rest] = (await recalled())!;
  assert.deepEqual([found!.path, found!.heading, rest.length], ["care/belugas.md", "Feeding schedule", 0]);
  assert.match(found!.passage, /herring at nine/);
  assert.match((await engram.section(token, found!.id.slice("doc:".length))).body, /capelin at four/);
  assert.deepEqual((await engram.searchDocuments(token, "beluga feeding schedule")).sections.map((s) => `doc:${s.id}`), [found!.id]);
  assert.equal(((await engram.exportDocuments(token)) as { documents: { content: string }[] }).documents[0]!.content, content);
  assert.equal(await recalled(token2), undefined, "another account's documents stay its own");

  await engram.createEndUser(appToken, "it-reader");
  assert.equal(await recalled({ token: appToken, endUser: "it-reader" }), undefined);
  const { documents } = await engram.documents(token, {});
  await engram.deleteDocument(token, documents[0]!.id);
  assert.equal(await recalled(), undefined);
  await engram.turnDocuments(token, false);
});

test("a tool limited to some spaces recalls only their documents on a real OpenBrain, and changes none it may only read", async () => {
  const paths = async (t: string) => ((await engram.recall(t, { query: "walrus tusk care" })).documents ?? []).map((d) => d.path).sort();
  const refused = (e: { status?: number }) => e.status === 400 || e.status === 403;
  await engram.turnDocuments(token, true);
  await engram.addDocuments(token, { files: [{ path: "own.md", content: "Walrus tusk care, privately." }] });
  await engram.addDocuments(token, { space: "household", files: [{ path: "shared.md", content: "Walrus tusk care, together." }] });
  assert.deepEqual(await paths(token), ["own.md", "shared.md"]);
  assert.deepEqual(await paths(toolToken), ["shared.md"]);

  const { documents: [shared] } = await engram.documents(toolToken, {});
  assert.equal(shared!.path, "shared.md");
  await assert.rejects(engram.addDocuments(toolToken, { space: "household", files: [{ path: "shared.md", content: "Changed." }] }), refused);
  await assert.rejects(engram.addDocuments(toolToken, { files: [{ path: "new.md", content: "Its person's own space." }] }), refused);
  await assert.rejects(engram.deleteDocument(toolToken, shared!.id), refused);
  await assert.rejects(engram.turnDocuments(toolToken, false), refused);
  await engram.deleteDocuments(token, undefined);
  await engram.turnDocuments(token, false);
});

test("an app's end users each keep their own memories, links and usage on a real OpenBrain", async () => {
  const since = new Date(Date.now() - 3_600_000);
  assert.equal((await engram.createEndUser(appToken, "it-alice")).created, true);
  assert.equal((await engram.createEndUser(appToken, "it-alice")).created, false);
  await engram.createEndUser(appToken, "it-bob");
  const alice = { token: appToken, endUser: "it-alice" }, bob = { token: appToken, endUser: "it-bob" };
  const fact = { kind: "fact", source: "engramkit-it" };
  const a = await engram.remember(alice, { ...fact, title: "Alice's walrus note", content: "Walruses haul out on ice." }, "it-eu");
  const b = await engram.remember(alice, { ...fact, title: "Alice's ice note", content: "Sea ice is thinning." }, "it-eu");
  await engram.consolidate(alice, "it-eu");
  assert.equal((await engram.neighbors(alice, a.id)).length, 1);

  assert.deepEqual((await engram.recall(bob, { query: "walrus" })).memories, []);
  await assert.rejects(engram.get(bob, a.id), (e: { status?: number }) => e.status === 404);
  await assert.rejects(engram.use(bob, "it-bob", [b.id]), (e: { status?: number }) => e.status === 404);
  assert.deepEqual((await engram.recall(token, { query: "walrus" })).memories, [], "the brain's owner doesn't see them either");
  await assert.rejects(engram.recall(appToken, { query: "walrus" }), /X-End-User/);

  await engram.setEndUserDisabled(appToken, "it-bob", true);
  await assert.rejects(engram.recall(bob, { query: "walrus" }), (e: { status?: number }) => e.status === 403);
  const { usage } = await engram.usage({ since });
  const row = usage.find((u) => u.account === "itapp" && u.endUser === "it-alice");
  assert.equal(row?.adds, 2);
});

test("an app exports and then erases one end user on a real OpenBrain, and only that one", async () => {
  await engram.createEndUser(appToken, "it-carol");
  await engram.createEndUser(appToken, "it-dan");
  const carol = { token: appToken, endUser: "it-carol" }, dan = { token: appToken, endUser: "it-dan" };
  const fact = { kind: "fact", source: "engramkit-it" };
  const a = await engram.remember(carol, { ...fact, title: "Carol's otter note", content: "Otters hold hands." }, "it-c");
  const b = await engram.supersede(carol, a.id, { ...fact, title: "Carol's otter note", content: "Sea otters hold hands while sleeping." });
  await engram.remember(carol, { ...fact, title: "Carol's kelp note", content: "Kelp forests." }, "it-c");
  await engram.consolidate(carol, "it-c");
  await engram.note(carol, "it-open", "carol's scratch");
  await engram.recall(carol, { query: "otter" });
  const kept = await engram.remember(dan, { ...fact, title: "Dan's otter note", content: "Dan likes otters too." });

  const data = await engram.exportEndUser(appToken, "it-carol");
  assert.deepEqual(data.memories.map((m) => m.id).slice(0, 2), [a.id, b.id], "every version, oldest first");
  assert.equal(data.memories.length, 3);
  assert.ok(data.events.some((e) => e.name === "search_memories"));
  assert.equal(data.links.length, 1);
  assert.deepEqual(data.workingMemory.map((s) => s.notes), [["carol's scratch"]]);
  assert.ok(!JSON.stringify(data).includes(kept.id));

  await assert.rejects(engram.eraseEndUser(token, "it-carol"), (e: { status?: number }) => e.status === 403, "not the owner's token");
  const erased = await engram.eraseEndUser(appToken, "it-carol");
  assert.equal(erased.erased, true);
  await assert.rejects(engram.exportEndUser(appToken, "it-carol"), (e: { status?: number }) => e.status === 404);
  await assert.rejects(engram.recall(carol, { query: "otter" }), (e: { status?: number }) => e.status === 403);
  assert.equal((await engram.get(dan, kept.id)).id, kept.id);
  const { usage } = await engram.usage({ since: new Date(Date.now() - 3_600_000) });
  assert.ok(!usage.some((u) => u.endUser === "it-carol"));
  assert.ok(usage.some((u) => u.account === "itapp" && u.erased && u.adds >= 3));
  await engram.createEndUser(appToken, "it-carol");
  assert.deepEqual((await engram.exportEndUser(appToken, "it-carol")).memories, [], "made again, it starts empty");
});

test("shared spaces on a real OpenBrain: members remember, recall and supersede in one, and only the first author or manager retracts", async () => {
  const made = await engram.createSpace(token, { name: "it-garden", label: "Garden", members: ["second"] });
  assert.deepEqual([made.role, made.members], ["manager", ["owner", "second"]]);
  assert.deepEqual((await engram.spaces(token2)).spaces.map((s) => s.name), ["second", "household", "it-garden"]);

  const theirs = await engram.remember(token2, { title: "Compost turned", content: "Turned the compost bin on Sunday.", kind: "event", source: "engramkit-it", space: "it-garden" });
  const mine = await engram.remember(token, { title: "Compost recipe", content: "Two parts brown to one part green.", kind: "fact", source: "engramkit-it", space: "it-garden" });
  await engram.remember(token2, { title: "Compost bin price", content: "Forty dollars at the hardware store.", kind: "fact", source: "engramkit-it" });
  const inSpace = await engram.recall(token2, { query: "compost", space: "it-garden" });
  assert.deepEqual(inSpace.memories.map((m) => m.title).sort(), ["Compost recipe", "Compost turned"]);

  const edited = await engram.supersede(token2, mine.id, { title: "Compost recipe", content: "Equal parts.", kind: "fact", source: "engramkit-it" });
  assert.equal(edited.space, "it-garden", "a member supersedes someone else's memory, and it stays in the space");
  await assert.rejects(engram.retract(token2, edited.id, "wrong", "engramkit-it"),
    (e: any) => e.status === 403 && /author of its first version/.test(e.message), "superseding it doesn't let them retract it");
  await engram.retract(token, edited.id, "wrong", "engramkit-it");
  const changed = await engram.supersede(token, theirs.id, { title: "Compost turned", content: "Turned it on Sunday and Wednesday.", kind: "event", source: "engramkit-it" });
  assert.equal(changed.space, "it-garden");

  assert.equal((await engram.setSpaceManager(token, "it-garden", "second")).manager, "second");
  assert.equal((await engram.setSpaceManager(token2, "it-garden", "owner")).manager, "owner", "the new manager hands it back");
  assert.equal(await engram.removeSpaceMember(token2, "it-garden", "second"), null, "a member who leaves no longer sees it");
  assert.equal((await engram.recall(token2, { query: "compost", space: "it-garden" })).memories.length, 0);
  await assert.rejects(engram.deleteSpace(token, "it-garden"), (e: any) => e.status === 409);
  assert.equal((await engram.archiveSpace(token, "it-garden", true)).archived, true);
});
