#!/usr/bin/env node
import { parseArgs } from "node:util";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadSettings, parseMode } from "./config.js";
import { Context } from "./context.js";
import { startHttp } from "./http.js";
import { createServerFactory } from "./server.js";
import { VERSION } from "./version.js";

const HELP = `hetzner-mcp ${VERSION}: MCP server for Hetzner Cloud, Storage Boxes and Robot (unofficial)

Usage: hetzner-mcp [options]

  --mode <mode>        read-only (default), read-write or full
  --toolsets <list>    also expose one tool per operation: servers,networking,storage,dns,robot,account|all
  --http               serve Streamable HTTP instead of stdio
  --port <port>        HTTP port (default 3000)
  --host <host>        HTTP bind address (default 127.0.0.1)
  --tenant-header      HTTP only: each request brings its own token in X-Hetzner-Token (read-only)
  -v, --version        print the version
  -h, --help           print this help

Credentials: HCLOUD_TOKEN, HETZNER_API_TOKEN, HETZNER_ROBOT_USER/HETZNER_ROBOT_PASSWORD,
hcloud CLI contexts or ~/.config/hetzner-mcp/config.json. See https://github.com/joerndyherrn/hetzner-mcp`;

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

  const env = values.toolsets
    ? { ...process.env, HETZNER_MCP_TOOLSETS: values.toolsets }
    : process.env;
  const settings = loadSettings(env, { mode: values.mode ? parseMode(values.mode) : undefined });
  const ctx = new Context(settings);
  const profiles = [...settings.profiles.values()].map((p) => `${p.name} (${p.mode})`);
  console.error(
    `hetzner-mcp ${VERSION}: profiles ${profiles.join(", ") || "none (set HCLOUD_TOKEN)"}`,
  );

  const close = values.http
    ? startHttp(ctx, {
        port: Number(values.port ?? process.env.PORT ?? 3000),
        host: values.host ?? "127.0.0.1",
        token: process.env.HETZNER_MCP_HTTP_TOKEN,
        tenantHeader: values["tenant-header"] === true,
        allowedHosts: (process.env.HETZNER_MCP_ALLOWED_HOSTS ?? "").split(",").filter(Boolean),
      }).close
    : serveStdio(createServerFactory(ctx), {
        onerror: (error) => console.error("hetzner-mcp:", error),
      }).close;

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => void Promise.resolve(close()).finally(() => process.exit(0)));
  }
}

try {
  main();
} catch (error) {
  console.error(`hetzner-mcp: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
