import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  hostHeaderValidation,
  type NodeIncomingMessageLike,
  originValidation,
  toNodeHandler,
} from "@modelcontextprotocol/node";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import type { Profile } from "./config.js";
import { Context } from "./context.js";
import { createServerFactory } from "./server.js";

export interface HttpOptions {
  port: number;
  host: string;
  /** Bearer token clients must send (HETZNER_MCP_HTTP_TOKEN). */
  token?: string;
  /** Multi-tenant mode: every request brings its own Hetzner token in X-Hetzner-Token. */
  tenantHeader: boolean;
  /** Allowed Host/Origin names; empty = no check (only allowed on non-loopback with auth). */
  allowedHosts: string[];
}

const TENANT_HEADER = "x-hetzner-token";
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const fingerprint = (token: string) =>
  createHash("sha256").update(token).digest("hex").slice(0, 16);

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  extra: Record<string, string> = {},
) {
  res
    .writeHead(status, { "content-type": "application/json", ...extra })
    .end(JSON.stringify({ error: message }));
}

function bearerMatches(req: IncomingMessage, expected: string): boolean {
  const given = Buffer.from(header(req, "authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

/**
 * Tenants get an isolated, read-only context with a profile named after their token's
 * fingerprint. Compiled factories are cached (LRU) so repeated requests stay cheap.
 */
function tenantFactories(base: Context) {
  const cache = new Map<string, () => McpServer>();
  return (token: string) => {
    const key = fingerprint(token);
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const profile: Profile = {
      name: `tenant-${key}`,
      token,
      mode: "read-only",
      source: "X-Hetzner-Token header",
    };
    const ctx = new Context(
      {
        ...base.settings,
        profiles: new Map([[profile.name, profile]]),
        defaultProfile: profile.name,
        auditLog: false,
        revealSecrets: false,
      },
      base.fetch,
    );
    const factory = createServerFactory(ctx);
    cache.set(key, factory);
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
    return factory;
  };
}

export function startHttp(ctx: Context, options: HttpOptions) {
  const loopback = LOOPBACK.includes(options.host) || options.host === "::1";
  if (!loopback && !options.token && !options.tenantHeader) {
    throw new Error(
      "Refusing to listen on a non-loopback address without authentication. Set HETZNER_MCP_HTTP_TOKEN or use --tenant-header.",
    );
  }
  const shared = options.tenantHeader ? undefined : createServerFactory(ctx);
  const forTenant = tenantFactories(ctx);
  const handler = createMcpHandler(
    ({ authInfo }) => (shared ? shared() : forTenant(authInfo?.token ?? "")()),
    { legacy: "stateless", onerror: (error) => console.error(`hetzner-mcp: ${error.message}`) },
  );
  const mcp = toNodeHandler(handler, { onerror: (error) => console.error("hetzner-mcp:", error) });
  const allowed = options.allowedHosts.length ? options.allowedHosts : loopback ? LOOPBACK : [];
  const validateHost = allowed.length ? hostHeaderValidation(allowed) : undefined;
  const validateOrigin = allowed.length ? originValidation(allowed) : undefined;

  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (path !== "/mcp") return sendError(res, 404, "Not found. The MCP endpoint is /mcp.");
    if (validateHost && !validateHost(req, res)) return;
    if (validateOrigin && !validateOrigin(req, res)) return;
    if (options.token && !bearerMatches(req, options.token)) {
      return sendError(res, 401, "Missing or invalid bearer token.", {
        "www-authenticate": "Bearer",
      });
    }
    let auth: { token: string; clientId: string; scopes: string[] } | undefined;
    if (options.tenantHeader) {
      const token = header(req, TENANT_HEADER);
      if (!token) return sendError(res, 401, "Missing X-Hetzner-Token header.");
      auth = { token, clientId: fingerprint(token), scopes: [] };
    }
    void mcp(Object.assign(req, { auth }) as NodeIncomingMessageLike, res);
  });

  server.listen(options.port, options.host, () => {
    console.error(
      `hetzner-mcp: listening on http://${options.host}:${options.port}/mcp` +
        (options.tenantHeader ? " (tenant mode, read-only)" : ""),
    );
  });
  return {
    server,
    close: () =>
      handler.close().finally(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  };
}
