import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Seals a short secret with AES-256-GCM, so a database dump alone doesn't reveal it.
// The key is 32 bytes as 64 hex characters, kept outside the database (LINK_TOKEN_KEY).
export function seal(plain: string, keyHex: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(keyHex), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(".");
}

export function unseal(sealed: string, keyHex: string): string {
  const [v, iv, tag, body] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !body) throw new Error("not a sealed value");
  const decipher = createDecipheriv("aes-256-gcm", key(keyHex), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
}

export const validKey = (hex: string) => /^[0-9a-f]{64}$/i.test(hex);

function key(hex: string) {
  if (!validKey(hex)) throw new Error("LINK_TOKEN_KEY must be 64 hex characters (openssl rand -hex 32)");
  return Buffer.from(hex, "hex");
}
