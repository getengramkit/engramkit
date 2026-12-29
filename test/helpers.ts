import pg from "pg";
import { Valkey } from "iovalkey";

export const dbUrl = process.env.ENGRAM_DATABASE_URL ?? `postgres://postgres:${process.env.ENGRAM_DB_PASSWORD}@127.0.0.1:5434/engramkit`;
export const valkeyUrl = process.env.VALKEY_URL ?? "redis://127.0.0.1:6380";

// Runs fn inside a transaction that is always rolled back, so tests leave no rows behind.
export async function withTx<T>(fn: (db: pg.Client) => Promise<T>): Promise<T> {
  const db = new pg.Client({ connectionString: dbUrl });
  await db.connect();
  try {
    await db.query("begin");
    return await fn(db);
  } finally {
    await db.query("rollback").catch(() => {});
    await db.end();
  }
}

// Removes what engramkit filed under a fake OpenBrain's address: learned links, lineage and imports. Each test file that
// commits through a fake runs it as it starts and as it ends: the address is a port, and an earlier run on the same port
// may have left rows under it.
export async function clearTenants(db: pg.Pool | pg.Client, openbrainUrl: string) {
  for (const table of ["link", "lineage", "import_job"]) await db.query(`delete from ${table} where left(tenant, length($1)) = $1`, [`${openbrainUrl}#`]);
}

export const DAY = 86_400_000;

// A Valkey client that gives up on the first failed connection, so a suite run without Valkey fails instead of hanging.
export const testValkey = (url = valkeyUrl) => new Valkey(url, { maxRetriesPerRequest: 1, retryStrategy: () => null });
