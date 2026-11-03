import { type Api, HetznerClient } from "@joerndyherrn/hetzner-sdk";
import { type Mode, modeAllows, type Profile, type Settings } from "./config.js";
import { Confirmations } from "./safety.js";
import { VERSION } from "./version.js";

export class UserError extends Error {
  override readonly name = "UserError";
}

/** Shared state of one server instance: settings, per-profile clients, confirmations. */
export class Context {
  readonly confirmations: Confirmations;
  readonly #clients = new Map<string, HetznerClient>();

  constructor(
    readonly settings: Settings,
    readonly fetch?: typeof globalThis.fetch,
  ) {
    this.confirmations = new Confirmations(settings.confirmSecret);
  }

  /** The most permissive mode of any profile decides which tools are offered. */
  get maxMode(): Mode {
    const modes = [...this.settings.profiles.values()].map((p) => p.mode);
    if (modes.includes("full")) return "full";
    return modes.includes("read-write") ? "read-write" : "read-only";
  }

  get canWrite(): boolean {
    return modeAllows(this.maxMode, "write");
  }

  profile(name?: string): Profile {
    const key = name ?? this.settings.defaultProfile;
    const profile = key ? this.settings.profiles.get(key) : undefined;
    if (profile) return profile;
    const known = [...this.settings.profiles.keys()];
    throw new UserError(
      known.length
        ? `Unknown profile "${key}". Configured profiles: ${known.join(", ")}`
        : "No Hetzner credentials configured. Set HCLOUD_TOKEN (Cloud project API token), " +
            "HETZNER_ROBOT_USER/HETZNER_ROBOT_PASSWORD (Robot), or create ~/.config/hetzner-mcp/config.json.",
    );
  }

  client(profile: Profile): HetznerClient {
    let client = this.#clients.get(profile.name);
    if (!client) {
      client = new HetznerClient({
        token: profile.token,
        hetznerToken: profile.hetznerToken,
        robot: profile.robot,
        fetch: this.fetch,
        userAgent: `hetzner-mcp/${VERSION}`,
      });
      this.#clients.set(profile.name, client);
    }
    return client;
  }

  /** Client for a profile that must have credentials for the given API. */
  clientFor(
    profileName: string | undefined,
    api: Api,
  ): { profile: Profile; client: HetznerClient } {
    const profile = this.profile(profileName);
    const client = this.client(profile);
    if (!client.hasCredentials(api)) {
      const hint =
        api === "robot"
          ? "Robot webservice credentials (HETZNER_ROBOT_USER/HETZNER_ROBOT_PASSWORD)"
          : "an API token (HCLOUD_TOKEN)";
      throw new UserError(`Profile "${profile.name}" has no ${hint} for the ${api} API.`);
    }
    return { profile, client };
  }
}
