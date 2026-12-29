import { test } from "node:test";
import assert from "node:assert/strict";
import { Links } from "../src/links.ts";
import { withTx, DAY } from "./helpers.ts";

const t0 = new Date("2026-12-01T00:00:00Z");
const at = (days: number) => new Date(t0.getTime() + days * DAY);
const opts = { eta: 0.2, halfLifeMs: 30 * DAY, floor: 0.01, maxDegree: 50 };

test("using memories together creates one link per pair", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["b", "a", "c"], t0);
  const found = await links.neighbors("t1", ["a"], t0);
  assert.deepEqual(found.map((l) => [l.a, l.b, l.weight]), [["a", "b", 0.2], ["a", "c", 0.2]]);
}));

test("using a pair again strengthens it from its decayed weight", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["a", "b"], t0);
  await links.reinforce("t1", ["a", "b"], at(30)); // 0.2 decays to 0.1, then 0.1 + 0.2 * 0.9
  const [link] = await links.neighbors("t1", ["a"], at(30));
  assert.ok(Math.abs(link!.weight - 0.28) < 1e-9);
  assert.equal(link!.fired, 2);
}));

test("neighbors decays weights to the given time and hides links below the floor", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["a", "b"], t0);
  assert.ok(Math.abs((await links.neighbors("t1", ["b"], at(30)))[0]!.weight - 0.1) < 1e-9);
  assert.deepEqual(await links.neighbors("t1", ["a"], at(300)), [], "0.2 after ten half-lives is under 0.01");
}));

test("tenants never see each other's links", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["a", "b"], t0);
  assert.deepEqual(await links.neighbors("t2", ["a"], t0), []);
}));

test("a memory keeps only its strongest links when it passes the degree cap", () => withTx(async (db) => {
  const links = new Links(db, { ...opts, maxDegree: 2 });
  await links.reinforce("t1", ["a", "b"], t0);
  await links.reinforce("t1", ["a", "b"], t0);
  await links.reinforce("t1", ["a", "c"], t0);
  await links.reinforce("t1", ["a", "c"], t0);
  await links.reinforce("t1", ["a", "d"], t0);
  const kept = (await links.neighbors("t1", ["a"], t0)).map((l) => l.b);
  assert.deepEqual(kept, ["b", "c"]);
}));

test("forget removes every link a memory has, and reset removes a tenant's links", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["a", "b", "c"], t0);
  await links.forget("t1", "a");
  assert.deepEqual((await links.neighbors("t1", ["a", "b"], t0)).map((l) => [l.a, l.b]), [["b", "c"]]);
  await links.reset("t1");
  assert.deepEqual(await links.neighbors("t1", ["b"], t0), []);
}));

test("among holds only links with both ends in the ids, decayed, strongest first, up to a limit", () => withTx(async (db) => {
  const links = new Links(db, opts);
  await links.reinforce("t1", ["a", "b"], t0);
  await links.reinforce("t1", ["a", "b"], t0);
  await links.reinforce("t1", ["b", "c"], t0);
  await links.reinforce("t1", ["a", "x"], t0);
  await links.reinforce("t2", ["a", "c"], t0);
  assert.deepEqual((await links.among("t1", ["a", "b", "c"], 10, t0)).map((l) => [l.a, l.b]), [["a", "b"], ["b", "c"]], "a–x has an end left out");
  assert.deepEqual((await links.among("t1", ["a", "b", "c"], 1, t0)).map((l) => [l.a, l.b]), [["a", "b"]]);
  assert.ok(Math.abs((await links.among("t1", ["b", "c"], 10, at(30)))[0]!.weight - 0.1) < 1e-9);
  assert.deepEqual(await links.among("t1", ["a", "b", "c"], 10, at(300)), [], "under the floor");
  assert.deepEqual(await links.among("t1", ["a"], 10, t0), []);
}));
