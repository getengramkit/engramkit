import { createServer } from "node:http";
import pg from "pg";
import { Valkey } from "iovalkey";
import { Engram } from "./engram.ts";
import { DEFAULT_IMPORT_SLOTS, ImportSlots } from "./imports.ts";
import { WorkingMemory } from "./working.ts";
import { createHandler, type Route } from "./http.ts";
import { serveStdio } from "./stdio.ts";
import { BrainRoutes, hostedRoute } from "./routes.ts";
import { DEFAULT_LINK_DAILY_SEARCHES, DEFAULT_LINK_TIMEOUT_MS, LinkedBrains } from "./linked.ts";
import { validKey } from "./seal.ts";
import { errorText, exitOnUncaught, logError } from "./log.ts";

exitOnUncaught();

// An empty setting counts as unset, as docker compose passes one that isn't in .env.
const env = (name: string, fallback?: string) => {
  const v = process.env[name] || fallback;
  if (v === undefined) throw new Error(`${name} is not set`);
  return v;
};
const DAY = 86_400_000;


const pool = new pg.Pool({ connectionString: env("DATABASE_URL") });
// An idle connection that drops (a database restart, a failover) is removed from the pool and replaced on next use;
// without a listener its error would end the process.
pool.on("error", (e) => console.error(`idle database connection failed: ${errorText(e)}`));
const valkey = new Valkey(env("VALKEY_URL", "redis://127.0.0.1:6379"));
const idleMs = Number(env("SESSION_IDLE_MINUTES", "30")) * 60_000;
const working = new WorkingMemory(valkey, {
  prefix: "engramkit:", ttlSeconds: Number(env("SESSION_TTL_HOURS", "24")) * 3600,
  maxUsed: Number(env("SESSION_MAX_USED", "200")), maxNotes: Number(env("SESSION_MAX_NOTES", "100")),
});
const links = {
  eta: Number(env("LINK_ETA", "0.2")),
  halfLifeMs: Number(env("LINK_HALF_LIFE_DAYS", "30")) * DAY,
  floor: Number(env("LINK_FLOOR", "0.02")),
  maxDegree: Number(env("LINK_MAX_DEGREE", "50")),
};
const boost = Number(env("LINK_BOOST", "0.5"));
const tokenTtlMs = Number(env("TOKEN_CACHE_SECONDS", "60")) * 1000;
// One set of import slots for every brain this process serves, so the cap is the process's.
const imports = new ImportSlots(Number(env("IMPORT_MAX_RUNNING", String(DEFAULT_IMPORT_SLOTS))));

// OPENBRAIN_URL serves one OpenBrain at /mcp. OPENBRAIN_URL_TEMPLATE (hosted) serves many, at /b/<brain>/mcp,
// each at its template address unless the control plane has moved it (src/routes.ts).
const template = process.env.OPENBRAIN_URL_TEMPLATE;
let route: Route;
let sweeper: Engram;
const routes = template ? new BrainRoutes(pool, template) : undefined;
// Hosted only: links between a person's brains (src/linked.ts). Without LINK_TOKEN_KEY no link can be made.
const linkKey = process.env.LINK_TOKEN_KEY || undefined;
if (linkKey !== undefined && !validKey(linkKey)) throw new Error("LINK_TOKEN_KEY must be 64 hex characters (openssl rand -hex 32)");
const linked = routes ? new LinkedBrains({
  db: pool, find: (brain) => routes.find(brain), key: linkKey,
  timeoutMs: Number(env("LINK_TIMEOUT_MS", String(DEFAULT_LINK_TIMEOUT_MS))),
  dailySearches: Number(env("LINK_DAILY_SEARCHES", String(DEFAULT_LINK_DAILY_SEARCHES))),
}) : undefined;
const engramFor = (openbrainUrl: string, tenantUrl?: string) => new Engram({ db: pool, openbrainUrl, tenantUrl, working, links, boost, tokenTtlMs, imports, linked });
if (routes) {
  route = hostedRoute(routes, engramFor);
  sweeper = engramFor(template!);
} else {
  route = sweeper = engramFor(env("OPENBRAIN_URL"));
}

const port = Number(env("PORT", "8788"));
// CORS_ORIGINS: comma-separated origins, such as https://engramkit.com, whose pages may call the REST API from a browser.
const corsOrigins = (process.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
for (const o of corsOrigins) if (new URL(o).origin !== o) throw new Error(`CORS_ORIGINS holds ${o}, which is not an origin such as https://engramkit.com`);
// On hosted engramkit, CONTROL_PLANE_URL (the control plane's admin listener) and CONTROL_PLANE_TOKEN (its SERVICE_TOKEN)
// let agents set reminders on memories; without them the remind tool isn't offered.
const reminders = template && process.env.CONTROL_PLANE_URL && process.env.CONTROL_PLANE_TOKEN
  ? { url: process.env.CONTROL_PLANE_URL, token: process.env.CONTROL_PLANE_TOKEN } : undefined;
// On hosted engramkit, ACCOUNT_MCP_URL is where /account, the MCP server that manages accounts, is passed on to.
const accountUrl = process.env.ACCOUNT_MCP_URL?.replace(/\/$/, "") || undefined;
// --stdio serves one person over stdin and stdout, for a client that starts its servers itself, in place of HTTP.
if (process.argv.includes("--stdio")) {
  if (typeof route === "function") throw new Error("--stdio serves one OpenBrain: set OPENBRAIN_URL, not OPENBRAIN_URL_TEMPLATE");
  await serveStdio(route, env("OPENBRAIN_TOKEN"));
} else createServer(createHandler(route, { adminToken: process.env.ENGRAMKIT_ADMIN_TOKEN || undefined, routes, corsOrigins, reminders, linked, accountUrl })).listen(port, () =>
  console.log(`engramkit listening on ${port}, OpenBrain at ${template ?? env("OPENBRAIN_URL")}`));

// Sessions nobody ended are consolidated once they have been idle for SESSION_IDLE_MINUTES.
// Consolidating needs only the session's tenant, so one engine sweeps every brain's sessions.
setInterval(() => {
  sweeper.sweep(Date.now() - idleMs).catch((e) => logError("idle sweep failed", e));
}, 60_000).unref();
