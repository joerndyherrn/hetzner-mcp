import { readFileSync } from "node:fs";

export type Api = "cloud" | "hetzner" | "robot";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type JsonSchema = { [key: string]: unknown };

export interface CatalogParam {
  name: string;
  in: "path" | "query" | "body";
  required: boolean;
}

/** One API operation, derived from the OpenAPI specs by scripts/generate.ts. */
export interface CatalogOperation {
  id: string;
  api: Api;
  method: HttpMethod;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  deprecated?: boolean;
  params: CatalogParam[];
  /** `merged`: body properties are top-level tool arguments; `nested`: passed as `body`. */
  body?: { mode: "merged" | "nested"; contentType: string; required: boolean };
  rateLimit?: { requests: number; per: string };
  /** JSON Schema of the flattened tool arguments (path, query and body). */
  inputSchema: JsonSchema;
}

export interface Catalog {
  version: 1;
  specs: Partial<Record<Api, { title: string; baseUrl: string; sha256: string }>>;
  operations: CatalogOperation[];
}

let catalog: Catalog | undefined;
let byId: Map<string, CatalogOperation> | undefined;

/** Lazily loads the generated catalog (shipped as JSON next to dist/). */
export function getCatalog(): Catalog {
  catalog ??= JSON.parse(
    readFileSync(new URL("../catalog/catalog.json", import.meta.url), "utf8"),
  ) as Catalog;
  return catalog;
}

export function getOperation(id: string): CatalogOperation | undefined {
  byId ??= new Map(getCatalog().operations.map((op) => [op.id, op]));
  return byId.get(id);
}
