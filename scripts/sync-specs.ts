/**
 * Downloads Hetzner's official OpenAPI specs, strips noise (code samples, examples)
 * and records a content hash per spec in specs/manifest.json.
 * Usage: pnpm sync:specs
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  readJson,
  setGithubOutput,
  sha256,
  specFiles,
  specsDir,
  upstreamSpecs,
  writeJson,
  writeText,
} from "./lib.ts";

const NOISE_KEYS = new Set(["x-codeSamples", "example", "examples"]);

/** Removes keys that only bloat the spec (examples are not needed for typing or tool schemas). */
function stripNoise(node: unknown, parentKey?: string): unknown {
  if (Array.isArray(node)) return node.map((item) => stripNoise(item));
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node)
      // A property literally named "example" inside `properties` is data, not an example.
      .filter(([key]) => parentKey === "properties" || !NOISE_KEYS.has(key))
      .map(([key, value]) => [key, stripNoise(value, key)]),
  );
}

interface Manifest {
  specs: Record<string, { source: string; sha256: string; updatedAt: string }>;
}

const manifestFile = resolve(specsDir, "manifest.json");
const manifest: Manifest = existsSync(manifestFile) ? readJson(manifestFile) : { specs: {} };
const changed: string[] = [];

for (const [name, url] of Object.entries(upstreamSpecs)) {
  const response = await fetch(url, { headers: { "user-agent": "hetzner-mcp-spec-sync" } });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const text = `${JSON.stringify(stripNoise(await response.json()), null, 2)}\n`;
  const hash = sha256(text);
  if (manifest.specs[name]?.sha256 === hash) {
    console.log(`${name}: unchanged`);
    continue;
  }
  writeText(specFiles[name as keyof typeof upstreamSpecs], text);
  manifest.specs[name] = { source: url, sha256: hash, updatedAt: new Date().toISOString() };
  changed.push(name);
  console.log(`${name}: updated (${(text.length / 1024).toFixed(0)} KiB)`);
}

if (changed.length) writeJson(manifestFile, manifest);
setGithubOutput({ changed: String(changed.length > 0), specs: changed.join(",") });
