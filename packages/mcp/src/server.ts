import { fromJsonSchema, type JsonSchemaType, McpServer } from "@modelcontextprotocol/server";
import type { Context } from "./context.js";
import { INSTRUCTIONS, PROMPTS, RESOURCES } from "./guidance.js";
import { apiTools } from "./tools/api.js";
import { auctionTools } from "./tools/auction.js";
import { auditTools } from "./tools/audit.js";
import { type Args, execute, type ToolDef } from "./tools/common.js";
import { costTools } from "./tools/costs.js";
import { docsTools } from "./tools/docs.js";
import { inventoryTools } from "./tools/inventory.js";
import { serverTypeTools } from "./tools/server-types.js";
import { NAME, VERSION } from "./version.js";

/** All tools for a context, in a stable order (the specialised tools first). */
export function buildTools(ctx: Context): ToolDef[] {
  return [
    ...inventoryTools(ctx),
    ...costTools(ctx),
    ...auditTools(ctx),
    ...serverTypeTools(ctx),
    ...auctionTools(ctx),
    ...docsTools(ctx),
    ...apiTools(ctx),
  ];
}

/**
 * Compiles all schemas once and returns a cheap factory for McpServer instances (stdio uses one,
 * HTTP creates one per request).
 */
export function createServerFactory(ctx: Context): () => McpServer {
  const tools = buildTools(ctx).map((def) => ({
    def,
    input: fromJsonSchema<Args>(def.inputSchema as JsonSchemaType),
  }));
  const prompts = PROMPTS.map((prompt) => ({
    prompt,
    args: fromJsonSchema<Record<string, string | undefined>>({
      type: "object",
      properties: Object.fromEntries(
        prompt.arguments.map((a) => [a.name, { type: "string", description: a.description }]),
      ),
      required: prompt.arguments.filter((a) => a.required).map((a) => a.name),
    }),
  }));

  return () => {
    const server = new McpServer(
      {
        name: NAME,
        version: VERSION,
        title: "Hetzner MCP (Community)",
        description:
          "Safe, cost-aware access to Hetzner Cloud, Storage Boxes and Robot (unofficial).",
        websiteUrl: "https://github.com/joerndyherrn/hetzner-mcp",
      },
      { instructions: INSTRUCTIONS },
    );
    for (const { def, input } of tools) {
      server.registerTool(
        def.name,
        {
          title: def.title,
          description: def.description,
          inputSchema: input,
          annotations: def.annotations,
        },
        (args, call) => execute(def, args, call.mcpReq.signal),
      );
    }
    for (const { prompt, args } of prompts) {
      server.registerPrompt(
        prompt.name,
        { title: prompt.title, description: prompt.description, argsSchema: args },
        (values) => ({
          messages: [{ role: "user", content: { type: "text", text: prompt.render(values) } }],
        }),
      );
    }
    for (const resource of RESOURCES) {
      server.registerResource(
        resource.name,
        resource.uri,
        { title: resource.title, description: resource.description, mimeType: resource.mimeType },
        async (uri) => ({
          contents: [{ uri: uri.href, mimeType: resource.mimeType, text: resource.text }],
        }),
      );
    }
    return server;
  };
}
