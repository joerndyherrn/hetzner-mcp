import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RobotCredentials } from "@joerndyherrn/hetzner-sdk";
import { parse as parseToml } from "smol-toml";
import { ALL_TOOLSETS } from "./curation.js";

export type Mode = "read-only" | "read-write" | "full";
export const MODES: readonly Mode[] = ["read-only", "read-write", "full"];

export interface Profile {
  name: string;
  token?: string;
  hetznerToken?: string;
  robot?: RobotCredentials;
  mode: Mode;
  /** Only resources matching this label selector may be changed (e.g. `managed-by=hetzner-mcp`). */
  writeLabelSelector?: string;
  source: string;
}

export interface Settings {
  profiles: Map<string, Profile>;
  defaultProfile?: string;
  defaultMode: Mode;
  toolsets: string[];
  revealSecrets: boolean;
  auditLog: string | false;
  confirmSecret?: string;
}

interface FileProfile {
  token?: string;
  tokenEnv?: string;
  hetznerToken?: string;
  hetznerTokenEnv?: string;
  robotUser?: string;
  robotPassword?: string;
  robotPasswordEnv?: string;
  mode?: Mode;
  writeLabelSelector?: string;
}

interface FileConfig {
  defaultProfile?: string;
  mode?: Mode;
  useHcloudContexts?: boolean;
  toolsets?: string[];
  profiles?: Record<string, FileProfile>;
}

type Env = Record<string, string | undefined>;

export function parseMode(value: string): Mode {
  if ((MODES as string[]).includes(value)) return value as Mode;
  throw new Error(`Invalid mode "${value}". Use one of: ${MODES.join(", ")}`);
}

export const modeAllows = (mode: Mode, risk: "read" | "write" | "destructive"): boolean =>
  risk === "read" || (risk === "write" ? mode !== "read-only" : mode === "full");

function parseToolsets(value: string | string[] | undefined): string[] {
  const list = typeof value === "string" ? value.split(",") : (value ?? []);
  const names = list.map((s) => s.trim()).filter(Boolean);
  const expanded = names.includes("all") ? ALL_TOOLSETS : names;
  const unknown = expanded.filter((name) => !ALL_TOOLSETS.includes(name));
  if (unknown.length) {
    throw new Error(`Unknown toolset(s): ${unknown.join(", ")}. Available: ${ALL_TOOLSETS}, all`);
  }
  return expanded;
}

/** Contexts of the official `hcloud` CLI, so existing users need no extra setup. */
function hcloudContexts(env: Env): {
  active?: string;
  contexts: { name: string; token: string }[];
} {
  const candidates = [
    env.HCLOUD_CONFIG,
    join(homedir(), ".config", "hcloud", "cli.toml"),
    join(homedir(), "Library", "Application Support", "hcloud", "cli.toml"),
  ];
  const file = candidates.find((path) => path && existsSync(path));
  if (!file) return { contexts: [] };
  try {
    const data = parseToml(readFileSync(file, "utf8")) as {
      active_context?: string;
      contexts?: { name?: string; token?: string }[];
    };
    const contexts = (data.contexts ?? []).filter((c): c is { name: string; token: string } =>
      Boolean(c.name && c.token),
    );
    return { active: env.HCLOUD_CONTEXT ?? data.active_context, contexts };
  } catch (error) {
    console.error(`hetzner-mcp: ignoring unreadable hcloud config ${file}: ${error}`);
    return { contexts: [] };
  }
}

/** Builds the effective settings from config file, environment and hcloud CLI contexts. */
export function loadSettings(env: Env = process.env, overrides: { mode?: Mode } = {}): Settings {
  const configHome = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const file = env.HETZNER_MCP_CONFIG ?? join(configHome, "hetzner-mcp", "config.json");
  const config: FileConfig = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const defaultMode = parseMode(
    overrides.mode ?? env.HETZNER_MCP_MODE ?? config.mode ?? "read-only",
  );
  const profiles = new Map<string, Profile>();
  const add = (profile: Profile) => {
    if (!profiles.has(profile.name)) profiles.set(profile.name, profile);
  };
  const secret = (value?: string, envName?: string) =>
    value ?? (envName ? env[envName] : undefined);

  for (const [name, p] of Object.entries(config.profiles ?? {})) {
    const robotPassword = secret(p.robotPassword, p.robotPasswordEnv);
    add({
      name,
      token: secret(p.token, p.tokenEnv),
      hetznerToken: secret(p.hetznerToken, p.hetznerTokenEnv),
      robot:
        p.robotUser && robotPassword ? { user: p.robotUser, password: robotPassword } : undefined,
      mode: p.mode ? parseMode(p.mode) : defaultMode,
      writeLabelSelector: p.writeLabelSelector,
      source: file,
    });
  }

  const robotUser = env.HETZNER_ROBOT_USER;
  const robotPassword = env.HETZNER_ROBOT_PASSWORD;
  const robot =
    robotUser && robotPassword ? { user: robotUser, password: robotPassword } : undefined;
  if (env.HCLOUD_TOKEN || robot) {
    add({
      name: "default",
      token: env.HCLOUD_TOKEN,
      hetznerToken: env.HETZNER_API_TOKEN,
      robot,
      mode: defaultMode,
      source: "environment",
    });
  }

  const useHcloud =
    (env.HETZNER_MCP_HCLOUD_CONTEXTS ?? String(config.useHcloudContexts ?? true)) !== "false";
  const hcloud = useHcloud ? hcloudContexts(env) : { contexts: [] };
  for (const { name, token } of hcloud.contexts) {
    add({ name, token, mode: defaultMode, source: "hcloud CLI context" });
  }

  const auditSetting = env.HETZNER_MCP_AUDIT_LOG;
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  return {
    profiles,
    defaultProfile:
      env.HETZNER_MCP_PROFILE ??
      config.defaultProfile ??
      (profiles.has("default") ? "default" : (hcloud.active ?? profiles.keys().next().value)),
    defaultMode,
    toolsets: parseToolsets(env.HETZNER_MCP_TOOLSETS ?? config.toolsets),
    revealSecrets: env.HETZNER_MCP_REVEAL_SECRETS === "true",
    auditLog:
      auditSetting === "off"
        ? false
        : (auditSetting ?? join(stateHome, "hetzner-mcp", "audit.jsonl")),
    confirmSecret: env.HETZNER_MCP_CONFIRM_SECRET,
  };
}
