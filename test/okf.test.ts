import { test } from "node:test";
import assert from "node:assert/strict";
import { parse as parseYaml } from "yaml";
import { toBundle, fromBundle, conceptPath, BundleError } from "../src/okf.ts";

const mem = (over: object) => ({
  id: "0190aaaa-0000-7000-8000-000000000001", root: "0190aaaa-0000-7000-8000-000000000001",
  title: "Victron inverter choice", content: "MultiPlus-II 48/5000.", kind: "decision", tags: ["solar"],
  source: "claude-code", space: "alice", createdAt: "2026-12-01T00:00:00.000Z", ...over,
});

const frontmatter = (file: string) => parseYaml(file.split(/^---$/m)[1]!);

test("each memory becomes a concept under its kind, named by title and the random end of its history's root", () => {
  assert.equal(conceptPath(mem({})), "decision/victron-inverter-choice-000000000001.md");
});

test("a bundle has a root index declaring OKF 0.3 and a concept with a type", () => {
  const files = toBundle({ title: "alice's brain", memories: [mem({})], links: [] });
  const index = files.find((f) => f.path === "index.md")!;
  assert.equal(frontmatter(index.content).okf_version, "0.3");
  const concept = files.find((f) => f.path === "decision/victron-inverter-choice-000000000001.md")!;
  const fm = frontmatter(concept.content);
  assert.equal(fm.type, "Decision");
  assert.equal(fm.title, "Victron inverter choice");
  assert.deepEqual(fm.tags, ["solar"]);
  assert.match(concept.content, /MultiPlus-II 48\/5000\./);
  assert.ok(files.some((f) => f.path === "decision/index.md" && !f.content.startsWith("---")), "subdirectory index has no frontmatter");
});

test("the root index describes the bundle by its kinds, most common first, so a reader can pick it among others", () => {
  const description = (memories: ReturnType<typeof mem>[]) =>
    frontmatter(toBundle({ title: "t", memories, links: [] }).find((f) => f.path === "index.md")!.content).description;
  const fact = (n: number) => mem({ id: `b${n}`, root: `0190bbbb-0000-7000-8000-00000000000${n}`, title: `Fact ${n}`, kind: "fact" });
  assert.equal(description([mem({}), fact(2), fact(3)]), "3 memories: 2 fact, 1 decision");
  assert.equal(description([mem({})]), "1 memory: 1 decision");
  assert.equal(description([]), "0 memories");
});

test("learned links are written as relative Markdown links and as weights in an extension key", () => {
  const a = mem({});
  const b = mem({ id: "0190bbbb-0000-7000-8000-000000000002", root: "0190bbbb-0000-7000-8000-000000000002", title: "Riverton permit", kind: "fact" });
  const files = toBundle({ title: "t", memories: [a, b], links: [{ a: a.root, b: b.root, weight: 0.42 }] });
  const concept = files.find((f) => f.path.startsWith("decision/victron"))!;
  assert.deepEqual(frontmatter(concept.content)["x-engramkit-links"], [{ target: "../fact/riverton-permit-000000000002.md", weight: 0.42 }]);
  assert.match(concept.content, /\[Riverton permit\]\(\.\.\/fact\/riverton-permit-000000000002\.md\)/);
});

test("a bundle reads back into the same memories and links", () => {
  const a = mem({});
  const b = mem({ id: "0190bbbb-0000-7000-8000-000000000002", root: "0190bbbb-0000-7000-8000-000000000002", title: "Riverton permit", kind: "fact", content: "Needs a diagram." });
  const back = fromBundle(toBundle({ title: "t", memories: [a, b], links: [{ a: a.root, b: b.root, weight: 0.42 }] }));
  assert.deepEqual(back.concepts.map((c) => [c.path, c.title, c.kind, c.content, c.root]).sort(), [
    ["decision/victron-inverter-choice-000000000001.md", "Victron inverter choice", "decision", "MultiPlus-II 48/5000.", a.root],
    ["fact/riverton-permit-000000000002.md", "Riverton permit", "fact", "Needs a diagram.", b.root],
  ]);
  assert.deepEqual(back.links, [{ from: "decision/victron-inverter-choice-000000000001.md", to: "fact/riverton-permit-000000000002.md", weight: 0.42 }]);
});

test("a bundle from another producer imports with plain links as weak links", () => {
  const back = fromBundle([
    { path: "index.md", content: "---\nokf_version: \"0.3\"\n---\n\n# Metrics\n" },
    { path: "metrics/mrr.md", content: "---\ntype: Metric\ntitle: Monthly Recurring Revenue\n---\n\nSee [subscriptions](../tables/subscriptions.md).\n" },
    { path: "tables/subscriptions.md", content: "---\ntype: Table\n---\n\nOne row per subscription.\n" },
    { path: "notes/plain.md", content: "no frontmatter, so not a concept" },
    { path: "logo.png", content: "" },
  ], { plainLinkWeight: 0.1 });
  assert.deepEqual(back.concepts.map((c) => [c.path, c.title, c.kind, c.root]), [
    ["metrics/mrr.md", "Monthly Recurring Revenue", "metric", null],
    ["tables/subscriptions.md", "subscriptions", "table", null],
  ]);
  assert.deepEqual(back.links, [{ from: "metrics/mrr.md", to: "tables/subscriptions.md", weight: 0.1 }]);
});

const note = (path: string, extra = "") => ({ path, content: `---\ntype: Note\n${extra}---\n\nbody\n` });

test("a weighted link with an undecodable target, a non-finite weight or the wrong shape is a bundle error", () => {
  const bad = [
    "x-engramkit-links:\n  - target: b%E0%A4%A.md\n    weight: 0.5\n",
    "x-engramkit-links:\n  - target: b.md\n    weight: .nan\n",
    "x-engramkit-links:\n  - target: b.md\n    weight: .inf\n",
    "x-engramkit-links:\n  - target: b.md\n    weight: heavy\n",
    "x-engramkit-links:\n  - target: 7\n    weight: 0.5\n",
    "x-engramkit-links:\n  - nope\n",
    "x-engramkit-links:\n  - null\n",
  ];
  for (const links of bad) assert.throws(() => fromBundle([note("a.md", links), note("b.md")]), BundleError, links);
});

test("files that are not { path, content } strings are a bundle error", () => {
  assert.throws(() => fromBundle([{ path: "a.md", content: 7 } as any]), BundleError);
  assert.throws(() => fromBundle([{ content: "x" } as any]), BundleError);
  assert.throws(() => fromBundle([null as any]), BundleError);
});

test("a plain Markdown link that is not valid percent-encoding is read as written, not an error", () => {
  const back = fromBundle([note("a.md", ""), { path: "b.md", content: "---\ntype: Note\n---\n\nSee [growth](100%.md) and [a](a.md).\n" }]);
  assert.deepEqual(back.links, [{ from: "a.md", to: "b.md", weight: 0.1 }]);
});

test("reading links takes time in step with the body's length, however its brackets are arranged", () => {
  for (const body of ["[".repeat(100_000), "[a](".repeat(25_000), "](".repeat(50_000), "[a]".repeat(33_000)]) {
    const start = performance.now();
    fromBundle([{ path: "a.md", content: `---\ntype: Note\n---\n\n${body}\n` }]);
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${body.slice(0, 8)}... took ${Math.round(ms)} ms`);
  }
});

test("links are still found next to stray brackets", () => {
  const back = fromBundle([note("a.md"), note("c.md"), { path: "b.md", content: "---\ntype: Note\n---\n\n[x [see](a.md) and [[c](c.md)] [y](\n" }]);
  assert.deepEqual(back.links, [{ from: "a.md", to: "b.md", weight: 0.1 }, { from: "b.md", to: "c.md", weight: 0.1 }]);
});

test("two memories of the same kind and title made in the same second get different paths, and the bundle reads back", () => {
  // A UUIDv7 starts with its millisecond timestamp, so ids made close together share their first characters.
  const a = mem({ id: "019b5a3c-1f00-7a11-8c3e-5d2f9a7b1c01", root: "019b5a3c-1f00-7a11-8c3e-5d2f9a7b1c01", content: "First." });
  const b = mem({ id: "019b5a3c-1f02-7e94-b0a7-23c6e8d4f9a2", root: "019b5a3c-1f02-7e94-b0a7-23c6e8d4f9a2", content: "Second." });
  assert.notEqual(conceptPath(a), conceptPath(b));
  const back = fromBundle(toBundle({ title: "t", memories: [a, b], links: [{ a: a.root, b: b.root, weight: 0.5 }] }));
  assert.deepEqual(back.concepts.map((c) => [c.content, c.root]).sort(), [["First.", a.root], ["Second.", b.root]]);
  assert.equal(back.links.length, 1);
});

test("a bundle exported under the earlier naming, by the first eight characters of the root, still imports with its links", () => {
  const old = (path: string, title: string, root: string, target: string) => ({
    path, content: `---\ntype: Decision\ntitle: ${title}\nx-openbrain:\n  root: ${root}\nx-engramkit-links:\n  - target: ${target}\n    weight: 0.3\n---\n\n${title}.\n`,
  });
  const back = fromBundle([
    { path: "index.md", content: "---\nokf_version: \"0.3\"\ntitle: t\n---\n\n# t\n" },
    old("decision/victron-inverter-choice-0190aaaa.md", "Victron inverter choice", "0190aaaa-0000-7000-8000-000000000001", "riverton-permit-0190bbbb.md"),
    old("decision/riverton-permit-0190bbbb.md", "Riverton permit", "0190bbbb-0000-7000-8000-000000000002", "victron-inverter-choice-0190aaaa.md"),
  ]);
  assert.deepEqual(back.concepts.map((c) => c.root).sort(), ["0190aaaa-0000-7000-8000-000000000001", "0190bbbb-0000-7000-8000-000000000002"]);
  assert.deepEqual(back.links, [{ from: "decision/riverton-permit-0190bbbb.md", to: "decision/victron-inverter-choice-0190aaaa.md", weight: 0.3 }]);
});
