import { HetznerApiError, HetznerClientError, type JsonSchema } from "@joerndyherrn/hetzner-sdk";
import { UserError } from "../context.js";
import { toText } from "../format.js";

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

// A type alias (not an interface) so it stays assignable to the SDK's index-signature result type.
export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type Args = Record<string, unknown>;

/** Transport-independent tool definition; server.ts registers these with the MCP SDK. */
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: ToolAnnotations;
  run(args: Args, signal?: AbortSignal): Promise<ToolOutput>;
}

/** Plain text, a structured object (rendered as JSON) or text plus structured data. */
export type ToolOutput = string | { text: string; data?: Record<string, unknown> } | object;

type Hints = Omit<ToolAnnotations, "title">;
export const READ_HINTS: Hints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
export const LOCAL_READ_HINTS: Hints = { ...READ_HINTS, openWorldHint: false };
export const WRITE_HINTS: Hints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

/** Builds a ToolDef with an object input schema and consistent annotations. */
export function tool(def: {
  name: string;
  title: string;
  description: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  hints?: Hints;
  run: ToolDef["run"];
}): ToolDef {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    inputSchema: {
      type: "object",
      properties: def.properties ?? {},
      ...(def.required?.length ? { required: def.required } : {}),
      additionalProperties: false,
    },
    annotations: { title: def.title, ...(def.hints ?? READ_HINTS) },
    run: def.run,
  };
}

export const profileParam: JsonSchema = {
  type: "string",
  description:
    "Profile (Hetzner project/account) to use, see hetzner_profiles. Defaults to the default profile.",
};

export const labelSelectorParam: JsonSchema = {
  type: "string",
  description: 'Hetzner label selector to limit resources, e.g. "env=prod" or "team=web,env!=dev".',
};

/** Accepts parameters as an object or as a JSON string (some clients stringify nested objects). */
export function objectArg(value: unknown, name: string): Args {
  if (value === undefined || value === null) return {};
  const parsed = typeof value === "string" && value.trim() ? JSON.parse(value) : value;
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UserError(`"${name}" must be an object`);
  }
  return parsed as Args;
}

export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
export const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export function describeError(error: unknown): string {
  if (error instanceof HetznerApiError) {
    const details = error.details ? ` Details: ${JSON.stringify(error.details)}` : "";
    const hint =
      error.status === 401
        ? " The credentials were rejected (revoked, expired or for another project). Create a new token in the Hetzner Console or use another profile (hetzner_profiles)."
        : "";
    return `Hetzner API error ${error.status} (${error.code}) in ${error.operationId}: ${error.message}.${details}${hint}`;
  }
  if (error instanceof UserError || error instanceof HetznerClientError) return error.message;
  if (error instanceof SyntaxError) return `Invalid JSON in arguments: ${error.message}`;
  return `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
}

/** Runs a tool and converts any outcome into an MCP tool result. Errors never escape. */
export async function execute(def: ToolDef, args: Args, signal?: AbortSignal): Promise<ToolResult> {
  try {
    const output = await def.run(args ?? {}, signal);
    if (typeof output === "string") return { content: [{ type: "text", text: toText(output) }] };
    if ("text" in output && typeof output.text === "string") {
      const { text, data } = output as { text: string; data?: Record<string, unknown> };
      return {
        content: [{ type: "text", text: toText(text) }],
        ...(data ? { structuredContent: data } : {}),
      };
    }
    return { content: [{ type: "text", text: toText(output) }] };
  } catch (error) {
    if (!(error instanceof UserError || error instanceof HetznerApiError)) {
      console.error(`hetzner-mcp: ${def.name} failed:`, error);
    }
    return { content: [{ type: "text", text: describeError(error) }], isError: true };
  }
}
