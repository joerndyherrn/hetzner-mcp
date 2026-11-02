import { describe, expect, it } from "vitest";
import { getCatalog, HetznerApiError, HetznerClient, HetznerClientError } from "../src/index.js";
import { fakeFetch } from "./helpers.js";

describe("catalog", () => {
  const { operations } = getCatalog();

  it("has unique operation ids across all APIs", () => {
    const ids = operations.map((op) => op.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(operations.length).toBeGreaterThan(200);
  });

  it("declares every path placeholder as a required path parameter", () => {
    for (const op of operations) {
      const placeholders = [...op.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const pathParams = op.params.filter((p) => p.in === "path" && p.required).map((p) => p.name);
      expect(pathParams.sort(), op.id).toEqual(placeholders.sort());
    }
  });

  it("only uses argument names that MCP clients accept", () => {
    const valid = /^[a-zA-Z0-9_.-]{1,64}$/;
    const invalid: string[] = [];
    const walk = (node: unknown, op: string): void => {
      if (!node || typeof node !== "object") return;
      const props = (node as { properties?: Record<string, unknown> }).properties;
      for (const key of Object.keys(props ?? {}))
        if (!valid.test(key)) invalid.push(`${op}.${key}`);
      for (const child of Object.values(node)) walk(child, op);
    };
    for (const op of operations) walk(op.inputSchema, op.id);
    expect(invalid).toEqual([]);
  });

  it("produces object input schemas whose required keys exist", () => {
    for (const op of operations) {
      const schema = op.inputSchema as { type: string; properties: object; required?: string[] };
      expect(schema.type, op.id).toBe("object");
      for (const key of schema.required ?? []) expect(schema.properties, op.id).toHaveProperty(key);
    }
  });
});

describe("HetznerClient", () => {
  it("builds URLs with path and repeated query parameters and sends the bearer token", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { servers: [], meta: {} } }));
    const client = new HetznerClient({ token: "secret", fetch });
    await client.call("list_servers", {
      query: { status: ["running", "off"], label_selector: "env=prod" },
    });
    const [req] = calls;
    expect(req?.url.href).toBe(
      "https://api.hetzner.cloud/v1/servers?status=running&status=off&label_selector=env%3Dprod",
    );
    expect(req?.headers.authorization).toBe("Bearer secret");
  });

  it("serialises JSON bodies and resolves typed results", async () => {
    const { fetch, calls } = fakeFetch(() => ({
      status: 201,
      json: { ssh_key: { id: 7, name: "k" } },
    }));
    const client = new HetznerClient({ token: "t", fetch });
    const result = await client.call("create_ssh_key", {
      body: { name: "k", public_key: "ssh-ed25519 AAA" },
    });
    expect(result.ssh_key.id).toBe(7);
    expect(calls[0]?.method).toBe("POST");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      name: "k",
      public_key: "ssh-ed25519 AAA",
    });
  });

  it("uses api.hetzner.com for Storage Box operations", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { storage_boxes: [], meta: {} } }));
    await new HetznerClient({ token: "t", fetch }).request("list_storage_boxes");
    expect(calls[0]?.url.origin).toBe("https://api.hetzner.com");
  });

  it("throws HetznerApiError with code and message", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 404,
      json: { error: { code: "not_found", message: "server not found" } },
    }));
    const error = await new HetznerClient({ token: "t", fetch })
      .call("get_server", { path: { id: 1 } })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HetznerApiError);
    expect(error).toMatchObject({ status: 404, code: "not_found", operationId: "get_server" });
  });

  it("rejects missing path parameters and missing credentials locally", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: {} }));
    await expect(new HetznerClient({ token: "t", fetch }).request("get_server")).rejects.toThrow(
      HetznerClientError,
    );
    await expect(new HetznerClient({ fetch }).request("list_servers")).rejects.toThrow(
      /No API token/,
    );
    expect(calls).toHaveLength(0);
  });

  it("retries once after a rate limit when the reset is near", async () => {
    let first = true;
    const { fetch, calls } = fakeFetch(() => {
      if (!first) return { json: { locations: [] } };
      first = false;
      const reset = String(Math.floor(Date.now() / 1000));
      return {
        status: 429,
        json: { error: { code: "rate_limit_exceeded", message: "slow down" } },
        headers: {
          "ratelimit-limit": "3600",
          "ratelimit-remaining": "0",
          "ratelimit-reset": reset,
        },
      };
    });
    const client = new HetznerClient({ token: "t", fetch });
    await client.call("list_locations");
    expect(calls).toHaveLength(2);
    expect(client.rateLimits.cloud?.limit).toBe(3600);
  });

  it("paginates list operations", async () => {
    const { fetch, calls } = fakeFetch((req) => {
      const page = Number(req.url.searchParams.get("page"));
      return {
        json: {
          servers: [{ id: page }],
          meta: { pagination: { page, next_page: page < 3 ? page + 1 : null, total_entries: 3 } },
        },
      };
    });
    const page = await new HetznerClient({ token: "t", fetch }).paginate("list_servers");
    expect(page.items).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(page.truncated).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it("talks to Robot with basic auth and PHP-style form arrays", async () => {
    const { fetch, calls } = fakeFetch(() => ({ json: { rescue: { active: true } } }));
    const client = new HetznerClient({ robot: { user: "#ws+u", password: "p" }, fetch });
    await client.request("robot_activate_rescue", {
      path: { "server-number": 321 },
      body: { os: "linux", "authorized_key[]": ["aa:bb", "cc:dd"] },
    });
    const [req] = calls;
    expect(req?.url.href).toBe("https://robot-ws.your-server.de/boot/321/rescue");
    expect(req?.headers.authorization).toBe(`Basic ${Buffer.from("#ws+u:p").toString("base64")}`);
    expect(req?.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(decodeURIComponent(req?.body ?? "")).toBe(
      "os=linux&authorized_key[]=aa:bb&authorized_key[]=cc:dd",
    );
  });

  it("stops calling Robot after rejected credentials to avoid the IP ban", async () => {
    const { fetch, calls } = fakeFetch(() => ({
      status: 401,
      json: { error: { status: 401, code: "UNAUTHORIZED", message: "Unauthorized" } },
    }));
    const client = new HetznerClient({ robot: { user: "u", password: "wrong" }, fetch });
    await expect(client.request("robot_list_servers")).rejects.toThrow(HetznerApiError);
    await expect(client.request("robot_list_servers")).rejects.toThrow(/10 minutes/);
    expect(calls).toHaveLength(1);
  });

  it("keeps Robot's extra error fields as details", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 403,
      json: {
        error: {
          status: 403,
          code: "RATE_LIMIT_EXCEEDED",
          message: "rate limit exceeded",
          max_request: 200,
          interval: 3600,
        },
      },
    }));
    const error = await new HetznerClient({ robot: { user: "u", password: "p" }, fetch })
      .request("robot_list_servers")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      details: { max_request: 200, interval: 3600 },
    });
  });

  it("polls actions until they finish", async () => {
    let polls = 0;
    const { fetch } = fakeFetch(() => ({
      json: {
        action: { id: 5, command: "start_server", status: ++polls < 2 ? "running" : "success" },
      },
    }));
    const action = await new HetznerClient({ token: "t", fetch }).waitForAction("cloud", 5);
    expect(action.status).toBe("success");
  });
});
