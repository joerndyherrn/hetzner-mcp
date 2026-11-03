import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/** Stable JSON with sorted keys, so equal arguments always yield the same signature. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export type TokenState = "valid" | "expired" | "invalid";

/**
 * Stateless two-step confirmation: a token is an HMAC over profile, operation and the exact
 * arguments, valid for ten minutes. Any change to the arguments invalidates it.
 */
export class Confirmations {
  static readonly ttlMs = 10 * 60_000;
  readonly #secret: Buffer;

  constructor(secret?: string) {
    this.#secret = secret ? Buffer.from(secret) : randomBytes(32);
  }

  issue(subject: unknown, now = Date.now()): string {
    const expires = now + Confirmations.ttlMs;
    return `${expires.toString(36)}.${this.#sign(subject, expires)}`;
  }

  verify(token: string, subject: unknown, now = Date.now()): TokenState {
    const [stamp, signature] = token.split(".");
    const expires = Number.parseInt(stamp ?? "", 36);
    if (!signature || !Number.isFinite(expires)) return "invalid";
    const expected = Buffer.from(this.#sign(subject, expires));
    const actual = Buffer.from(signature);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return "invalid";
    return now > expires ? "expired" : "valid";
  }

  #sign(subject: unknown, expires: number): string {
    return createHmac("sha256", this.#secret)
      .update(`${expires}:${canonicalJson(subject)}`)
      .digest("base64url");
  }
}

const SECRET_KEY = /^(root_)?password$|secret|^token$|private_key/i;
export const REDACTED = "[redacted: set HETZNER_MCP_REVEAL_SECRETS=true to include secrets]";

/** Replaces secret values (passwords, tokens) in API responses. */
export function redact<T>(value: T, reveal = false): T {
  if (reveal) return value;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => [
        key,
        SECRET_KEY.test(key) && typeof item === "string" ? REDACTED : walk(item),
      ]),
    );
  };
  return walk(value) as T;
}

export interface AuditEntry {
  time: string;
  profile: string;
  operation: string;
  risk: string;
  args: unknown;
  outcome: "success" | "error";
  detail?: string;
}

/** Appends one JSON line per executed write; failures are reported on stderr, never thrown. */
export async function writeAudit(file: string | false, entry: AuditEntry): Promise<void> {
  if (!file) return;
  try {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`hetzner-mcp: could not write audit log ${file}: ${error}`);
  }
}
