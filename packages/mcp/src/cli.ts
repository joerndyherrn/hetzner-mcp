#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadSettings, parseMode } from "./config.js";
import { Context } from "./context.js";
import { startHttp } from "./http.js";
import { createServerFactory } from "./server.js";
import { VERSION } from "./version.js";

const HELP = `lotse-mcp ${VERSION}: MCP server for Hetzner Cloud, Storage Boxes and Robot (unofficial)

Usage: lotse-mcp [options]

  --mode <mode>        read-only (default), read-write or full
  --toolsets <list>    also expose one tool per operation: servers,networking,storage,dns,robot,account|all
  --http               serve Streamable HTTP instead of stdio
  --port <port>        HTTP port (default 3000)
  --host <host>        HTTP bind address (default 127.0.0.1)
  --tenant-header      HTTP only: each request brings its own token in X-Hetzner-Token (read-only)
  -v, --version        print the version
  -h, --help           print this help

Credentials: HCLOUD_TOKEN, HETZNER_API_TOKEN, HETZNER_ROBOT_USER/HETZNER_ROBOT_PASSWORD,
hcloud CLI contexts or ~/.config/lotse/config.json. See https://github.com/joerndyherrn/lotse`;

function main(): void {
  const { values } = parseArgs({
    options: {
      mode: { type: "string" },
      toolsets: { type: "string" },
      http: { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      "tenant-header": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.version || values.help) {
    console.log(values.version ? VERSION : HELP);
    return;
  }

  const env = values.toolsets ? { ...process.env, LOTSE_TOOLSETS: values.toolsets } : process.env;
  const settings = loadSettings(env, { mode: values.mode ? parseMode(values.mode) : undefined });
  const ctx = new Context(settings);
  const profiles = [...settings.profiles.values()].map((p) => `${p.name} (${p.mode})`);
  console.error(`lotse ${VERSION}: profiles ${profiles.join(", ") || "none (set HCLOUD_TOKEN)"}`);

  const close = values.http
    ? startHttp(ctx, {
        port: Number(values.port ?? process.env.PORT ?? 3000),
        host: values.host ?? "127.0.0.1",
        token: process.env.LOTSE_HTTP_TOKEN,
        tenantHeader: values["tenant-header"] === true,
        allowedHosts: (process.env.LOTSE_ALLOWED_HOSTS ?? "").split(",").filter(Boolean),
      }).close
    : serveStdio(createServerFactory(ctx), {
        onerror: (error) => console.error("lotse:", error),
      }).close;

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => void Promise.resolve(close()).finally(() => process.exit(0)));
  }
}

try {
  main();
} catch (error) {
  console.error(`lotse: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
