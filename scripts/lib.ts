import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const root = resolve(import.meta.dirname, "..");
export const specsDir = resolve(root, "specs");
export const sdkDir = resolve(root, "packages/hetzner-sdk");
export const catalogFile = resolve(sdkDir, "catalog/catalog.json");

/** Upstream specs that are synced automatically. The Robot spec is curated by hand. */
export const upstreamSpecs = {
  cloud: "https://docs.hetzner.cloud/cloud.spec.json",
  hetzner: "https://docs.hetzner.cloud/hetzner.spec.json",
} as const;

export const specFiles = {
  cloud: resolve(specsDir, "cloud.spec.json"),
  hetzner: resolve(specsDir, "hetzner.spec.json"),
  robot: resolve(specsDir, "robot.openapi.json"),
} as const;

export type SpecName = keyof typeof specFiles;

export const readJson = <T = unknown>(file: string): T => JSON.parse(readFileSync(file, "utf8"));

export function writeText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

export const writeJson = (file: string, value: unknown): void =>
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Writes `key=value` lines for GitHub Actions step outputs when running in CI. */
export function setGithubOutput(values: Record<string, string>): void {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  writeFileSync(
    file,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { flag: "a" },
  );
}
