import { type CallResult, getOperation, type HetznerClient } from "@joerndyherrn/hetzner-sdk";
import type { Profile } from "../config.js";

export type Server = NonNullable<CallResult<"get_server">["server"]>;
export type ServerType = NonNullable<CallResult<"get_server_type">["server_type"]>;
export type Volume = NonNullable<CallResult<"get_volume">["volume"]>;
export type PrimaryIp = NonNullable<CallResult<"get_primary_ip">["primary_ip"]>;
export type FloatingIp = NonNullable<CallResult<"get_floating_ip">["floating_ip"]>;
export type LoadBalancer = NonNullable<CallResult<"get_load_balancer">["load_balancer"]>;
export type Network = NonNullable<CallResult<"get_network">["network"]>;
export type Firewall = NonNullable<CallResult<"get_firewall">["firewall"]>;
export type Certificate = NonNullable<CallResult<"get_certificate">["certificate"]>;
export type Image = NonNullable<CallResult<"get_image">["image"]>;
export type Zone = NonNullable<CallResult<"get_zone">["zone"]>;
export type RRSet = NonNullable<CallResult<"get_zone_rrset">["rrset"]>;
export type StorageBox = NonNullable<CallResult<"get_storage_box">["storage_box"]>;
export type StorageBoxType = NonNullable<CallResult<"get_storage_box_type">["storage_box_type"]>;
export type Pricing = NonNullable<CallResult<"get_pricing">["pricing"]>;
export type RobotServer = NonNullable<CallResult<"robot_list_servers">[number]["server"]>;

// ---------------------------------------------------------------- money

export interface Money {
  net: number;
  gross: number;
}

export const ZERO: Money = { net: 0, gross: 0 };
export const money = (price?: { net: string; gross: string }): Money => ({
  net: Number(price?.net ?? 0),
  gross: Number(price?.gross ?? 0),
});
export const addMoney = (a: Money, b: Money): Money => ({
  net: a.net + b.net,
  gross: a.gross + b.gross,
});
export const scaleMoney = (m: Money, factor: number): Money => ({
  net: m.net * factor,
  gross: m.gross * factor,
});
export const formatMoney = (m: Money): string =>
  `${m.net.toFixed(2)} € net (${m.gross.toFixed(2)} € gross)`;

export const priceAt = <T extends { location: string }>(
  prices: readonly T[] | undefined,
  location: string | undefined,
): T | undefined => prices?.find((p) => p.location === location);

// ---------------------------------------------------------------- cache

const cache = new Map<string, { expires: number; value: Promise<unknown> }>();

/** Memoizes slow-changing lookups (pricing, server types) per profile for ten minutes. */
export function cached<T>(profile: Profile, key: string, load: () => Promise<T>): Promise<T> {
  const id = `${profile.name}:${key}`;
  const hit = cache.get(id);
  if (hit && hit.expires > Date.now()) return hit.value as Promise<T>;
  const value = load();
  cache.set(id, { expires: Date.now() + 600_000, value });
  value.catch(() => cache.delete(id));
  return value;
}

export const getPricing = (profile: Profile, client: HetznerClient): Promise<Pricing> =>
  cached(profile, "pricing", async () => (await client.call("get_pricing")).pricing);

export const getServerTypes = (profile: Profile, client: HetznerClient): Promise<ServerType[]> =>
  cached(
    profile,
    "server_types",
    async () => (await client.paginate<ServerType>("list_server_types")).items,
  );

/** Finds a server type by name or id. */
export async function findServerType(
  profile: Profile,
  client: HetznerClient,
  ref: unknown,
): Promise<ServerType | undefined> {
  const types = await getServerTypes(profile, client);
  return types.find((t) => t.name === ref || t.id === Number(ref));
}

// ---------------------------------------------------------------- inventory

export interface Inventory {
  servers: Server[];
  volumes: Volume[];
  primaryIps: PrimaryIp[];
  floatingIps: FloatingIp[];
  loadBalancers: LoadBalancer[];
  networks: Network[];
  firewalls: Firewall[];
  certificates: Certificate[];
  snapshots: Image[];
  zones: Zone[];
  storageBoxes: StorageBox[];
  robotServers: RobotServer[];
  /** Problems with optional parts (e.g. Storage Box API not reachable with this token). */
  notes: string[];
}

const SOURCES: Record<Exclude<keyof Inventory, "notes">, [string, Record<string, unknown>?]> = {
  servers: ["list_servers"],
  volumes: ["list_volumes"],
  primaryIps: ["list_primary_ips"],
  floatingIps: ["list_floating_ips"],
  loadBalancers: ["list_load_balancers"],
  networks: ["list_networks"],
  firewalls: ["list_firewalls"],
  certificates: ["list_certificates"],
  snapshots: ["list_images", { type: "snapshot" }],
  zones: ["list_zones"],
  storageBoxes: ["list_storage_boxes"],
  robotServers: ["robot_list_servers"],
};

/** Kinds from other APIs; failures there become notes instead of errors. */
const OPTIONAL = new Set<string>(["storageBoxes", "robotServers"]);

export type InventoryKind = keyof typeof SOURCES;
export const INVENTORY_KINDS = Object.keys(SOURCES) as InventoryKind[];

/** Loads the requested resource kinds in parallel; failures of optional kinds become notes. */
export async function loadInventory(
  client: HetznerClient,
  {
    labelSelector,
    kinds = INVENTORY_KINDS,
    signal,
  }: {
    labelSelector?: string;
    kinds?: InventoryKind[];
    signal?: AbortSignal;
  } = {},
): Promise<Inventory> {
  const inventory = Object.fromEntries(INVENTORY_KINDS.map((k) => [k, []])) as unknown as Inventory;
  inventory.notes = [];
  await Promise.all(
    kinds.map(async (kind) => {
      const [id, query = {}] = SOURCES[kind];
      const op = getOperation(id);
      if (!op || !client.hasCredentials(op.api)) return;
      const filter = labelSelector && op.params.some((p) => p.name === "label_selector");
      if (labelSelector && !filter) return; // e.g. Robot servers have no labels
      try {
        const page = await client.paginate(
          id,
          { query: filter ? { ...query, label_selector: labelSelector } : query },
          { maxItems: 500, signal },
        );
        // Robot wraps every item, e.g. { server: { ... } }.
        (inventory[kind] as unknown[]) =
          op.api === "robot"
            ? page.items.map((item) => Object.values(item as object)[0])
            : page.items;
        if (page.truncated)
          inventory.notes.push(`${kind}: only the first 500 entries were loaded.`);
      } catch (error) {
        if (!OPTIONAL.has(kind)) throw error;
        inventory.notes.push(`${kind} skipped: ${(error as Error).message}`);
      }
    }),
  );
  return inventory;
}

/** Public IPs owned by the project (servers, primary/floating IPs, load balancers). */
export function ownedIps(inventory: Inventory): Set<string> {
  const ips = new Set<string>();
  const addNet = (ip: string | null | undefined) => {
    if (ip) ips.add(ip.split("/")[0]!);
  };
  for (const s of inventory.servers) {
    addNet(s.public_net.ipv4?.ip);
    addNet(s.public_net.ipv6?.ip);
  }
  for (const ip of inventory.primaryIps) addNet(ip.ip);
  for (const ip of inventory.floatingIps) addNet(ip.ip);
  for (const lb of inventory.loadBalancers) {
    addNet(lb.public_net.ipv4?.ip);
    addNet(lb.public_net.ipv6?.ip);
  }
  for (const s of inventory.robotServers) {
    for (const ip of [s.server_ip, s.server_ipv6_net, ...(s.ip ?? [])]) addNet(ip);
    for (const subnet of s.subnet ?? []) addNet(subnet.ip);
  }
  return ips;
}

/** True if an IP lies in one of the owned addresses or IPv6 /64 networks. */
export function isOwnedIp(ip: string, owned: Set<string>): boolean {
  if (owned.has(ip)) return true;
  if (!ip.includes(":")) return false;
  const prefix = ip.split(":").slice(0, 4).join(":");
  return [...owned].some(
    (own) => own.includes(":") && own.split(":").slice(0, 4).join(":") === prefix,
  );
}

// ---------------------------------------------------------------- label selectors

/** Evaluates the common Hetzner label selector forms: k=v, k!=v, k, !k, k in (a,b), k notin (a,b). */
export function matchesSelector(labels: Record<string, string>, selector: string): boolean {
  const terms = selector.match(/[^,(]+(\([^)]*\))?/g) ?? [];
  return terms.every((raw) => {
    const term = raw.trim();
    const set = term.match(/^([\w./-]+)\s+(in|notin)\s+\(([^)]*)\)$/);
    if (set) {
      const values = set[3]!.split(",").map((v) => v.trim());
      const has = values.includes(labels[set[1]!] ?? "\u0000");
      return set[2] === "in" ? has : !has;
    }
    const cmp = term.match(/^([\w./-]+)\s*(==|!=|=)\s*(.*)$/);
    if (cmp) {
      const equal = labels[cmp[1]!] === cmp[3]!.trim();
      return cmp[2] === "!=" ? !equal : equal;
    }
    return term.startsWith("!") ? !(term.slice(1) in labels) : term in labels;
  });
}
