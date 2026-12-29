export type FakeSection = { id: string; document: string; space: string; path: string; url?: string; title: string; heading: string; body: string };
export type FakeSite = { id: string; space: string; url: string; status: string };
type Asked = { method: string; url: URL; account: string; body: () => Promise<string>; sees: (space: string) => boolean };

// The document half of the OpenBrain stand-in: its /api/documents routes over documents of one section each. Only
// alice, the brain's owner, turns them on or off. A search answers the sections with the question in their text.
export class FakeDocuments {
  on: boolean;
  sections: FakeSection[] = [];
  sites: FakeSite[] = [];
  // Why no site is linked or refreshed, once the month's allowance is used up.
  usedUp: string | null = null;
  constructor(on = true) {
    this.on = on;
  }

  add(space: string, { path = "notes.md", url, title = "Notes", heading = "", body = "" }: Partial<FakeSection> = {}): FakeSection {
    const section = { id: crypto.randomUUID(), document: crypto.randomUUID(), space, path, ...(url ? { url } : {}), title, heading, body };
    this.sections.push(section);
    return section;
  }

  async answer({ method, url, account, body, sees }: Asked): Promise<[number, unknown]> {
    const what = url.pathname.slice("/api/documents".length), space = url.searchParams.get("space");
    if (space === "") return [400, { error: "space: Invalid string" }];
    const seen = this.sections.filter((s) => (s.space === account || sees(s.space)) && (space === null || s.space === space));
    const about = (s: FakeSection) => ({ id: s.document, space: s.space, path: s.path, title: s.title });
    if (what === "/settings") {
      if (method === "PUT" && account !== "alice") return [403, { error: "only the brain owner turns documents on or off" }];
      if (method === "PUT") this.on = JSON.parse(await body()).on;
      return [200, { on: this.on, canChange: account === "alice", documents: seen.length, sections: seen.length, waiting: 0 }];
    }
    if (what === "/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const found = this.on ? seen.filter((s) => s.body.toLowerCase().includes(q)).slice(0, 3) : [];
      return [200, { sections: found.map(({ body: passage, ...s }) => ({ ...s, passage })) }];
    }
    if (what === "/export") return [200, { documents: seen.map((s) => ({ space: s.space, path: s.path, title: s.title, content: s.body })) }];
    if (what === "/sites" && method === "GET") return [200, { sites: this.sites }];
    if (this.usedUp && (what === "/sites" || what.endsWith("/refresh"))) return [429, { error: this.usedUp }];
    if (what === "/sites") {
      const { url: site, space: into = account, rightToCopy } = JSON.parse(await body());
      if (rightToCopy !== true) return [400, { error: "rightToCopy: send true to confirm that you have the right to copy this site" }];
      if (!/^https:/.test(site)) return [400, { error: "url: only https:// addresses can be linked" }];
      if (this.sites.some((s) => s.url === site)) return [409, { error: "that site is already linked there: refresh it instead" }];
      this.sites.push({ id: crypto.randomUUID(), space: into, url: site, status: "reading" });
      return [202, { id: this.sites.at(-1)!.id }];
    }
    if (what.startsWith("/sites/")) {
      const [, , id, refresh] = what.split("/"), site = this.sites.find((s) => s.id === id);
      if (!site) return [404, { error: "No linked site." }];
      if (refresh) return [202, { id }];
      this.sites = this.sites.filter((s) => s !== site);
      return [204, null];
    }
    if (what.startsWith("/sections/")) {
      const found = this.on ? seen.find((s) => s.id === what.slice("/sections/".length)) : undefined;
      return found ? [200, found] : [404, { error: "No section." }];
    }
    if (method === "GET" && what === "") {
      const after = url.searchParams.get("after"), limit = Number(url.searchParams.get("limit") ?? 50);
      const q = (url.searchParams.get("q") ?? "").toLowerCase(), listed = seen.filter((s) => s.path.toLowerCase().includes(q));
      const page = listed.slice(after ? listed.findIndex((s) => s.document === after) + 1 : 0).slice(0, limit);
      return [200, { documents: page.map(about), next: page.length === limit ? page.at(-1)!.document : null }];
    }
    if (method === "POST" && what === "") {
      if (!this.on) return [403, { error: "documents are off: the brain owner turns them on" }];
      const { files, space: into = account } = JSON.parse(await body()) as { files: { path: string; content: string }[]; space?: string };
      for (const f of files) this.add(into, { path: f.path, body: f.content });
      return [200, { files: files.map((f) => ({ path: f.path, result: "added", sections: 1 })) }];
    }
    if (method === "DELETE") {
      const gone = what === "" ? seen : seen.filter((s) => s.document === what.slice(1));
      this.sections = this.sections.filter((s) => !gone.includes(s));
      if (what === "") return [200, { deleted: gone.length }];
      return gone.length ? [204, null] : [404, { error: "No document." }];
    }
    return [404, { error: "not found" }];
  }
}
