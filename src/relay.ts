import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// What a dashboard on another site needs from a self-hosted OpenBrain beyond the REST API here: its live stream of new
// memories, whose token a caller holds, and the calls that connect the dashboard (OpenBrain's DASHBOARD_ORIGIN).
// engramkit passes them on as they are.
const MAX_BODY = 16 * 1024;
const WAIT_MS = 45_000;
const ANSWERED = ["content-type", "cache-control", "x-accel-buffering"];

export const isRelayed = (method: string | undefined, path: string) =>
  (method === "GET" && (path === "/api/stream" || path === "/api/whoami")) || (method === "POST" && path === "/api/dashboard-connections")
  || (method === "DELETE" && /^\/api\/dashboard-connections\/[^/]+$/.test(path));

/** Whether a bearer is a dashboard's signed pass, three dotted parts, rather than a token. */
export const isPass = (token: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token);

const refuse = (res: ServerResponse, status: number, error: string) =>
  void res.writeHead(status, { "content-type": "application/json", ...(status === 413 && { connection: "close" }) }).end(JSON.stringify({ error }));

/** Passes the request on to the OpenBrain at `openbrainUrl`, and its answer back as it arrives, until either side leaves. */
export async function relay(openbrainUrl: string, url: URL, token: string, req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return refuse(res, 413, "request body too large");
    chunks.push(c);
  }
  const abort = new AbortController();
  res.on("close", () => abort.abort());
  const slow = setTimeout(() => abort.abort(), WAIT_MS);
  let answer: Response;
  try {
    answer = await fetch(openbrainUrl.replace(/\/+$/, "") + url.pathname + url.search, {
      method: req.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: "error", signal: abort.signal,
    });
  } catch {
    if (!res.destroyed) refuse(res, 502, "OpenBrain didn't answer.");
    return;
  } finally {
    clearTimeout(slow);
  }
  res.writeHead(answer.status, Object.fromEntries(ANSWERED.flatMap((name) => { const value = answer.headers.get(name); return value === null ? [] : [[name, value]]; })));
  if (!answer.body) return void res.end();
  res.flushHeaders();
  // Either side leaving ends the stream, which is how every stream ends.
  await pipeline(Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0]), res).catch(() => {});
}
