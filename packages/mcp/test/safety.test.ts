import { getCatalog, getOperation } from "@joerndyherrn/hetzner-sdk";
import { describe, expect, it } from "vitest";
import { classify, curatedIds, riskFor, toolsetOf } from "../src/curation.js";
import { pickFields } from "../src/format.js";
import { Confirmations, canonicalJson, REDACTED, redact } from "../src/safety.js";
import { searchOperations, toRequestArgs } from "../src/tools/api.js";

const op = (id: string) => getOperation(id)!;

describe("curation", () => {
  it("only references operations that exist", () => {
    const missing = curatedIds().filter((id) => !getOperation(id));
    expect(missing).toEqual([]);
  });

  it("has reviewed every state-changing operation of the current specs", () => {
    const unreviewed = getCatalog()
      .operations.filter((o) => !classify(o).reviewed)
      .map((o) => o.id);
    expect(unreviewed).toEqual([]);
  });

  it("classifies by method and curation", () => {
    expect(classify(op("list_servers")).risk).toBe("read");
    expect(classify(op("create_server"))).toMatchObject({ risk: "write", billable: true });
    expect(classify(op("delete_server")).risk).toBe("destructive");
    expect(classify(op("rebuild_server")).risk).toBe("destructive");
    expect(classify(op("change_server_type")).risk).toBe("destructive");
  });

  it("treats switching protection off as destructive", () => {
    expect(riskFor(op("change_server_protection"), { id: 1, delete: true })).toBe("write");
    expect(riskFor(op("change_server_protection"), { id: 1, delete: false })).toBe("destructive");
  });

  it("assigns toolsets", () => {
    expect(toolsetOf(op("create_server"))).toBe("servers");
    expect(toolsetOf(op("set_zone_rrset_records"))).toBe("dns");
    expect(toolsetOf(op("list_storage_boxes"))).toBe("storage");
    expect(toolsetOf(op("set_firewall_rules"))).toBe("networking");
    expect(toolsetOf(op("get_pricing"))).toBe("account");
  });
});

describe("confirmations", () => {
  const confirmations = new Confirmations("test-secret");
  const subject = { profile: "default", operation: "delete_server", args: { id: 1 } };

  it("accepts the same arguments regardless of key order", () => {
    const token = confirmations.issue(subject);
    expect(
      confirmations.verify(token, {
        args: { id: 1 },
        operation: "delete_server",
        profile: "default",
      }),
    ).toBe("valid");
  });

  it("rejects changed arguments, tampering and expired tokens", () => {
    const token = confirmations.issue(subject, 0);
    const fresh = confirmations.issue(subject);
    expect(confirmations.verify(fresh, { ...subject, args: { id: 2 } })).toBe("invalid");
    expect(confirmations.verify(`${fresh}x`, subject)).toBe("invalid");
    expect(confirmations.verify(token, subject, Confirmations.ttlMs + 1)).toBe("expired");
    expect(new Confirmations("other").verify(fresh, subject)).toBe("invalid");
  });

  it("serialises canonically", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: 2 }], u: undefined })).toBe(
      '{"a":[{"c":2,"d":1}],"b":1}',
    );
  });
});

describe("redact and pickFields", () => {
  it("removes passwords and tokens unless revealing", () => {
    const value = { server: { id: 1 }, root_password: "pw", nested: [{ token: "t", tokens: 3 }] };
    expect(redact(value)).toEqual({
      server: { id: 1 },
      root_password: REDACTED,
      nested: [{ token: REDACTED, tokens: 3 }],
    });
    expect(redact(value, true)).toBe(value);
  });

  it("projects dotted paths of list items and keeps meta", () => {
    const data = {
      servers: [{ id: 1, name: "a", public_net: { ipv4: { ip: "1.1.1.1", id: 9 } }, labels: {} }],
      meta: { pagination: { page: 1 } },
    };
    expect(pickFields(data, ["name", "public_net.ipv4.ip"])).toEqual({
      servers: [{ name: "a", public_net: { ipv4: { ip: "1.1.1.1" } } }],
      meta: { pagination: { page: 1 } },
    });
  });
});

describe("toRequestArgs", () => {
  const sample = (schema: { type?: unknown } | undefined): unknown => {
    const type = Array.isArray(schema?.type) ? schema.type[0] : schema?.type;
    return { integer: 1, number: 1, boolean: true, array: [], object: {} }[type as string] ?? "x";
  };

  it("maps required arguments of every operation onto a complete request", () => {
    for (const operation of getCatalog().operations) {
      const schema = operation.inputSchema as {
        properties: Record<string, { type?: unknown }>;
        required?: string[];
      };
      const args = Object.fromEntries(
        (schema.required ?? []).map((k) => [k, sample(schema.properties[k])]),
      );
      const request = toRequestArgs(operation, args);
      const placeholders = [...operation.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
      for (const name of placeholders) expect(request.path, operation.id).toHaveProperty(name);
    }
  });

  it("rejects unknown and missing parameters", () => {
    expect(() => toRequestArgs(op("get_server"), { id: 1, foo: 2 })).toThrow(
      /Unknown parameter "foo"/,
    );
    expect(() => toRequestArgs(op("create_server"), { name: "x" })).toThrow(/server_type, image/);
  });

  it("splits flat arguments into path, query and body", () => {
    expect(
      toRequestArgs(op("change_server_type"), { id: 5, server_type: "cx33", upgrade_disk: false }),
    ).toEqual({
      path: { id: 5 },
      query: {},
      body: { server_type: "cx33", upgrade_disk: false },
    });
  });
});

describe("searchOperations", () => {
  it.each([
    ["firewall rules", "set_firewall_rules"],
    ["dns records", "set_zone_rrset_records"],
    ["power off server", "poweroff_server"],
    ["storage box snapshot", "create_storage_box_snapshot"],
  ])("%s finds %s near the top", (query, expected) => {
    const ids = searchOperations(query)
      .slice(0, 8)
      .map((o) => o.id);
    expect(ids).toContain(expected);
  });
});
