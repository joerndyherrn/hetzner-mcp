import {
  type Action,
  type Api,
  type CatalogOperation,
  getCatalog,
  getOperation,
  type HetznerClient,
  type JsonSchema,
  type RequestArgs,
} from "@joerndyherrn/hetzner-sdk";
import { modeAllows } from "../config.js";
import { type Context, UserError } from "../context.js";
import { classify, type Risk, toolsetOf } from "../curation.js";
import { pickFields, table } from "../format.js";
import { redact, writeAudit } from "../safety.js";
import {
  type Args,
  LOCAL_READ_HINTS,
  objectArg,
  profileParam,
  READ_HINTS,
  str,
  type ToolDef,
  tool,
  WRITE_HINTS,
} from "./common.js";
import { preflight, renderPlan } from "./preflight.js";

const requireOperation = (id: unknown): CatalogOperation => {
  const op = typeof id === "string" ? getOperation(id.trim()) : undefined;
  if (!op)
    throw new UserError(`Unknown operation "${String(id)}". Use hetzner_api_search to find one.`);
  return op;
};

/** Maps flat tool arguments onto path, query and body according to the catalog. */
export function toRequestArgs(op: CatalogOperation, params: Args): RequestArgs {
  const where = new Map(op.params.map((p) => [p.name, p.in]));
  const parts = { path: {} as Args, query: {} as Args, body: {} as Args };
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || (key === "body" && op.body?.mode === "nested")) continue;
    const location = where.get(key);
    if (!location) {
      throw new UserError(
        `Unknown parameter "${key}" for ${op.id}. Valid: ${[...where.keys()].join(", ") || "none"}.`,
      );
    }
    parts[location][key] = value;
  }
  const missing = op.params
    .filter((p) => p.required && params[p.name] === undefined)
    .map((p) => p.name);
  if (op.body?.mode === "nested" && op.body.required && params.body === undefined)
    missing.push("body");
  if (missing.length) {
    throw new UserError(`Missing required parameter(s) for ${op.id}: ${missing.join(", ")}.`);
  }
  const hasBody = Object.keys(parts.body).length > 0 || op.body?.required;
  const body = op.body?.mode === "nested" ? params.body : hasBody ? parts.body : undefined;
  return { path: parts.path, query: parts.query, body };
}

const SYNONYMS: Record<string, string[]> = {
  dns: ["zone", "rrset"],
  record: ["rrset"],
  records: ["rrset"],
  snapshot: ["image"],
  auction: ["market"],
  serverbörse: ["market"],
  dedicated: ["robot"],
  price: ["pricing"],
  cost: ["pricing"],
  vm: ["server"],
  ip: ["ip", "primary", "floating"],
};

/** Ranks catalog operations by keyword relevance. */
export function searchOperations(query: string, filter: { api?: string; risk?: string } = {}) {
  const terms = query
    .toLowerCase()
    .split(/[\s,_/-]+/)
    .filter(Boolean);
  return getCatalog()
    .operations.filter((op) => !filter.api || op.api === filter.api)
    .filter((op) => !filter.risk || classify(op).risk === filter.risk)
    .map((op) => {
      const fields = [op.id, op.summary, op.tag, op.path].map((f) => f.toLowerCase());
      const description = (op.description ?? "").toLowerCase();
      const weigh = (variants: string[]) => {
        const hit = (text: string) => variants.some((v) => text.includes(v));
        return (
          (hit(fields[0]!) ? 3 : 0) +
          (hit(fields[1]!) ? 2 : 0) +
          (hit(fields[2]!) ? 2 : 0) +
          (hit(fields[3]!) ? 1 : 0) +
          (hit(description) ? 0.5 : 0)
        );
      };
      let score = 0;
      let matched = 0;
      for (const term of terms) {
        // Literal hits outrank synonym hits ("records" beats "rrset").
        const termScore = Math.max(weigh([term]), 0.6 * weigh(SYNONYMS[term] ?? []));
        if (termScore) matched++;
        score += termScore;
      }
      return { op, score: score - (op.deprecated ? 2 : 0), matched };
    })
    .filter((r) => r.matched > 0)
    .sort((a, b) => b.matched - a.matched || b.score - a.score)
    .map((r) => r.op);
}

/** Executes a read-only operation; secrets are redacted and fields optionally projected. */
async function executeRead(
  ctx: Context,
  op: CatalogOperation,
  params: Args,
  opts: { profile?: string; fields?: string[]; allPages?: boolean; signal?: AbortSignal },
): Promise<unknown> {
  if (classify(op).risk !== "read") {
    throw new UserError(
      `${op.id} changes state. Use hetzner_api_write (or the ${op.id} tool) instead.`,
    );
  }
  const { client } = ctx.clientFor(opts.profile, op.api);
  const args = toRequestArgs(op, params);
  const paged = opts.allPages && op.params.some((p) => p.name === "page");
  const data = paged
    ? await client.paginate(op.id, args, { maxItems: 500, signal: opts.signal })
    : await client.request(op.id, args, { signal: opts.signal });
  return pickFields(redact(data, ctx.settings.revealSecrets), opts.fields);
}

/** Waits for the async actions a write returned (Cloud and Storage Box APIs). */
async function settleActions(
  client: HetznerClient,
  api: Api,
  result: unknown,
  signal?: AbortSignal,
) {
  const record = (result ?? {}) as { action?: Action; actions?: Action[] };
  const actions = [record.action, ...(record.actions ?? [])].filter(
    (a): a is Action => typeof a?.id === "number" && typeof a.status === "string",
  );
  return Promise.all(
    actions.map((a) =>
      a.status === "running" ? client.waitForAction(api, a.id, { timeoutMs: 90_000, signal }) : a,
    ),
  );
}

const labelsOf = (selector: string): Record<string, string> =>
  Object.fromEntries(
    selector
      .split(",")
      .map((term) => term.trim().match(/^([\w./-]+)\s*==?\s*([\w./-]+)$/))
      .filter((m): m is RegExpMatchArray => m !== null)
      .map((m) => [m[1]!, m[2]!]),
  );

/**
 * Two-step write: without `confirmation` it returns the preflight plan and a token bound to
 * profile, operation and arguments; with a valid token it executes, waits for actions and audits.
 */
async function executeWrite(
  ctx: Context,
  op: CatalogOperation,
  params: Args,
  opts: { profile?: string; confirmation?: string; toolName: string; signal?: AbortSignal },
) {
  if (classify(op).risk === "read") {
    throw new UserError(`${op.id} only reads. Use hetzner_api_read instead.`);
  }
  const { profile, client } = ctx.clientFor(opts.profile, op.api);
  let args = params;
  if (
    profile.writeLabelSelector &&
    op.id.startsWith("create_") &&
    op.params.some((p) => p.name === "labels")
  ) {
    args = {
      ...params,
      labels: { ...objectArg(params.labels, "labels"), ...labelsOf(profile.writeLabelSelector) },
    };
  }
  const requestArgs = toRequestArgs(op, args);
  const plan = await preflight(profile, client, op, args, opts.signal);
  const text = renderPlan(plan, args);
  if (plan.blockers.length)
    return { text: `${text}\n\nNot executed.`, data: { plan, executed: false } };

  const subject = { profile: profile.name, operation: op.id, args };
  if (!opts.confirmation) {
    const confirmation = ctx.confirmations.issue(subject);
    return {
      text:
        `${text}\n\nNothing has been changed yet. Show this plan to the user. If they agree, call ${opts.toolName} ` +
        `again with exactly the same arguments plus confirmation="${confirmation}" (valid for 10 minutes).`,
      data: { plan, executed: false, confirmation },
    };
  }
  const state = ctx.confirmations.verify(opts.confirmation, subject);
  if (state !== "valid") {
    throw new UserError(
      state === "expired"
        ? "The confirmation expired. Call again without confirmation to get a new plan."
        : "The confirmation does not match these arguments or this profile. Request a new plan.",
    );
  }

  const audit = {
    time: new Date().toISOString(),
    profile: profile.name,
    operation: op.id,
    risk: plan.risk,
  };
  const loggedArgs = redact(args);
  try {
    const result = await client.request(op.id, requestArgs, { signal: opts.signal });
    const actions = await settleActions(client, op.api, result, opts.signal);
    const failed = actions.filter((a) => a.status === "error");
    await writeAudit(ctx.settings.auditLog, {
      ...audit,
      args: loggedArgs,
      outcome: failed.length ? "error" : "success",
      detail: failed.map((a) => a.error?.message).join("; ") || undefined,
    });
    const output = redact(result, ctx.settings.revealSecrets);
    const summary = actions.length
      ? `Actions: ${actions.map((a) => `${a.command} → ${"timedOut" in a && a.timedOut ? "still running" : a.status}`).join(", ")}`
      : "Done.";
    return {
      text: `Executed ${op.id}. ${summary}\n${JSON.stringify(output)}`,
      data: { executed: true, result: output as Record<string, unknown>, actions },
    };
  } catch (error) {
    await writeAudit(ctx.settings.auditLog, {
      ...audit,
      args: loggedArgs,
      outcome: "error",
      detail: (error as Error).message,
    });
    throw error;
  }
}

const hintsFor = (risk: Risk) =>
  risk === "read"
    ? READ_HINTS
    : { ...WRITE_HINTS, destructiveHint: risk === "destructive", idempotentHint: false };

const fieldsParam: JsonSchema = {
  type: "array",
  items: { type: "string" },
  description:
    'Only return these fields of each resource (dotted paths, e.g. ["id","name","public_net.ipv4.ip"]).',
};

const confirmationParam: JsonSchema = {
  type: "string",
  description:
    "Confirmation token from the plan returned by the previous call with the same arguments.",
};

/** Catalog-driven tools: search, describe, read, write. */
export function apiTools(ctx: Context): ToolDef[] {
  const tools: ToolDef[] = [
    tool({
      name: "hetzner_api_search",
      title: "Search Hetzner API operations",
      description:
        "Finds operations of the Hetzner Cloud, Storage Box and Robot APIs by keywords (e.g. 'firewall rules', 'dns record', 'rescue'). Returns operation ids for hetzner_api_describe, hetzner_api_read and hetzner_api_write. Works without credentials.",
      properties: {
        query: { type: "string", description: "Keywords" },
        api: {
          type: "string",
          enum: ["cloud", "hetzner", "robot"],
          description: "Limit to one API",
        },
        risk: { type: "string", enum: ["read", "write", "destructive"] },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 15 },
      },
      required: ["query"],
      hints: LOCAL_READ_HINTS,
      run: async (args) => {
        const results = searchOperations(String(args.query ?? ""), {
          api: str(args.api),
          risk: str(args.risk),
        }).slice(0, Number(args.limit ?? 15));
        if (!results.length) return "No matching operations. Try broader keywords.";
        return table(
          ["operation", "api", "request", "risk", "summary"],
          results.map((op) => [
            op.id,
            op.api,
            `${op.method} ${op.path}`,
            classify(op).risk,
            op.summary,
          ]),
        );
      },
    }),
    tool({
      name: "hetzner_api_describe",
      title: "Describe a Hetzner API operation",
      description:
        "Returns description, risk class and the JSON Schema of the parameters of one operation. Works without credentials.",
      properties: {
        operation: { type: "string", description: "Operation id, e.g. create_server" },
      },
      required: ["operation"],
      hints: LOCAL_READ_HINTS,
      run: async (args) => {
        const op = requireOperation(args.operation);
        return { ...op, ...classify(op), toolset: toolsetOf(op) };
      },
    }),
    tool({
      name: "hetzner_api_read",
      title: "Run a read-only Hetzner API operation",
      description:
        'Executes any read-only operation by id (list_*, get_*, robot_list_*, ...). Pass parameters as an object, e.g. {"label_selector":"env=prod"}. Use fields to keep results small.',
      properties: {
        operation: { type: "string", description: "Operation id from hetzner_api_search" },
        params: {
          type: "object",
          description: "Path, query parameters as named in hetzner_api_describe",
        },
        fields: fieldsParam,
        all_pages: { type: "boolean", description: "Fetch all pages of a list (max 500 items)" },
        profile: profileParam,
      },
      required: ["operation"],
      run: (args, signal) =>
        executeRead(ctx, requireOperation(args.operation), objectArg(args.params, "params"), {
          profile: str(args.profile),
          fields: args.fields as string[] | undefined,
          allPages: args.all_pages === true,
          signal,
        }) as Promise<object>,
    }),
    tool({
      name: "hetzner_preflight",
      title: "Check a planned change (what-if)",
      description:
        "Evaluates a planned state-changing operation without executing it: monthly costs, whether the server type is orderable at the location, protection flags, documented consequences, loss of legacy prices after the 2026 price changes, and whether the configured mode allows it.",
      properties: {
        operation: {
          type: "string",
          description: "Operation id, e.g. create_server or change_server_type",
        },
        params: { type: "object", description: "Parameters as for hetzner_api_write" },
        profile: profileParam,
      },
      required: ["operation"],
      run: async (args, signal) => {
        const op = requireOperation(args.operation);
        const params = objectArg(args.params, "params");
        const { profile, client } = ctx.clientFor(str(args.profile), op.api);
        toRequestArgs(op, params);
        const plan = await preflight(profile, client, op, params, signal);
        return { text: renderPlan(plan, params), data: { plan } };
      },
    }),
  ];

  if (ctx.canWrite) {
    tools.push(
      tool({
        name: "hetzner_api_write",
        title: "Change Hetzner resources (with plan and confirmation)",
        description:
          "Executes a state-changing operation in two steps. Step 1 (without confirmation) returns a plan: costs, orderability, protection, consequences and blockers; nothing is changed. Step 2 repeats the call with the confirmation token from the plan. Always show the plan to the user before confirming.",
        properties: {
          operation: { type: "string", description: "Operation id, e.g. create_server" },
          params: { type: "object", description: "Parameters as named in hetzner_api_describe" },
          confirmation: confirmationParam,
          profile: profileParam,
        },
        required: ["operation"],
        hints: hintsFor("destructive"),
        run: (args, signal) =>
          executeWrite(ctx, requireOperation(args.operation), objectArg(args.params, "params"), {
            profile: str(args.profile),
            confirmation: str(args.confirmation),
            toolName: "hetzner_api_write",
            signal,
          }),
      }),
    );
  }

  return [...tools, ...toolsetTools(ctx)];
}

/** Optional one-tool-per-operation mode for the toolsets enabled via HETZNER_MCP_TOOLSETS. */
function toolsetTools(ctx: Context): ToolDef[] {
  const enabled = new Set(ctx.settings.toolsets);
  if (!enabled.size) return [];
  return getCatalog()
    .operations.filter((op) => enabled.has(toolsetOf(op)) && !op.deprecated)
    .filter((op) => modeAllows(ctx.maxMode, classify(op).risk))
    .map((op) => {
      const { risk, billable } = classify(op);
      const schema = op.inputSchema as {
        properties: Record<string, JsonSchema>;
        required?: string[];
      };
      const extra: Record<string, JsonSchema> =
        risk === "read"
          ? { fields: fieldsParam, profile: profileParam }
          : { confirmation: confirmationParam, profile: profileParam };
      const note =
        risk === "read"
          ? ""
          : ` [${risk}${billable ? ", billable" : ""}: first call returns a plan and a confirmation token]`;
      return {
        name: op.id,
        title: op.summary,
        description: `${op.summary}.${note} ${op.description ?? ""}`.slice(0, 1024),
        inputSchema: { ...op.inputSchema, properties: { ...schema.properties, ...extra } },
        annotations: { title: op.summary, ...hintsFor(risk) },
        run: (args: Args, signal?: AbortSignal) => {
          const { profile, fields, confirmation, ...params } = args;
          return risk === "read"
            ? (executeRead(ctx, op, params, {
                profile: str(profile),
                fields: fields as string[] | undefined,
                signal,
              }) as Promise<object>)
            : executeWrite(ctx, op, params, {
                profile: str(profile),
                confirmation: str(confirmation),
                toolName: op.id,
                signal,
              });
        },
      } satisfies ToolDef;
    });
}
