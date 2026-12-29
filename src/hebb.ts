// Hebbian learning over memories: memories used together get a stronger link, unused links fade.
// Pure functions; links.ts stores the weights and Engram.recall (engram.ts) uses spread() to rank.

// One co-use moves the weight a fraction eta of the way to 1, so weights stay in [0, 1].
export const reinforced = (weight: number, eta: number) => weight + eta * (1 - weight);

// Exponential decay with a half-life, applied lazily from the time the link last fired.
export const decayed = (weight: number, elapsedMs: number, halfLifeMs: number) =>
  elapsedMs <= 0 ? weight : weight * 0.5 ** (elapsedMs / halfLifeMs);

// Every unordered pair of distinct ids, smaller id first (the order links are stored in).
export function pairs(ids: string[]): [string, string][] {
  const unique = [...new Set(ids)].sort();
  const out: [string, string][] = [];
  for (let i = 0; i < unique.length; i++) for (let j = i + 1; j < unique.length; j++) out.push([unique[i]!, unique[j]!]);
  return out;
}

export type Seed = { id: string; score: number };
export type Link = { a: string; b: string; weight: number };
export type Ranked = { id: string; score: number; via: { from: string; weight: number }[] };

// One hop of spreading activation: each seed passes boost * weight * its own score along its links.
// A memory's score is its own search score plus what its linked seeds pass it.
export function spread(seeds: Seed[], links: Link[], boost: number): Ranked[] {
  const byId = new Map<string, Ranked>(seeds.map((s) => [s.id, { id: s.id, score: s.score, via: [] }]));
  const seedScore = new Map(seeds.map((s) => [s.id, s.score]));
  for (const link of links) {
    for (const [from, to] of [[link.a, link.b], [link.b, link.a]] as const) {
      const source = seedScore.get(from);
      if (source === undefined) continue;
      const target = byId.get(to) ?? { id: to, score: 0, via: [] };
      target.score += boost * link.weight * source;
      target.via.push({ from, weight: link.weight });
      byId.set(to, target);
    }
  }
  const order = new Map(seeds.map((s, i) => [s.id, i]));
  return [...byId.values()].sort((x, y) => y.score - x.score || (order.get(x.id) ?? Infinity) - (order.get(y.id) ?? Infinity));
}
