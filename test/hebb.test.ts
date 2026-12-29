import { test } from "node:test";
import assert from "node:assert/strict";
import { decayed, reinforced, pairs, spread } from "../src/hebb.ts";

const DAY = 86_400_000;

test("reinforcing moves a weight toward 1 and never past it", () => {
  assert.equal(reinforced(0, 0.2), 0.2);
  assert.ok(Math.abs(reinforced(0.5, 0.2) - 0.6) < 1e-12);
  let w = 0;
  for (let i = 0; i < 1000; i++) w = reinforced(w, 0.5);
  assert.ok(w <= 1);
});

test("an unused link loses half its weight every half-life", () => {
  assert.ok(Math.abs(decayed(0.8, 30 * DAY, 30 * DAY) - 0.4) < 1e-12);
  assert.equal(decayed(0.8, 0, 30 * DAY), 0.8);
  assert.equal(decayed(0.8, -DAY, 30 * DAY), 0.8, "clock skew never strengthens a link");
});

test("pairs lists each unordered pair once, smaller id first, ignoring repeats", () => {
  assert.deepEqual(pairs(["b", "a", "c", "a"]), [["a", "b"], ["a", "c"], ["b", "c"]]);
  assert.deepEqual(pairs(["a"]), []);
});

test("spread keeps seed order when there are no links", () => {
  const seeds = [{ id: "a", score: 1 }, { id: "b", score: 0.5 }];
  assert.deepEqual(spread(seeds, [], 0.5).map((r) => r.id), ["a", "b"]);
});

test("spread lifts a weak seed strongly linked to the top seed above an unlinked one", () => {
  const seeds = [{ id: "a", score: 1 }, { id: "b", score: 0.5 }, { id: "c", score: 0.45 }];
  const ranked = spread(seeds, [{ a: "a", b: "c", weight: 0.9 }], 0.5);
  assert.deepEqual(ranked.map((r) => r.id), ["a", "c", "b"]);
});

test("spread brings in a linked memory that search did not return, and says why", () => {
  const ranked = spread([{ id: "a", score: 1 }], [{ a: "a", b: "z", weight: 0.6 }], 0.5);
  const z = ranked.find((r) => r.id === "z")!;
  assert.equal(z.score, 0.3);
  assert.deepEqual(z.via, [{ from: "a", weight: 0.6 }]);
});
