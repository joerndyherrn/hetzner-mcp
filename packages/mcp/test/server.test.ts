import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { fakeFetch } from "../../hetzner-sdk/test/helpers.js";
import { loadSettings, type Mode, type Settings } from "../src/config.js";
import { Context } from "../src/context.js";
import { createServerFactory } from "../src/server.js";
import { pricing, server as serverFixture, serverType } from "./fixtures.js";

const web = serverFixture("web", { id: 42, created: "2026-03-01T10:00:00+00:00" });

/** Minimal fake of the Hetzner Cloud API for the operations used below. */
const hetzner = () =>
  fakeFetch((req) => {
    if (req.headers.authorization === "Bearer bad") {
      return {
        status: 401,
        json: {
          error: { code: "unauthorized", message: "the token you have provided is invalid" },
        },
      };
    }
    const route = `${req.method} ${req.url.pathname}`;
    switch (route) {
      case "GET /v1/servers":
        return {
          json: {
            servers: [web],
            meta: { pagination: { page: 1, next_page: null, total_entries: 1 } },
          },
        };
      case "GET /v1/servers/42":
        return { json: { server: web } };
      case "GET /v1/pricing":
        return { json: { pricing } };
      case "GET /v1/server_types":
        return {
          json: {
            server_types: [serverType("cx23"), serverType("cx33")],
            meta: { pagination: { next_page: null } },
          },
        };
      case "POST /v1/servers/42/actions/change_type":
        return {
          status: 201,
          json: { action: { id: 7, command: "change_server_type", status: "running" } },
        };
      case "GET /v1/actions/7":
        return { json: { action: { id: 7, command: "change_server_type", status: "success" } } };
      case "GET /_resources/app/data/app/live_data_sb.json":
        return {
          json: {
            server: [
              {
                Id: 99,
                Hardware: {
                  CPU: { Name: "AMD Ryzen 5 3600" },
                  RAM: { Size: 64 },
                  Storage: { RealSize: 1024, Amount: 2 },
                },
                Prices: { monthly: { EUR: 39 } },
                Details: { Datacenter: { Name: "FSN1-DC1" } },
              },
            ],
          },
        };
      default:
        return { status: 404, json: { error: { code: "not_found", message: route } } };
    }
  });

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

async function connect(
  mode: Mode,
  extraEnv: Record<string, string> = {},
  adjust?: (settings: Settings) => void,
) {
  const api = hetzner();
  const settings = loadSettings(
    {
      HCLOUD_TOKEN: "test",
      HETZNER_MCP_HCLOUD_CONTEXTS: "false",
      HETZNER_MCP_AUDIT_LOG: "off",
      HETZNER_MCP_CONFIG: "/nonexistent",
      ...extraEnv,
    },
    { mode },
  );
  adjust?.(settings);
  const factory = createServerFactory(new Context(settings, api.fetch));
  const handler = createMcpHandler(() => factory());
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init)),
    }),
  );
  clients.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const first = result.content[0];
    return { ...result, text: first?.type === "text" ? first.text : "" };
  };
  return { client, api, call };
}

describe("MCP server", () => {
  it("offers only read tools in read-only mode, with annotations", async () => {
    const { client } = await connect("read-only");
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("hetzner_inventory");
    expect(names).toContain("hetzner_preflight");
    expect(names).not.toContain("hetzner_api_write");
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
  });

  it("adds the write tool and per-operation toolsets when allowed", async () => {
    const { client } = await connect("full", { HETZNER_MCP_TOOLSETS: "all" });
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("hetzner_api_write")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("delete_server")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("list_servers")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("robot_list_market_products")).toBeDefined();
    expect(tools.length).toBeGreaterThan(240);
    expect(tools.every((t) => t.name.length <= 64)).toBe(true);
  });

  it("reads through hetzner_api_read with field projection", async () => {
    const { call } = await connect("read-only");
    const result = await call("hetzner_api_read", {
      operation: "list_servers",
      fields: ["name", "status"],
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.text).servers).toEqual([{ name: "web", status: "running" }]);
  });

  it("explains errors instead of failing the protocol call", async () => {
    const { call } = await connect("read-only");
    const result = await call("hetzner_api_read", { operation: "get_server", params: { id: 1 } });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Hetzner API error 404/);
    const write = await call("hetzner_api_read", {
      operation: "delete_server",
      params: { id: 42 },
    });
    expect(write.text).toMatch(/changes state/);
  });

  it("plans, blocks by mode and then executes with a valid confirmation", async () => {
    const readOnly = await connect("read-only");
    const preview = await readOnly.call("hetzner_preflight", {
      operation: "change_server_type",
      params: { id: 42, server_type: "cx33", upgrade_disk: false },
    });
    expect(preview.text).toMatch(/needs mode "full"/);
    expect(preview.text).toMatch(/before the price change/);

    const full = await connect("full");
    const args = {
      operation: "change_server_type",
      params: { id: 42, server_type: "cx33", upgrade_disk: false },
    };
    const plan = await full.call("hetzner_api_write", args);
    expect(plan.isError).toBeFalsy();
    expect(plan.text).toMatch(/Nothing has been changed yet/);
    expect(plan.text).toMatch(/cx33 in fsn1: 5\.49 € net/);
    expect(full.api.calls.some((c) => c.method === "POST")).toBe(false);

    const token = (plan.structuredContent as { confirmation: string }).confirmation;
    const tampered = await full.call("hetzner_api_write", {
      ...args,
      params: { ...args.params, server_type: "cx23" },
      confirmation: token,
    });
    expect(tampered.isError).toBe(true);

    const done = await full.call("hetzner_api_write", { ...args, confirmation: token });
    expect(done.text).toMatch(
      /Executed change_server_type\. Actions: change_server_type → success/,
    );
    expect(full.api.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("serves prompts and resources", async () => {
    const { client } = await connect("read-only");
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual([
      "security-audit",
      "cost-review",
      "safe-server-setup",
    ]);
    const resource = await client.readResource({ uri: "hetzner-mcp://cloud-init/hardened" });
    const content = resource.contents[0];
    expect(content && "text" in content ? content.text : "").toMatch(/^#cloud-config/);
  });

  it("keeps listing other profiles when one token is rejected", async () => {
    const { call } = await connect("read-only", {}, (settings) => {
      settings.profiles.set("broken", {
        name: "broken",
        token: "bad",
        mode: "read-only",
        source: "test",
      });
    });
    const result = await call("hetzner_inventory", { all_profiles: true, kinds: ["servers"] });
    expect(result.isError).toBeFalsy();
    expect(result.text).toMatch(/## Profile default[\s\S]*\| web \|/);
    expect(result.text).toMatch(
      /## Profile broken\n\nNot available: Hetzner API error 401[\s\S]*credentials were rejected/,
    );
  });

  it("answers catalog questions without credentials", async () => {
    const { call } = await connect("read-only", { HCLOUD_TOKEN: "" });
    const search = await call("hetzner_api_search", { query: "rescue" });
    expect(search.text).toMatch(/enable_server_rescue/);
    expect(search.text).toMatch(/robot_activate_rescue/);
    const auction = await call("hetzner_auction_search", { max_price: 50 });
    expect(auction.text).toMatch(/1 of 1 offers match.*public hetzner\.com auction feed/s);
    expect(auction.text).toMatch(/AMD Ryzen 5 3600/);
    const missing = await call("hetzner_inventory");
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/No Hetzner credentials configured/);
  });
});
