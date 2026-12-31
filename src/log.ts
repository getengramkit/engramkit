import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

// What engramkit writes to stdout and stderr is built only from these fields, never from an error's message, a request
// or an answer: a memory's text or title, a search query, an end user's id, a request or response body and a
// database error's detail (Postgres quotes the failing row in it) can all hold what customers stored.
export type LogFields = { requestId?: string; route?: string; status?: number; ms?: number; brain?: string };

// Class names and codes are identifiers written by code (DatabaseError, 23514, ECONNREFUSED); anything that doesn't
// look like one is left out rather than trusted.
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z0-9_.-]{1,40}$/;
// A brain's name, as brain_route allows it.
const BRAIN = /^[a-z0-9][a-z0-9-]{0,62}$/;

// An error as the logs may show it: its class, and its code (a Postgres SQLSTATE, a Node system error's, the code of
// the error that caused it, or OpenBrain's status), but never its message, detail or stack.
export function errorFields(e: unknown): { error: string; code?: string } {
  // A DOMException's class says little; its name says which one, such as TimeoutError.
  const name = e instanceof Error ? (e.constructor.name === "DOMException" ? e.name : e.constructor.name) : typeof e;
  const error = NAME.test(name) ? name : "Error";
  const err = e as { code?: unknown; status?: unknown; cause?: { code?: unknown } } | null;
  const status = typeof err?.status === "number" ? String(err.status) : undefined;
  const code = [err?.code, err?.cause?.code, status].find((c): c is string => typeof c === "string" && CODE.test(c));
  return code === undefined ? { error } : { error, code };
}

// The same, as text, for the places that write a line of their own: "DatabaseError 23514".
export const errorText = (e: unknown) => {
  const { error, code } = errorFields(e);
  return code === undefined ? error : `${error} ${code}`;
};

// Path segments that are part of engramkit's routes; any other segment (a brain's name, a memory's id, an end user's
// id, a space's name) is shown as :param.
const ROUTE_WORDS = new Set([
  "b", "api", "mcp", "healthz", "memories", "history", "supersede", "retract", "map", "stream", "dashboard-connections", "spaces", "rename", "members",
  "manager", "archive", "unarchive", "recall", "use", "sessions", "end", "okf", "jobs", "links", "end-users", "export",
  "disable", "enable", "reminders", "admin", "brains", "usage", "accounts", "refusals", "reads", "access",
  "capped-links", "purge", "access-log", "whoami", "documents", "settings", "search", "sections", "sites", "refresh",
  "account", ".well-known", "oauth-protected-resource",
]);

// A request's route without what varies in it, such as "GET /b/:param/api/memories/:param".
export function routeOf(method: string | undefined, path: string): string {
  const verb = method && /^[A-Z]{1,10}$/.test(method) ? method : "OTHER";
  const segments = path.split("/").slice(0, 8).map((s, i) => (i === 0 || s === "" || ROUTE_WORDS.has(s) ? s : ":param"));
  return `${verb} ${segments.join("/")}`;
}

// The brain a request is for, when its path names one engramkit could route.
export function brainOf(path: string): string | undefined {
  const named = path.match(/^\/(?:b|admin\/brains)\/([^/]+)/)?.[1];
  return named !== undefined && BRAIN.test(named) ? named : undefined;
}

// The request's id: Fly's, when its proxy set one, so a line can be matched to the platform's; otherwise a new one.
export function requestIdOf(req: IncomingMessage): string {
  const fly = req.headers["fly-request-id"];
  return typeof fly === "string" && /^[A-Za-z0-9-]{1,64}$/.test(fly) ? fly : randomUUID();
}

// One line on stderr for something that failed: what failed (a fixed phrase), the allowed fields and the error's class
// and code.
// One line on stdout for a finished request: its id, route, status, time and the brain's own name, nothing more.
export function logRequest(fields: LogFields) {
  console.log(JSON.stringify({ level: "info", event: "request", ...fields }));
}

export function logError(event: string, e: unknown, fields: LogFields = {}) {
  console.error(JSON.stringify({ level: "error", event, ...fields, ...errorFields(e) }));
}

// Stops a server that can't start as it is set up. The message is ours, written for whoever starts it, and holds no secret;
// anything else that goes wrong is reported by exitOnUncaught, without its text.
export function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// Node's own report of an uncaught error prints the whole error, a database error's detail included: this reports it as
// every other failure and stops the process, as Node would.
export function exitOnUncaught() {
  for (const event of ["uncaughtException", "unhandledRejection"] as const) {
    process.on(event, (e: unknown) => {
      logError(event === "uncaughtException" ? "uncaught exception" : "unhandled rejection", e);
      process.exit(1);
    });
  }
}
