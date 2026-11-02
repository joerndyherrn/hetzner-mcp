/**
 * Read-only live check against the real Hetzner APIs with the profiles configured on this machine
 * (HCLOUD_TOKEN, hcloud CLI contexts, ~/.config/lotse/config.json). Prints summaries only.
 * Usage: pnpm build && pnpm live
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { root } from "./lib.ts";

const client = new Client({ name: "live", version: "1" }, { versionNegotiation: { mode: "auto" } });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "packages/mcp/dist/cli.js")],
    env: { ...process.env, LOTSE_MODE: "read-only", LOTSE_AUDIT_LOG: "off" },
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
  (text) => `${text.split("\n").length - 4} profile(s); ${line(text, /^lotse /)}`,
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
      name: "lotse-live-check",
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

await client.close();
console.log(failures ? `\n${failures} check(s) failed.` : "\nAll live checks passed (read-only).");
process.exit(failures ? 1 : 0);
