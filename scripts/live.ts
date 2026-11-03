/**
 * Live check against the real Hetzner APIs with the profiles configured on this machine
 * (HCLOUD_TOKEN, hcloud CLI contexts, ~/.config/hetzner-mcp/config.json). Prints summaries only.
 * Usage: pnpm build && pnpm live            read-only checks
 *        pnpm live --write                  additionally creates and deletes a free placement group
 */
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { root } from "./lib.ts";

const write = process.argv.includes("--write");
const auditLog = join(tmpdir(), `hetzner-mcp-live-audit-${process.pid}.jsonl`);
const client = new Client({ name: "live", version: "1" }, { versionNegotiation: { mode: "auto" } });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "packages/mcp/dist/cli.js")],
    env: {
      ...process.env,
      HETZNER_MCP_MODE: write ? "full" : "read-only",
      HETZNER_MCP_AUDIT_LOG: write ? auditLog : "off",
    },
    stderr: "ignore",
  }),
);

type Data = Record<string, unknown>;
let failures = 0;

/** Calls a tool and prints one summary line; `optional` failures are reported but not counted. */
async function step(
  name: string,
  args: Data,
  summarize: (text: string, data: Data | undefined) => string,
  optional = false,
): Promise<void> {
  const result = await client.callTool({ name, arguments: args });
  const first = result.content[0];
  const text = first?.type === "text" ? first.text : "";
  if (result.isError) {
    if (!optional) failures++;
    console.log(`${optional ? "!" : "✗"} ${name}: ${text.split("\n")[0]}`);
    return;
  }
  console.log(`✓ ${name}: ${summarize(text, result.structuredContent as Data | undefined)}`);
}

const firstLine = (text: string) => text.split("\n")[0] ?? "";
const line = (text: string, pattern: RegExp) => text.split("\n").find((l) => pattern.test(l)) ?? "";

await step(
  "hetzner_profiles",
  {},
  (text) => `${text.split("\n").length - 4} profile(s); ${line(text, /^hetzner-mcp /)}`,
);
await step("hetzner_inventory", { all_profiles: true }, (text, data) => {
  const notes = text.split("\n").filter((l) => l.startsWith("Note:"));
  return `${JSON.stringify(data?.counts)}${notes.length ? ` | ${notes.join(" | ")}` : ""}`;
});
await step(
  "hetzner_costs",
  {},
  (text) => `${firstLine(text)} ${line(text, /^(Possible savings|No idle)/)}`,
);
await step("hetzner_audit", {}, firstLine);
await step("hetzner_server_types", { location: "fsn1", limit: 3 }, (text, data) => {
  const offers = (data?.offers as { name: string; monthlyNet: number }[] | undefined) ?? [];
  return `${line(text, /matching offers/)} Cheapest: ${offers.map((o) => `${o.name} ${o.monthlyNet.toFixed(2)} €`).join(", ")}`;
});
await step(
  "hetzner_preflight",
  {
    operation: "create_server",
    params: {
      name: "hetzner-mcp-live-check",
      server_type: "cx23",
      image: "ubuntu-24.04",
      location: "fsn1",
    },
  },
  (text) =>
    text
      .split("\n")
      .filter((l) => l.startsWith("- ") || l.startsWith("Risk"))
      .join(" / "),
);
await step("hetzner_api_read", { operation: "list_locations", fields: ["name"] }, (text) => {
  const locations = (JSON.parse(text) as { locations: { name: string }[] }).locations;
  return `${locations.length} locations: ${locations.map((l) => l.name).join(", ")}`;
});
await step(
  "hetzner_api_read",
  { operation: "list_storage_boxes", fields: ["name"] },
  (text) =>
    `${(JSON.parse(text) as { storage_boxes: unknown[] }).storage_boxes.length} Storage Box(es) via api.hetzner.com`,
  true,
);
await step("hetzner_auction_search", { limit: 1 }, firstLine);
await step("hetzner_docs_search", { query: "backups", limit: 1 }, firstLine);

const textOf = (result: Awaited<ReturnType<typeof client.callTool>>) => {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
};

/** Runs a write through plan → confirmation token → execution, like a model would. */
async function confirmedWrite(operation: string, params: Data): Promise<Data> {
  const plan = await client.callTool({
    name: "hetzner_api_write",
    arguments: { operation, params },
  });
  const confirmation = (plan.structuredContent as { confirmation?: string } | undefined)
    ?.confirmation;
  if (plan.isError || !confirmation) throw new Error(`${operation} plan: ${textOf(plan)}`);
  const done = await client.callTool({
    name: "hetzner_api_write",
    arguments: { operation, params, confirmation },
  });
  if (done.isError) throw new Error(`${operation}: ${textOf(done)}`);
  return done.structuredContent as Data;
}

if (write) {
  let id: number | undefined;
  try {
    const created = await confirmedWrite("create_placement_group", {
      name: `hetzner-mcp-live-test-${Date.now()}`,
      type: "spread",
      labels: { purpose: "hetzner-mcp-live-test" },
    });
    id = (created.result as { placement_group: { id: number } }).placement_group.id;
    console.log(`✓ create_placement_group via plan + confirmation: id ${id}`);
    const read = await client.callTool({
      name: "hetzner_api_read",
      arguments: { operation: "get_placement_group", params: { id } },
    });
    if (read.isError) throw new Error(`get_placement_group: ${textOf(read)}`);
    console.log("✓ get_placement_group: found");
    await confirmedWrite("delete_placement_group", { id });
    const deletedId = id;
    id = undefined;
    const gone = await client.callTool({
      name: "hetzner_api_read",
      arguments: { operation: "get_placement_group", params: { id: deletedId } },
    });
    if (!gone.isError || !/404/.test(textOf(gone))) throw new Error("placement group still exists");
    console.log("✓ delete_placement_group via plan + confirmation: gone (404)");
    const entries = readFileSync(auditLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const ok = entries.length === 2 && entries.every((e) => e.outcome === "success");
    if (!ok) throw new Error(`unexpected audit log: ${JSON.stringify(entries)}`);
    console.log(`✓ audit log: ${entries.map((e) => `${e.operation}=${e.outcome}`).join(", ")}`);
  } catch (error) {
    failures++;
    console.log(`✗ write check: ${(error as Error).message}`);
    if (id !== undefined) {
      console.log(`! Clean up manually: hcloud placement-group delete ${id}`);
    }
  } finally {
    rmSync(auditLog, { force: true });
  }
}

await client.close();
const scope = write ? "read and write" : "read-only";
console.log(failures ? `\n${failures} check(s) failed.` : `\nAll live checks passed (${scope}).`);
process.exit(failures ? 1 : 0);
