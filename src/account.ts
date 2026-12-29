import type { IncomingMessage, ServerResponse } from "node:http";

// On hosted engramkit, /account is an MCP server of the control plane's, for managing an account rather than a brain.
// engramkit only passes it on: the address, its sign-in metadata, what the agent sent and the answer. It reads neither the
// token nor the body.
const METADATA = "/.well-known/oauth-protected-resource/account";
const MAX_BODY = 64 * 1024;
const WAIT_MS = 60_000;
const SENT = ["authorization", "content-type", "accept", "mcp-protocol-version", "mcp-method", "mcp-name"];
const ANSWERED = ["content-type", "cache-control", "www-authenticate", "allow", "access-control-allow-origin"];

export const isAccountPath = (path: string) => path === "/account" || path === METADATA;

const refuse = (res: ServerResponse, status: number, error: string) =>
  void res.writeHead(status, { "content-type": "application/json", ...(status === 413 && { connection: "close" }) }).end(JSON.stringify({ error }));

/** Passes a request for the account MCP server at `url` on, and its answer back. */
export async function passToAccount(url: string, path: string, req: IncomingMessage, res: ServerResponse) {
  const metadata = path === METADATA;
  if (metadata ? req.method !== "GET" : req.method !== "POST") return void res.writeHead(405, { allow: metadata ? "GET" : "POST" }).end();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) return refuse(res, 413, "request body too large");
    chunks.push(c);
  }
  const headers: Record<string, string> = {};
  for (const name of SENT) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  const from = req.headers["fly-client-ip"] ?? req.socket.remoteAddress;
  if (typeof from === "string") headers["x-client-ip"] = from;
  let answer: Response, body: Buffer;
  try {
    answer = await fetch(`${url}${metadata ? METADATA : "/api/account-mcp"}`, { method: req.method, headers, body: metadata ? undefined : Buffer.concat(chunks), redirect: "error", signal: AbortSignal.timeout(WAIT_MS) });
    body = Buffer.from(await answer.arrayBuffer());
  } catch {
    return refuse(res, 502, "the account server didn't answer; try again in a minute");
  }
  res.writeHead(answer.status, Object.fromEntries(ANSWERED.flatMap((name) => { const value = answer.headers.get(name); return value === null ? [] : [[name, value]]; }))).end(body);
}
