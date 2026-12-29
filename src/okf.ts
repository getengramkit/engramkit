import { posix } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { trustFieldsOf, type TrustFields } from "./openbrain.ts";

// Open Knowledge Format (OKF) v0.3 bundles: a tree of Markdown files with YAML frontmatter.
// Each memory is one concept; the concept's id is its path. Learned links go two ways:
// as plain relative Markdown links (what every OKF reader understands) and, with their weights,
// under the extension key x-engramkit-links (OKF has no weighted relations of its own).

export const OKF_VERSION = "0.3";

export type BundleFile = { path: string; content: string };
export type ExportMemory = TrustFields & {
  id: string; root: string; title: string; content: string; kind: string; tags: string[];
  source: string; space: string; createdAt: string;
};
// What a concept's path is made from, and what other concepts and the index files need of it.
export type ConceptHead = Pick<ExportMemory, "root" | "title" | "kind">;
export type RootLink = { a: string; b: string; weight: number };
export type Related = { other: ConceptHead; weight: number };
export type Concept = { path: string; title: string; kind: string; content: string; tags: string[]; root: string | null; trust: TrustFields };
export type PathLink = { from: string; to: string; weight: number };

const slug = (s: string, max = 60) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
const typeOf = (kind: string) => kind.split(/[-_]/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
const kindOf = (type: string) => slug(type, 32).replace(/^[^a-z]+/, "") || "note";

// A root is a UUIDv7: it starts with a millisecond timestamp and ends in 12 random hex characters, so the end tells
// apart memories of the same kind and title made close together. Import reads any path, so bundles named by the first
// eight characters, as earlier exports were, still import.
export const conceptPath = (m: Pick<ExportMemory, "kind" | "title" | "root">) =>
  `${m.kind}/${slug(m.title) || "memory"}-${conceptEnd(m.root)}`;

// The end of a concept's path that tells its memory apart, whatever its title and kind become.
export const conceptEnd = (root: string) => `${root.slice(-12)}.md`;

const RELATED = "## Related";

export function toBundle({ title, memories, links }: { title: string; memories: ExportMemory[]; links: RootLink[] }): BundleFile[] {
  const related = relatedByRoot(new Map(memories.map((m) => [m.root, m])), links);
  return [...memories.map((m) => conceptFile(m, related.get(m.root) ?? [])), ...indexFiles(title, memories)]
    .sort((x, y) => x.path.localeCompare(y.path));
}

// Each concept's links to other concepts in the bundle, strongest first. Links to a root outside the bundle are left out.
export function relatedByRoot(heads: Map<string, ConceptHead>, links: RootLink[]): Map<string, Related[]> {
  const related = new Map<string, Related[]>();
  const add = (from: string, to: string, weight: number) => {
    const other = heads.get(to);
    if (!heads.has(from) || !other) return;
    const list = related.get(from) ?? [];
    list.push({ other, weight: round(weight) });
    related.set(from, list);
  };
  for (const l of links) {
    add(l.a, l.b, l.weight);
    add(l.b, l.a, l.weight);
  }
  for (const list of related.values()) list.sort((x, y) => y.weight - x.weight);
  return related;
}

export function conceptFile(m: ExportMemory, related: Related[]): BundleFile {
  const path = conceptPath(m);
  const rel = (other: ConceptHead) => posix.relative(posix.dirname(path), conceptPath(other));
  const fm: Record<string, unknown> = { type: typeOf(m.kind), title: m.title };
  if (m.tags.length) fm.tags = m.tags;
  fm["x-openbrain"] = { id: m.id, root: m.root, source: m.source, space: m.space, created_at: m.createdAt, ...trustFieldsOf(m) };
  if (related.length) fm["x-engramkit-links"] = related.map((r) => ({ target: rel(r.other), weight: r.weight }));
  let body = m.content.trim() + "\n";
  if (related.length) body += `\n${RELATED}\n\n` + related.map((r) => `- [${r.other.title}](${rel(r.other)}) (weight ${r.weight})`).join("\n") + "\n";
  return { path, content: `---\n${stringify(fm)}---\n\n${body}` };
}

// One index per kind, listing its concepts, and the bundle's root index.md. Its description says how many memories of
// which kinds the bundle holds, for readers that choose between bundles by their descriptions.
export function indexFiles(title: string, heads: Iterable<ConceptHead>): BundleFile[] {
  const byKind = new Map<string, string[]>();
  for (const h of heads) {
    const lines = byKind.get(h.kind) ?? [];
    lines.push(`* [${h.title}](${posix.basename(conceptPath(h))})`);
    byKind.set(h.kind, lines);
  }
  const files: BundleFile[] = [];
  for (const [kind, lines] of [...byKind].sort()) files.push({ path: `${kind}/index.md`, content: `# ${typeOf(kind)}\n\n${lines.sort().join("\n")}\n` });
  const counts = [...byKind].map(([kind, lines]) => ({ kind, n: lines.length })).sort((x, y) => y.n - x.n || x.kind.localeCompare(y.kind));
  const total = counts.reduce((sum, c) => sum + c.n, 0);
  const description = `${total} ${total === 1 ? "memory" : "memories"}` + (total ? `: ${counts.map((c) => `${c.n} ${c.kind}`).join(", ")}` : "");
  const sections = [...byKind.keys()].sort().map((k) => `* [${typeOf(k)}](${k}/index.md)`);
  files.push({ path: "index.md", content: `---\n${stringify({ okf_version: OKF_VERSION, title, description })}---\n\n# ${title}\n\n${sections.join("\n")}\n` });
  return files;
}

// A bundle that can't be read. The whole import is refused, so nothing is written.
export class BundleError extends Error {}

// The x-engramkit-links of one concept, checked: each needs a target that is valid percent-encoding and a finite weight.
function weightedLinks(path: string, value: unknown[]): { target: string; weight: number }[] {
  return value.map((l) => {
    const { target, weight } = (l && typeof l === "object" ? l : {}) as { target?: unknown; weight?: unknown };
    if (typeof target !== "string" || !target) throw new BundleError(`${path}: an x-engramkit-links entry needs a target`);
    try {
      decodeURI(target);
    } catch {
      throw new BundleError(`${path}: link target ${JSON.stringify(target)} is not valid percent-encoding`);
    }
    if (typeof weight !== "number" || !Number.isFinite(weight)) throw new BundleError(`${path}: link to ${target} needs a numeric weight`);
    return { target, weight };
  });
}

// A plain Markdown link's target as written, unless it is valid percent-encoding: ordinary prose links aren't ours to reject.
const decoded = (target: string) => {
  try {
    return decodeURI(target);
  } catch {
    return target;
  }
};

// A Markdown link [text](target). Text can't hold a bracket and a target can't hold a parenthesis, so each try
// stops at the next one and reading a body takes time in step with its length, whatever brackets it holds.
const PLAIN_LINK = /\[[^[\]]*\]\(([^()\s]+)\)/g;

export function fromBundle(files: BundleFile[], { plainLinkWeight = 0.1 } = {}) {
  const concepts: Concept[] = [];
  const raw: { path: string; body: string; weighted: { target: string; weight: number }[] | null }[] = [];
  const paths = new Set<string>();
  for (const f of files) {
    if (!f || typeof f.path !== "string" || typeof f.content !== "string") throw new BundleError("every file needs a text path and a text content");
    if (paths.has(f.path)) throw new BundleError(`two files have the path ${JSON.stringify(f.path)}`);
    paths.add(f.path);
    const name = posix.basename(f.path);
    if (!f.path.endsWith(".md") || name === "index.md" || name === "log.md") continue;
    const parsed = splitFrontmatter(f.content);
    if (!parsed || typeof parsed.fm.type !== "string" || !parsed.fm.type.trim()) continue;
    const { fm } = parsed;
    const weighted = Array.isArray(fm["x-engramkit-links"]) ? weightedLinks(f.path, fm["x-engramkit-links"]) : null;
    let body = parsed.body;
    if (weighted) body = body.split(`\n${RELATED}\n`)[0]!;
    const ob = fm["x-openbrain"] as ({ root?: string } & Record<string, unknown>) | null | undefined;
    concepts.push({
      path: f.path,
      title: typeof fm.title === "string" && fm.title.trim() ? fm.title.trim() : name.replace(/\.md$/, ""),
      kind: kindOf(fm.type as string),
      content: body.trim(),
      tags: Array.isArray(fm.tags) ? fm.tags.map(String) : [],
      root: typeof ob?.root === "string" ? ob.root : null,
      trust: ob && typeof ob === "object" ? trustFieldsOf(ob) : {},
    });
    raw.push({ path: f.path, body: parsed.body, weighted });
  }

  const known = new Set(concepts.map((c) => c.path));
  const pairs = new Map<string, PathLink>();
  const add = (x: string, y: string, weight: number) => {
    if (x === y || !known.has(y)) return;
    const [from, to] = x < y ? [x, y] : [y, x];
    const key = `${from}\n${to}`;
    const prev = pairs.get(key);
    if (!prev || prev.weight < weight) pairs.set(key, { from, to, weight });
  };
  for (const c of raw) {
    const resolve = (target: string) => posix.normalize(posix.join(posix.dirname(c.path), decoded(target.split("#")[0]!)));
    if (c.weighted) for (const l of c.weighted) add(c.path, resolve(l.target), Number(l.weight));
    else for (const m of c.body.matchAll(PLAIN_LINK)) if (!/^[a-z]+:/i.test(m[1]!)) add(c.path, resolve(m[1]!), plainLinkWeight);
  }
  return { concepts, links: [...pairs.values()].sort((x, y) => (x.from + x.to).localeCompare(y.from + y.to)) };
}

function splitFrontmatter(content: string): { fm: Record<string, unknown>; body: string } | null {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  try {
    const fm = parseYaml(m[1]!, { uniqueKeys: true });
    return fm && typeof fm === "object" && !Array.isArray(fm) ? { fm, body: m[2]! } : null;
  } catch {
    return null;
  }
}

const round = (w: number) => Math.round(w * 1000) / 1000;
