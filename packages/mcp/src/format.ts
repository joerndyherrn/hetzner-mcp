const MAX_TEXT = 60_000;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function getPath(source: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((node, key) => (isObj(node) ? node[key] : undefined), source);
}

function setPath(target: Obj, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop()!;
  let node = target;
  for (const key of keys) {
    if (!isObj(node[key])) node[key] = {};
    node = node[key] as Obj;
  }
  node[last] = value;
}

function project(item: unknown, fields: string[]): unknown {
  if (!isObj(item)) return item;
  const out: Obj = {};
  for (const field of fields) {
    const value = getPath(item, field);
    if (value !== undefined) setPath(out, field, value);
  }
  return out;
}

/**
 * Keeps only the given dotted paths (e.g. `public_net.ipv4.ip`) of every resource in a
 * response, so list results stay small. Pagination metadata is kept.
 */
export function pickFields(data: unknown, fields: string[] | undefined): unknown {
  if (!fields?.length) return data;
  if (Array.isArray(data)) return data.map((item) => project(item, fields));
  if (!isObj(data)) return data;
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      key === "meta"
        ? value
        : Array.isArray(value)
          ? value.map((item) => project(item, fields))
          : project(value, fields),
    ]),
  );
}

export function toText(value: unknown): string {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  if (text.length <= MAX_TEXT) return text;
  return `${text.slice(0, MAX_TEXT)}\n… truncated ${text.length - MAX_TEXT} characters. Narrow the request with filters (label_selector, name), "fields" or pagination.`;
}

export const euro = (value: number): string => `${value.toFixed(2)} €`;

export type Cell = string | number | null | undefined;

/** Renders rows as a compact Markdown table. */
export function table(headers: string[], rows: Cell[][]): string {
  const line = (cells: Cell[]) =>
    `| ${cells.map((c) => String(c ?? "").replaceAll("|", "\\|")).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}
