/**
 * Starts the built server as a real process over stdio and over HTTP and checks that a client can
 * discover and call tools. Needs no Hetzner credentials. Usage: pnpm build && pnpm smoke
 */
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { root } from "./lib.ts";

const cli = resolve(root, "packages/mcp/dist/cli.js");
const env = {
  ...process.env,
  HETZNER_MCP_HCLOUD_CONTEXTS: "false",
  HCLOUD_TOKEN: "",
  HETZNER_MCP_AUDIT_LOG: "off",
};

async function check(label: string, client: Client): Promise<void> {
  const { tools } = await client.listTools();
  const result = await client.callTool({
    name: "hetzner_api_search",
    arguments: { query: "firewall" },
  });
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  if (!tools.some((t) => t.name === "hetzner_audit") || !text.includes("set_firewall_rules")) {
    throw new Error(`${label}: unexpected response`);
  }
  console.log(
    `${label}: ${tools.length} tools, search ok (protocol era ${client.getProtocolEra()})`,
  );
  await client.close();
}

// "auto" negotiates the 2026-07-28 protocol; "legacy" is the 2025 initialize handshake.
const eras = ["auto", "legacy"] as const;
const client = (mode: (typeof eras)[number]) =>
  new Client({ name: "smoke", version: "1" }, { versionNegotiation: { mode } });

for (const mode of eras) {
  const stdio = client(mode);
  await stdio.connect(
    new StdioClientTransport({ command: process.execPath, args: [cli], env, stderr: "ignore" }),
  );
  await check(`stdio/${mode}`, stdio);
}

/** Runs `body` against a freshly started HTTP server. */
async function withHttp(args: string[], body: (url: URL) => Promise<void>): Promise<void> {
  const port = 39_000 + Math.floor(Math.random() * 1000);
  const server = spawn(process.execPath, [cli, "--http", "--port", String(port), ...args], {
    env,
    stdio: "ignore",
  });
  try {
    for (let i = 0; i < 50; i++) {
      const up = await fetch(`http://127.0.0.1:${port}/healthz`).then(
        (r) => r.ok,
        () => false,
      );
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await body(new URL(`http://127.0.0.1:${port}/mcp`));
  } finally {
    server.kill();
  }
}

await withHttp([], async (url) => {
  for (const mode of eras) {
    const http = client(mode);
    await http.connect(new StreamableHTTPClientTransport(url));
    await check(`http/${mode}`, http);
  }
});

await withHttp(["--tenant-header"], async (url) => {
  const anonymous = await fetch(url, { method: "POST", body: "{}" });
  if (anonymous.status !== 401)
    throw new Error(`tenant mode: expected 401, got ${anonymous.status}`);
  const tenant = client("auto");
  const requestInit = { headers: { "x-hetzner-token": "dummy-token" } };
  await tenant.connect(new StreamableHTTPClientTransport(url, { requestInit }));
  await check("http/tenant", tenant);
});
