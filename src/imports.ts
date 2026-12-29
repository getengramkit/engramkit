import { createHash, randomUUID } from "node:crypto";
import type { Queryable } from "./links.ts";
import type { BundleFile } from "./okf.ts";

// This process is running as many imports as it may; the caller should try again shortly (503).
export class Busy extends Error {}
// The account already has an import running, and runs one at a time (409).
export class ImportRunning extends Error {}

// A running job that has gone this long without a heartbeat has lost its process and is interrupted. The heartbeat is
// on a timer, every HEARTBEAT_MS, because a single OpenBrain call may take up to 45 s.
const STALE = "60 seconds";
export const HEARTBEAT_MS = 15_000;
// How many of an account's imports are listed.
const MAX_LISTED = 5;
// A status lists at most this many of the concepts OpenBrain refused.
const MAX_ERRORS = 100;
export const DEFAULT_IMPORT_SLOTS = 2;

// How many imports this process runs at once. One set is shared by every Engram in the process, so the cap holds
// however many brains it serves.
export class ImportSlots {
  readonly max: number;
  private running = 0;
  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) throw new Error(`import slots must be a whole number of at least 1, not ${max}`);
    this.max = max;
  }

  take() {
    if (this.running >= this.max) throw new Busy(`this server is already running ${this.max} imports; try again in a minute`);
    this.running++;
  }

  release() {
    if (this.running < 1) throw new Error("an import slot was released that was never taken");
    this.running--;
  }
}

const byPathThenContent = (x: BundleFile, y: BundleFile) =>
  x.path < y.path ? -1 : x.path > y.path ? 1 : x.content < y.content ? -1 : x.content > y.content ? 1 : 0;

// A bundle's name: the same files in any order have the same hash. Into a named space it is another import.
export function bundleHash(files: BundleFile[], space?: string): string {
  const hash = createHash("sha256");
  if (space !== undefined) hash.update(JSON.stringify({ space })).update("\n");
  for (const f of [...files].sort(byPathThenContent)) hash.update(JSON.stringify([f.path, f.content])).update("\n");
  return hash.digest("hex");
}

export type ImportStatus = "running" | "done" | "failed" | "interrupted";
export type Outcome = "created" | "existing" | "skipped";
export type ImportJob = {
  id: string; status: ImportStatus;
  // Concepts in the bundle, and how many of them are finished: created, existing or skipped.
  total: number; done: number; created: number; existing: number; skipped: number;
  // Links taken in; counted when the import is done.
  linked: number;
  // The first concepts OpenBrain refused, by path, with the reason.
  errors: { path: string; reason: string }[];
  // Why the import stopped, when it failed.
  error: string | null;
  // When its sender confirmed the right to copy the bundle: null for an import from before that was asked.
  confirmedAt: string | null;
  createdAt: string; finishedAt: string | null;
};
// A concept a job has begun. outcome is null while its memory is being written.
export type Begun = { outcome: Outcome | null; memoryId: string | null; startedAt: Date };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Import jobs and their concepts, kept in Postgres and always looked up by tenant, so one account never sees or
// touches another's.
export class ImportJobs {
  private db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  // The tenant's job for this bundle, if it has one.
  async find(tenant: string, hash: string): Promise<{ id: string; status: ImportStatus } | null> {
    await this.markStale(tenant);
    const { rows } = await this.db.query("select id, status from import_job where tenant = $1 and bundle_hash = $2", [tenant, hash]);
    return rows[0] ?? null;
  }

  // Refuses with ImportRunning while the tenant has a job running, so an account waiting on its own import hears
  // that before it hears the process is busy.
  async refuseWhileRunning(tenant: string) {
    const { rows } = await this.db.query("select 1 from import_job where tenant = $1 and status = 'running'", [tenant]);
    if (rows.length) throw new ImportRunning("an import is already running for this account; wait until it is done");
  }

  // Starts the tenant's job for this bundle, run by `runner`: its interrupted or failed one again, or a new one.
  // Refused with ImportRunning while the tenant has a job running. Its sender has just confirmed the right to copy it.
  async start(tenant: string, hash: string, total: number, runner: string): Promise<string> {
    const noneRunning = "not exists (select 1 from import_job where tenant = $1 and status = 'running')";
    try {
      const restarted = await this.db.query(
        `update import_job set status = 'running', runner = $3, heartbeat_at = now(), confirmed_at = now(), error = null, finished_at = null
         where tenant = $1 and bundle_hash = $2 and status in ('interrupted', 'failed') and ${noneRunning}
         returning id`, [tenant, hash, runner]);
      if (restarted.rows[0]) return restarted.rows[0].id;
      const made = await this.db.query(
        `insert into import_job (id, tenant, bundle_hash, status, total, runner, confirmed_at)
         select $4, $1, $2, 'running', $5, $3, now() where ${noneRunning}
         on conflict do nothing returning id`, [tenant, hash, runner, randomUUID(), total]);
      if (made.rows[0]) return made.rows[0].id;
    } catch (e) {
      // Two processes starting the tenant's imports at once: the index that allows one running job refuses the second.
      if ((e as { code?: string }).code !== "23505") throw e;
    }
    throw new ImportRunning("an import is already running for this account; wait until it is done");
  }

  // Every concept the job has begun, by path.
  async begun(tenant: string, job: string): Promise<Map<string, Begun>> {
    const { rows } = await this.db.query("select path, outcome, memory_id, started_at from import_concept where tenant = $1 and job = $2", [tenant, job]);
    return new Map(rows.map((r) => [r.path, { outcome: r.outcome, memoryId: r.memory_id, startedAt: r.started_at }]));
  }

  // Notes that the concept's memory is about to be written, so a job resumed after this process stops knows to look for it.
  async begin(tenant: string, job: string, path: string) {
    await this.db.query("insert into import_concept (tenant, job, path) values ($1, $2, $3) on conflict do nothing", [tenant, job, path]);
  }

  async record(tenant: string, job: string, path: string, outcome: Outcome, memoryId: string | null, reason: string | null) {
    await this.db.query(
      `insert into import_concept (tenant, job, path, outcome, memory_id, reason) values ($1, $2, $3, $4, $5, $6)
       on conflict (job, path) do update set outcome = excluded.outcome, memory_id = excluded.memory_id, reason = excluded.reason`,
      [tenant, job, path, outcome, memoryId, reason]);
  }

  // Keeps the job running under `runner`. False once it is not: another process took it over, or it was deleted.
  async beat(tenant: string, job: string, runner: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "update import_job set heartbeat_at = now() where tenant = $1 and id = $2 and runner = $3 and status = 'running' returning id", [tenant, job, runner]);
    return rows.length > 0;
  }

  async finish(tenant: string, job: string, runner: string, linked: number) {
    await this.db.query(
      "update import_job set status = 'done', linked = $4, finished_at = now() where tenant = $1 and id = $2 and runner = $3 and status = 'running'",
      [tenant, job, runner, linked]);
  }

  async fail(tenant: string, job: string, runner: string, error: string) {
    await this.db.query(
      "update import_job set status = 'failed', error = $4, finished_at = now() where tenant = $1 and id = $2 and runner = $3 and status = 'running'",
      [tenant, job, runner, error]);
  }

  // The job's status, or null for an id that isn't one of the tenant's jobs.
  async status(tenant: string, id: string): Promise<ImportJob | null> {
    if (!UUID.test(id)) return null;
    await this.markStale(tenant);
    const { rows: [job] } = await this.db.query(
      "select id, status, total, linked, error, confirmed_at, created_at, finished_at from import_job where tenant = $1 and id = $2", [tenant, id]);
    if (!job) return null;
    const { rows: counts } = await this.db.query(
      "select outcome, count(*)::int as n from import_concept where tenant = $1 and job = $2 and outcome is not null group by outcome", [tenant, id]);
    const count = (outcome: Outcome): number => counts.find((r) => r.outcome === outcome)?.n ?? 0;
    const { rows: errors } = await this.db.query(
      "select path, reason from import_concept where tenant = $1 and job = $2 and outcome = 'skipped' order by path limit $3", [tenant, id, MAX_ERRORS]);
    const created = count("created"), existing = count("existing"), skipped = count("skipped");
    return {
      id: job.id, status: job.status, total: job.total, done: created + existing + skipped, created, existing, skipped, linked: job.linked,
      errors: errors.map((r) => ({ path: r.path, reason: r.reason })), error: job.error,
      confirmedAt: job.confirmed_at?.toISOString() ?? null, createdAt: job.created_at.toISOString(), finishedAt: job.finished_at?.toISOString() ?? null,
    };
  }

  // The tenant's latest imports, newest first.
  async latest(tenant: string): Promise<ImportJob[]> {
    const { rows } = await this.db.query("select id from import_job where tenant = $1 order by created_at desc, id limit $2", [tenant, MAX_LISTED]);
    return Promise.all(rows.map(async (r) => (await this.status(tenant, r.id))!));
  }

  // The memories the tenant's other imports wrote, by the end of their concept's path, which names the memory it was
  // exported from (conceptEnd): so a later export of the same brain doesn't write them again.
  async written(tenant: string, job: string): Promise<Map<string, string>> {
    const { rows } = await this.db.query(
      `select distinct on (concept_end) right(path, 15) as concept_end, memory_id from import_concept
       where tenant = $1 and job <> $2 and outcome = 'created' and path ~ '-[0-9a-f]{12}[.]md$' order by concept_end, started_at desc`, [tenant, job]);
    return new Map(rows.map((r) => [r.concept_end, r.memory_id]));
  }

  // Marks the tenant's running jobs whose process has stopped beating as interrupted.
  private async markStale(tenant: string) {
    await this.db.query(
      `update import_job set status = 'interrupted' where tenant = $1 and status = 'running' and heartbeat_at < now() - interval '${STALE}'`, [tenant]);
  }
}
