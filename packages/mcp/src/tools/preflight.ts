import { type CatalogOperation, getCatalog, type HetznerClient } from "@joerndyherrn/hetzner-sdk";
import { modeAllows, type Profile } from "../config.js";
import { classify, type Risk, riskFor } from "../curation.js";
import { mayHaveLegacyPrice, PRICE_CHANGES } from "../knowledge.js";
import { type Args, num, str } from "./common.js";
import {
  findServerType,
  formatMoney,
  getPricing,
  type Money,
  matchesSelector,
  money,
  type Pricing,
  priceAt,
  type ServerType,
  type StorageBoxType,
  scaleMoney,
} from "./data.js";

export interface Plan {
  operation: string;
  request: string;
  profile: string;
  mode: string;
  risk: Risk;
  billable: boolean;
  reviewed: boolean;
  target?: { type: string; id: unknown; name?: string };
  costs: string[];
  warnings: string[];
  blockers: string[];
}

/** Consequences Hetzner documents but the API does not return. */
const NOTES: Record<string, string> = {
  delete_server:
    "Deletes the server and its backups. Snapshots, attached volumes and primary IPs without auto_delete remain and stay billed.",
  rebuild_server:
    "Wipes the server disk and reinstalls it from the image. All data on the disk is lost.",
  poweroff_server: "Hard power-off, like pulling the plug; prefer shutdown_server.",
  reset_server: "Hard reset; data not written to disk may be lost.",
  shutdown_server: "The server stays unreachable until it is powered on again.",
  reboot_server: "Causes a short downtime.",
  change_server_type:
    "The server must be powered off. New list prices apply after the change. With upgrade_disk=true the disk can never be downgraded again.",
  disable_server_backup: "Deletes all existing backups of the server.",
  reset_server_password: "Sets a new root password; the old one stops working.",
  enable_server_rescue: "The rescue system becomes active on the next reboot.",
  resize_volume: "Volumes can only grow, never shrink.",
  delete_volume: "All data on the volume is lost.",
  detach_volume: "Applications that use the volume may fail.",
  set_firewall_rules: "Replaces all rules. A missing rule can lock you out or expose services.",
  remove_firewall_from_resources:
    "Traffic to these resources is no longer filtered by this firewall.",
  unassign_primary_ip: "The resource loses this public IP immediately.",
  unassign_floating_ip: "Traffic to this IP no longer reaches the server.",
  import_zone_zonefile: "Replaces all records of the zone.",
  set_zone_rrset_records: "Replaces all records of the RRSet.",
  delete_zone: "Deletes the zone with all records; domains using it stop resolving.",
  rollback_storage_box_snapshot: "Data written after the snapshot is lost.",
  reset_storage_box_password: "Clients that use the old password lose access.",
  delete_storage_box: "All data on the Storage Box is lost.",
  robot_reset_server: "Resets the dedicated server; it is unreachable until it has rebooted.",
  robot_activate_rescue: "Takes effect only after the next reset/reboot of the server.",
  robot_route_failover_ip: "Moves the traffic of the failover IP to the other server immediately.",
  robot_update_firewall: "A wrong rule set can lock you out of the server.",
};

type Resource = Record<string, unknown> & {
  id?: unknown;
  name?: string;
  labels?: Record<string, string>;
  created?: string;
  protection?: { delete?: boolean; rebuild?: boolean };
  location?: { name?: string };
};

/** Loads the resource an operation acts on (`/servers/{id}/...` → get_server). */
async function loadTarget(
  client: HetznerClient,
  op: CatalogOperation,
  args: Args,
  signal?: AbortSignal,
): Promise<{ type: string; resource: Resource } | undefined> {
  const match = op.path.match(/^(\/[a-z_]+\/\{(id|id_or_name)\})/);
  if (!match || op.api === "robot") return undefined;
  const get = getCatalog().operations.find(
    (o) => o.api === op.api && o.method === "GET" && o.path === match[1],
  );
  const id = args[match[2]!];
  if (!get || id === undefined) return undefined;
  const data = (await client.request(get.id, { path: { [match[2]!]: id } }, { signal })) as Record<
    string,
    Resource
  >;
  const resource = Object.values(data)[0];
  return resource ? { type: get.id.replace(/^get_/, ""), resource } : undefined;
}

const tib = (bytes: number) => `${(bytes / 2 ** 40).toFixed(0)} TB`;

function serverTypeCosts(
  plan: Plan,
  type: ServerType,
  location: string | undefined,
): Money | undefined {
  if (type.deprecation) {
    plan.warnings.push(
      `Server type ${type.name} is deprecated (orders possible until ${type.deprecation.unavailable_after}).`,
    );
  }
  const offered = type.locations.map((l) => l.name);
  const available = type.locations.filter((l) => l.available).map((l) => l.name);
  if (!location) {
    plan.warnings.push(
      `No location given; Hetzner picks one. ${type.name} is currently orderable in: ${available.join(", ") || "nowhere"}.`,
    );
    const prices = type.prices.filter((p) => available.includes(p.location));
    const monthly = prices.map((p) => money(p.price_monthly).net);
    if (monthly.length) {
      plan.costs.push(
        `${type.name}: ${Math.min(...monthly).toFixed(2)}–${Math.max(...monthly).toFixed(2)} € net per month depending on location.`,
      );
    }
    return undefined;
  }
  if (!offered.includes(location)) {
    plan.blockers.push(
      `${type.name} is not offered in ${location}. Offered in: ${offered.join(", ")}.`,
    );
    return undefined;
  }
  if (!available.includes(location)) {
    plan.blockers.push(
      `${type.name} is currently not orderable in ${location} (capacity). Orderable in: ${available.join(", ") || "none"}. Use hetzner_server_types to find alternatives.`,
    );
  }
  const price = priceAt(type.prices, location);
  if (!price) return undefined;
  const monthly = money(price.price_monthly);
  plan.costs.push(
    `${type.name} in ${location}: ${formatMoney(monthly)} per month (${type.cores} vCPU, ${type.memory} GB RAM, ${type.disk} GB disk, ${tib(price.included_traffic)} traffic included).`,
  );
  return monthly;
}

function ipv4Costs(plan: Plan, pricing: Pricing, location: string | undefined): void {
  const price = priceAt(pricing.primary_ips.find((p) => p.type === "ipv4")?.prices, location);
  if (price) {
    plan.costs.push(
      `Public IPv4: ${formatMoney(money(price.price_monthly))} per month (set public_net.enable_ipv4=false for IPv6-only).`,
    );
  }
}

async function addCosts(
  plan: Plan,
  profile: Profile,
  client: HetznerClient,
  op: CatalogOperation,
  args: Args,
  target: Resource | undefined,
): Promise<void> {
  const pricing = await getPricing(profile, client);
  const location = str(args.location) ?? target?.location?.name;
  const serverType = target?.server_type as ServerType | undefined;

  switch (op.id) {
    case "create_server": {
      const type = await findServerType(profile, client, args.server_type);
      if (!type) {
        plan.blockers.push(`Unknown server type "${String(args.server_type)}".`);
        return;
      }
      serverTypeCosts(plan, type, location);
      const publicNet = args.public_net as { enable_ipv4?: boolean } | undefined;
      if (publicNet?.enable_ipv4 !== false) ipv4Costs(plan, pricing, location);
      return;
    }
    case "change_server_type": {
      const type = await findServerType(profile, client, args.server_type);
      if (!type) {
        plan.blockers.push(`Unknown server type "${String(args.server_type)}".`);
        return;
      }
      const next = serverTypeCosts(plan, type, location);
      const current = money(priceAt(serverType?.prices, location)?.price_monthly);
      if (next && serverType) {
        plan.costs.push(
          `Change from ${serverType.name} (current list price ${formatMoney(current)}) → difference ${(next.net - current.net).toFixed(2)} € net per month.`,
        );
      }
      return;
    }
    case "enable_server_backup": {
      const base = money(priceAt(serverType?.prices, location)?.price_monthly);
      const percent = Number(pricing.server_backup.percentage);
      plan.costs.push(
        `Backups: +${formatMoney(scaleMoney(base, percent / 100))} per month (${percent} % of the server price).`,
      );
      return;
    }
    case "create_server_image": {
      const perGb = money(pricing.image.price_per_gb_month);
      const size = num(target?.primary_disk_size) ?? 0;
      plan.costs.push(
        `Snapshot storage: ${formatMoney(perGb)} per GB and month; up to ${formatMoney(scaleMoney(perGb, size))} for ${size} GB.`,
      );
      return;
    }
    case "create_volume":
    case "resize_volume": {
      const perGb = money(pricing.volume.price_per_gb_month);
      const size =
        Number(args.size ?? 0) - Number(op.id === "resize_volume" ? (target?.size ?? 0) : 0);
      plan.costs.push(`Volume: +${size} GB → +${formatMoney(scaleMoney(perGb, size))} per month.`);
      return;
    }
    case "create_primary_ip": {
      const prices = pricing.primary_ips.find((p) => p.type === args.type)?.prices;
      const price = priceAt(prices, location);
      if (price)
        plan.costs.push(
          `Primary ${String(args.type)}: ${formatMoney(money(price.price_monthly))} per month.`,
        );
      return;
    }
    case "create_floating_ip": {
      const prices = pricing.floating_ips.find((p) => p.type === args.type)?.prices;
      const price = priceAt(prices, str(args.home_location));
      if (price)
        plan.costs.push(
          `Floating ${String(args.type)}: ${formatMoney(money(price.price_monthly))} per month.`,
        );
      return;
    }
    case "create_load_balancer":
    case "change_load_balancer_type": {
      const type = pricing.load_balancer_types.find((t) => t.name === args.load_balancer_type);
      const price = priceAt(type?.prices, location);
      if (price) {
        plan.costs.push(
          `Load Balancer ${type?.name} in ${location}: ${formatMoney(money(price.price_monthly))} per month.`,
        );
      } else {
        plan.warnings.push("Could not determine the Load Balancer price for this type/location.");
      }
      return;
    }
    case "create_storage_box":
    case "change_storage_box_type": {
      const { storage_box_types: types } = (await client.call("list_storage_box_types")) as {
        storage_box_types: StorageBoxType[];
      };
      const type = types.find(
        (t) => t.name === args.storage_box_type || t.id === Number(args.storage_box_type),
      );
      const price = priceAt(type?.prices, location);
      if (price) {
        const setup = money(price.setup_fee);
        plan.costs.push(
          `Storage Box ${type?.name} in ${location}: ${formatMoney(money(price.price_monthly))} per month` +
            (setup.net ? `, one-time setup ${formatMoney(setup)}.` : "."),
        );
      }
      return;
    }
  }
}

/**
 * Evaluates a planned operation without executing it: mode and label scope, protection flags,
 * documented consequences, costs, orderability and loss of legacy prices.
 */
export async function preflight(
  profile: Profile,
  client: HetznerClient,
  op: CatalogOperation,
  args: Args,
  signal?: AbortSignal,
): Promise<Plan> {
  const { billable, reviewed } = classify(op);
  const risk = riskFor(op, args);
  const plan: Plan = {
    operation: op.id,
    request: `${op.method} ${op.path}`,
    profile: profile.name,
    mode: profile.mode,
    risk,
    billable,
    reviewed,
    costs: [],
    warnings: [],
    blockers: [],
  };

  if (!modeAllows(profile.mode, risk)) {
    const needed = risk === "destructive" ? '"full"' : '"read-write" or "full"';
    plan.blockers.push(
      `Profile "${profile.name}" runs in mode "${profile.mode}"; ${op.id} is ${risk} and needs mode ${needed} (HETZNER_MCP_MODE or the profile's "mode" in the config file).`,
    );
  }
  if (!reviewed) {
    plan.warnings.push(
      "New Hetzner operation that has not been reviewed yet; treated as destructive.",
    );
  }
  if (op.deprecated) plan.warnings.push("Hetzner marks this operation as deprecated.");
  const note = NOTES[op.id];
  if (note) plan.warnings.push(note);

  const target = await loadTarget(client, op, args, signal);
  const resource = target?.resource;
  if (target && resource) {
    plan.target = { type: target.type, id: resource.id, name: resource.name };
    const selector = profile.writeLabelSelector;
    if (selector && !matchesSelector(resource.labels ?? {}, selector)) {
      plan.blockers.push(
        `${target.type} "${resource.name ?? resource.id}" does not match the profile's write scope "${selector}".`,
      );
    }
    if (op.method === "DELETE" && resource.protection?.delete) {
      plan.blockers.push(
        `Delete protection is enabled for "${resource.name ?? resource.id}". Disable it first via change_${target.type}_protection.`,
      );
    }
    if (op.id === "rebuild_server" && resource.protection?.rebuild) {
      plan.blockers.push(`Rebuild protection is enabled for "${resource.name ?? resource.id}".`);
    }
    const legacyRelevant = ["change_server_type", "delete_server"].includes(op.id);
    if (legacyRelevant && mayHaveLegacyPrice(resource.created)) {
      plan.warnings.push(
        `Created ${resource.created?.slice(0, 10)}, before the price change of ${PRICE_CHANGES.legacyCutoff}: it may still be billed at the previous, lower price. ` +
          `${op.id === "delete_server" ? "A replacement server" : "After resizing, the server"} is billed at the current list price (${PRICE_CHANGES.source}).`,
      );
    }
  }

  if (billable && op.api !== "robot") await addCosts(plan, profile, client, op, args, resource);
  return plan;
}

export function renderPlan(plan: Plan, args: Args): string {
  const section = (title: string, items: string[]) =>
    items.length ? `\n${title}:\n${items.map((i) => `- ${i}`).join("\n")}` : "";
  const target = plan.target
    ? `\nTarget: ${plan.target.type} ${String(plan.target.id)}${plan.target.name ? ` ("${plan.target.name}")` : ""}`
    : "";
  return (
    `Plan for ${plan.operation} (${plan.request}), profile "${plan.profile}" (mode ${plan.mode})\n` +
    `Risk: ${plan.risk}${plan.billable ? ", creates or changes recurring costs" : ""}${plan.reviewed ? "" : ", NOT REVIEWED"}` +
    target +
    section("Costs", plan.costs) +
    section("Warnings", plan.warnings) +
    section("Blocked", plan.blockers) +
    `\nArguments: ${JSON.stringify(args)}`
  );
}
