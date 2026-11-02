import type { Context } from "../context.js";
import { table } from "../format.js";
import { mayHaveLegacyPrice, PRICE_CHANGES } from "../knowledge.js";
import { labelSelectorParam, profileParam, str, type ToolDef, tool } from "./common.js";
import {
  addMoney,
  formatMoney,
  getPricing,
  type Inventory,
  loadInventory,
  type Money,
  money,
  type Pricing,
  priceAt,
  scaleMoney,
  ZERO,
} from "./data.js";

export interface CostLine {
  kind: string;
  name: string;
  location?: string;
  monthly: Money;
  /** Cost that buys nothing (unused IPs and volumes, stopped servers, old snapshots). */
  waste?: string;
  note?: string;
}

const DAY = 86_400_000;

/** Estimates monthly costs from current list prices and the loaded inventory. */
export function estimateCosts(inv: Inventory, pricing: Pricing, now = Date.now()): CostLine[] {
  const lines: CostLine[] = [];
  const backupShare = Number(pricing.server_backup.percentage) / 100;
  const perGbVolume = money(pricing.volume.price_per_gb_month);
  const perGbImage = money(pricing.image.price_per_gb_month);
  const ipPrice = (
    list: Pricing["primary_ips"] | Pricing["floating_ips"],
    type: string,
    location?: string,
  ) => money(priceAt(list.find((p) => p.type === type)?.prices, location)?.price_monthly);

  for (const s of inv.servers) {
    const location = s.location.name;
    const base = money(priceAt(s.server_type.prices, location)?.price_monthly);
    lines.push({
      kind: "server",
      name: `${s.name} (${s.server_type.name})`,
      location,
      monthly: base,
      waste: s.status === "off" ? "powered off but still billed" : undefined,
      note: mayHaveLegacyPrice(s.created)
        ? `created ${s.created.slice(0, 10)}: may still be billed at the pre-${PRICE_CHANGES.legacyCutoff} price`
        : undefined,
    });
    if (s.backup_window) {
      lines.push({
        kind: "backups",
        name: s.name,
        location,
        monthly: scaleMoney(base, backupShare),
      });
    }
  }
  for (const v of inv.volumes) {
    lines.push({
      kind: "volume",
      name: `${v.name} (${v.size} GB)`,
      location: v.location.name,
      monthly: scaleMoney(perGbVolume, v.size),
      waste: v.server ? undefined : "not attached to any server",
    });
  }
  for (const ip of inv.primaryIps) {
    lines.push({
      kind: `primary ${ip.type}`,
      name: ip.ip,
      location: ip.location.name,
      monthly: ipPrice(pricing.primary_ips, ip.type, ip.location.name),
      waste: ip.assignee_id ? undefined : "not assigned",
    });
  }
  for (const ip of inv.floatingIps) {
    lines.push({
      kind: `floating ${ip.type}`,
      name: ip.ip,
      location: ip.home_location.name,
      monthly: ipPrice(pricing.floating_ips, ip.type, ip.home_location.name),
      waste: ip.server ? undefined : "not assigned",
    });
  }
  for (const lb of inv.loadBalancers) {
    const type = pricing.load_balancer_types.find((t) => t.name === lb.load_balancer_type.name);
    lines.push({
      kind: "load balancer",
      name: `${lb.name} (${lb.load_balancer_type.name})`,
      location: lb.location.name,
      monthly: money(priceAt(type?.prices, lb.location.name)?.price_monthly),
      waste: lb.targets.length ? undefined : "no targets",
    });
  }
  for (const image of inv.snapshots) {
    const ageDays = Math.floor((now - Date.parse(image.created)) / DAY);
    lines.push({
      kind: "snapshot",
      name: `${image.description || image.id} (${(image.image_size ?? 0).toFixed(1)} GB)`,
      monthly: scaleMoney(perGbImage, image.image_size ?? 0),
      waste: ageDays > 90 ? `${ageDays} days old` : undefined,
    });
  }
  for (const box of inv.storageBoxes) {
    lines.push({
      kind: "storage box",
      name: `${box.name} (${box.storage_box_type.name})`,
      location: box.location.name,
      monthly: money(priceAt(box.storage_box_type.prices, box.location.name)?.price_monthly),
    });
  }
  return lines;
}

const sum = (lines: CostLine[]) => lines.reduce((total, l) => addMoney(total, l.monthly), ZERO);

export function costTools(ctx: Context): ToolDef[] {
  return [
    tool({
      name: "hetzner_costs",
      title: "Estimate monthly Hetzner costs",
      description:
        "Estimates the monthly costs of a project per resource from current list prices: servers, backups, volumes, primary/floating IPs, load balancers, snapshots, Storage Boxes. Flags waste (unused IPs/volumes, stopped servers, old snapshots) and servers that may still have a legacy price.",
      properties: { profile: profileParam, label_selector: labelSelectorParam },
      run: async (args, signal) => {
        const { profile, client } = ctx.clientFor(str(args.profile), "cloud");
        const [inv, pricing] = await Promise.all([
          loadInventory(client, { labelSelector: str(args.label_selector), signal }),
          getPricing(profile, client),
        ]);
        const lines = estimateCosts(inv, pricing).sort((a, b) => b.monthly.net - a.monthly.net);
        const total = sum(lines);
        const wasted = lines.filter((l) => l.waste);
        const rows = lines.map((l) => [
          l.kind,
          l.name,
          l.location,
          l.monthly.net.toFixed(2),
          [l.waste && `⚠ ${l.waste}`, l.note].filter(Boolean).join("; "),
        ]);
        const text = [
          `Estimated monthly costs for profile "${profile.name}": ${formatMoney(total)}`,
          wasted.length
            ? `Possible savings: ${formatMoney(sum(wasted))} from ${wasted.length} unused or idle resources.`
            : "No idle resources found.",
          table(["kind", "resource", "location", "€ net/month", "notes"], rows),
          ...inv.notes.map((n) => `Note: ${n}`),
          "Estimate based on current list prices (VAT rate " +
            `${Number(pricing.vat_rate)} %). Not included: traffic overage, Object Storage, Robot/dedicated servers, ` +
            "one-time fees. Servers created before the price change may be billed lower than shown.",
        ].join("\n\n");
        return {
          text,
          data: {
            currency: pricing.currency,
            total,
            savings: sum(wasted),
            lines: lines.map((l) => ({ ...l, monthly: l.monthly })),
          },
        };
      },
    }),
  ];
}
