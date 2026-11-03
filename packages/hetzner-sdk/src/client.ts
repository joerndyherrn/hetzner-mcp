import { type Api, type CatalogOperation, getCatalog, getOperation } from "./catalog.js";
import { HetznerApiError, HetznerClientError } from "./errors.js";
import type { CallArgs, CallResult, OperationId } from "./types.js";

export interface RobotCredentials {
  user: string;
  password: string;
}

export interface HetznerClientOptions {
  /** API token of a Hetzner Console project (Cloud API). */
  token?: string;
  /** Token for api.hetzner.com (Storage Boxes). Defaults to `token`. */
  hetznerToken?: string;
  /** Robot webservice user (dedicated servers, server auction). */
  robot?: RobotCredentials;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
  baseUrls?: Partial<Record<Api, string>>;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
  /** Maximum time to wait for a rate-limit reset before retrying once. Default 15 s. */
  maxRetryWaitMs?: number;
}

/** Untyped request arguments, used by generic callers such as the MCP server. */
export interface RequestArgs {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** Unix timestamp (seconds) when the budget is fully restored. */
  reset?: number;
}

export interface Action {
  id: number;
  command: string;
  status: "running" | "success" | "error";
  progress: number;
  started: string;
  finished: string | null;
  error: { code: string; message: string } | null;
  resources: { id: number; type: string }[];
}

export interface Page<T> {
  items: T[];
  total?: number;
  truncated: boolean;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const scalar = (value: unknown): string =>
  typeof value === "object" ? JSON.stringify(value) : String(value);

/** PHP-style form encoding used by the Robot webservice (`key[]=a`, `key[sub]=b`). */
function appendForm(form: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const isObject = item !== null && typeof item === "object";
      const name = isObject ? `${key}[${index}]` : key.endsWith("[]") ? key : `${key}[]`;
      appendForm(form, name, item);
    });
  } else if (typeof value === "object") {
    for (const [sub, item] of Object.entries(value)) appendForm(form, `${key}[${sub}]`, item);
  } else {
    form.append(key, String(value));
  }
}

function encodeForm(body: unknown): string {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    appendForm(form, key, value);
  }
  return form.toString();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Client for all Hetzner APIs, driven by the generated operation catalog. */
export class HetznerClient {
  readonly rateLimits: Partial<Record<Api, RateLimitInfo>> = {};
  readonly #options: HetznerClientOptions;
  /** Robot blocks the caller's IP for 10 minutes after 3 failed logins, so stop after the first. */
  #robotRejected = false;

  constructor(options: HetznerClientOptions = {}) {
    this.#options = options;
  }

  hasCredentials(api: Api): boolean {
    const { token, hetznerToken, robot } = this.#options;
    if (api === "robot") return robot !== undefined;
    return Boolean(api === "hetzner" ? (hetznerToken ?? token) : token);
  }

  /** Typed call by operationId, e.g. `call("get_server", { path: { id: 42 } })`. */
  call<O extends OperationId>(
    id: O,
    args?: CallArgs<O>,
    options?: RequestOptions,
  ): Promise<CallResult<O>> {
    return this.request(id, args as RequestArgs, options) as Promise<CallResult<O>>;
  }

  async request(
    id: string,
    args: RequestArgs = {},
    options: RequestOptions = {},
  ): Promise<unknown> {
    const op = getOperation(id);
    if (!op) throw new HetznerClientError(`Unknown operation: ${id}`);
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": this.#options.userAgent ?? "joerndyherrn-hetzner-sdk",
      authorization: this.#authorization(op.api),
    };
    let body: string | undefined;
    if (args.body !== undefined && op.body) {
      headers["content-type"] = op.body.contentType;
      body = op.body.contentType.includes("form-urlencoded")
        ? encodeForm(args.body)
        : JSON.stringify(args.body);
    }
    const url = this.#url(op, args);
    const doFetch = this.#options.fetch ?? globalThis.fetch;

    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 30_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await doFetch(url, { method: op.method, headers, body, signal });
      this.#trackRateLimit(op.api, response.headers);
      if (response.status === 429 && attempt === 0) {
        const wait = this.#retryDelay(op.api);
        if (wait !== undefined) {
          await sleep(wait, options.signal);
          continue;
        }
      }
      return this.#parse(op, response);
    }
  }

  /** Fetches all pages of a list operation (up to `maxItems`). */
  async paginate<T = unknown>(
    id: string,
    args: RequestArgs = {},
    { maxItems = 1000, signal }: { maxItems?: number; signal?: AbortSignal } = {},
  ): Promise<Page<T>> {
    const op = getOperation(id);
    const paged = op?.params.some((p) => p.name === "page") ?? false;
    // Robot answers an empty list with 404 instead of [].
    const emptyIsNotFound = op?.api === "robot" && !op.params.some((p) => p.in === "path");
    const items: T[] = [];
    for (let page = 1; ; ) {
      const query = paged ? { ...args.query, page, per_page: 50 } : args.query;
      const data = await this.request(id, { ...args, query }, { signal }).catch(
        (error: unknown) => {
          if (emptyIsNotFound && error instanceof HetznerApiError && error.status === 404)
            return [];
          throw error;
        },
      );
      if (Array.isArray(data)) return { items: data as T[], total: data.length, truncated: false };
      const record = (data ?? {}) as Record<string, unknown>;
      const key = Object.keys(record).find((k) => k !== "meta" && Array.isArray(record[k]));
      if (!key) throw new HetznerClientError(`${id} is not a list operation`);
      items.push(...(record[key] as T[]));
      const pagination = (record.meta as { pagination?: Record<string, number | null> } | undefined)
        ?.pagination;
      const next = pagination?.next_page;
      if (!paged || !next || items.length >= maxItems) {
        return {
          items: items.slice(0, maxItems),
          total: pagination?.total_entries ?? items.length,
          truncated: Boolean(next) || items.length > maxItems,
        };
      }
      page = next;
    }
  }

  /** Polls an async action until it finished or `timeoutMs` elapsed. */
  async waitForAction(
    api: Api,
    actionId: number,
    { timeoutMs = 120_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Action & { timedOut?: boolean }> {
    const id = api === "hetzner" ? "get_storage_boxes_action" : "get_action";
    const deadline = Date.now() + timeoutMs;
    for (let delay = 500; ; delay = Math.min(delay * 2, 5000)) {
      const { action } = (await this.request(id, { path: { id: actionId } }, { signal })) as {
        action: Action;
      };
      if (action.status !== "running") return action;
      if (Date.now() + delay > deadline) return { ...action, timedOut: true };
      await sleep(delay, signal);
    }
  }

  #authorization(api: Api): string {
    const { token, hetznerToken, robot } = this.#options;
    if (api === "robot") {
      if (!robot) throw new HetznerClientError("No Robot webservice credentials configured");
      if (this.#robotRejected) {
        throw new HetznerClientError(
          "Robot rejected the webservice credentials. Further attempts are blocked because Hetzner bans the IP for 10 minutes after 3 failed logins. Fix the credentials and restart.",
        );
      }
      return `Basic ${Buffer.from(`${robot.user}:${robot.password}`).toString("base64")}`;
    }
    const bearer = api === "hetzner" ? (hetznerToken ?? token) : token;
    if (!bearer) throw new HetznerClientError(`No API token configured for the ${api} API`);
    return `Bearer ${bearer}`;
  }

  #url(op: CatalogOperation, args: RequestArgs): string {
    const base = this.#options.baseUrls?.[op.api] ?? getCatalog().specs[op.api]?.baseUrl;
    if (!base) throw new HetznerClientError(`No base URL known for the ${op.api} API`);
    const path = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = args.path?.[name];
      if (value === undefined || value === null || value === "") {
        throw new HetznerClientError(`${op.id}: missing path parameter "${name}"`);
      }
      return encodeURIComponent(scalar(value));
    });
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(args.query ?? {})) {
      if (value === undefined || value === null) continue;
      for (const item of Array.isArray(value) ? value : [value]) query.append(key, scalar(item));
    }
    const search = query.size ? `?${query}` : "";
    return `${base}${path}${search}`;
  }

  #trackRateLimit(api: Api, headers: Headers): void {
    const read = (name: string) => {
      const value = headers.get(name);
      return value === null ? undefined : Number(value);
    };
    const limit = read("ratelimit-limit");
    if (limit === undefined) return;
    this.rateLimits[api] = {
      limit,
      remaining: read("ratelimit-remaining"),
      reset: read("ratelimit-reset"),
    };
  }

  #retryDelay(api: Api): number | undefined {
    const reset = this.rateLimits[api]?.reset;
    const wait = reset ? reset * 1000 - Date.now() + 250 : 2000;
    return wait <= (this.#options.maxRetryWaitMs ?? 15_000) ? Math.max(wait, 500) : undefined;
  }

  async #parse(op: CatalogOperation, response: Response): Promise<unknown> {
    const text = response.status === 204 ? "" : await response.text();
    const data = text ? parseJson(text) : undefined;
    if (response.ok) return data;
    if (op.api === "robot" && response.status === 401) this.#robotRejected = true;
    // Robot puts extra fields next to code/message (missing, invalid, max_request, interval).
    const {
      code,
      message,
      details,
      status: _status,
      ...extra
    } = (data as { error?: Record<string, unknown> } | undefined)?.error ?? {};
    throw new HetznerApiError(
      response.status,
      typeof code === "string" ? code : `http_${response.status}`,
      typeof message === "string" ? message : text.slice(0, 300) || response.statusText,
      op.id,
      details ?? (Object.keys(extra).length ? extra : undefined),
    );
  }
}
