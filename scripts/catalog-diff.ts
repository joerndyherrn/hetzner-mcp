/**
 * Describes catalog changes between git HEAD (or a given base file) and the working tree as
 * Markdown, including state-changing operations that still need a risk review.
 * Usage: pnpm catalog:diff [base-catalog.json]
 */
import { execFileSync } from "node:child_process";
import type { Catalog, CatalogOperation } from "../packages/hetzner-sdk/src/catalog.ts";
import { classify } from "../packages/mcp/src/curation.ts";
import { catalogFile, readJson, root } from "./lib.ts";

const baseArg = process.argv[2];
/** Catalog as committed in HEAD; empty if it has never been committed. */
function committedCatalog(): Catalog {
  try {
    const text = execFileSync("git", ["show", "HEAD:packages/hetzner-sdk/catalog/catalog.json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(text);
  } catch {
    return { version: 1, specs: {}, operations: [] };
  }
}

const base: Catalog = baseArg ? readJson(baseArg) : committedCatalog();
const current = readJson<Catalog>(catalogFile);

const index = (c: Catalog) => new Map(c.operations.map((op) => [op.id, op]));
const before = index(base);
const after = index(current);
const line = (op: CatalogOperation) =>
  `\`${op.id}\` ${op.method} ${op.path} [${classify(op).risk}] ${op.summary}`;

const params = (op: CatalogOperation) => new Map(op.params.map((p) => [p.name, p.required]));
function paramChanges(old: CatalogOperation, now: CatalogOperation): string[] {
  const a = params(old);
  const b = params(now);
  return [
    ...[...b.keys()].filter((k) => !a.has(k)).map((k) => `+${k}${b.get(k) ? " (required)" : ""}`),
    ...[...a.keys()].filter((k) => !b.has(k)).map((k) => `-${k}`),
    ...[...b.keys()]
      .filter((k) => a.has(k) && a.get(k) !== b.get(k))
      .map((k) => `${k} ${b.get(k) ? "now required" : "now optional"}`),
    ...(old.method !== now.method || old.path !== now.path
      ? [`route ${old.method} ${old.path} → ${now.method} ${now.path}`]
      : []),
  ];
}

const added = [...after.values()].filter((op) => !before.has(op.id));
const removed = [...before.values()].filter((op) => !after.has(op.id));
const deprecated = [...after.values()].filter(
  (op) => op.deprecated && before.get(op.id)?.deprecated === false,
);
const changed = [...after.values()]
  .filter((op) => before.has(op.id))
  .map((op) => ({ op, changes: paramChanges(before.get(op.id)!, op) }))
  .filter((c) => c.changes.length);
const schemaOnly = [...after.values()].filter(
  (op) =>
    before.has(op.id) &&
    !changed.some((c) => c.op.id === op.id) &&
    JSON.stringify(op.inputSchema) !== JSON.stringify(before.get(op.id)!.inputSchema),
);
const unreviewed = [...after.values()].filter((op) => !classify(op).reviewed);

const section = (title: string, items: string[]) =>
  items.length
    ? `### ${title} (${items.length})\n\n${items.map((i) => `- ${i}`).join("\n")}\n`
    : "";

const body = [
  section("Added operations", added.map(line)),
  section("Removed operations", removed.map(line)),
  section("Newly deprecated", deprecated.map(line)),
  section(
    "Changed parameters",
    changed.map((c) => `\`${c.op.id}\`: ${c.changes.join(", ")}`),
  ),
  section(
    "Changed schemas or descriptions",
    schemaOnly.map((op) => `\`${op.id}\``),
  ),
  section(
    "Needs risk review (treated as destructive until classified in packages/mcp/src/curation.ts)",
    unreviewed.map(line),
  ),
]
  .filter(Boolean)
  .join("\n");

console.log(
  `## Hetzner API catalog changes\n\n${body || "No changes in the operation catalog.\n"}`,
);
