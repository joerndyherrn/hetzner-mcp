import { getCatalog } from "@joerndyherrn/hetzner-sdk";
import type { Profile } from "../config.js";
import type { Context } from "../context.js";
import { type Cell, table } from "../format.js";
import { VERSION } from "../version.js";
import {
  type Args,
  describeError,
  LOCAL_READ_HINTS,
  labelSelectorParam,
  profileParam,
  str,
  type ToolDef,
  tool,
} from "./common.js";
import { INVENTORY_KINDS, type Inventory, type InventoryKind, loadInventory } from "./data.js";

const labels = (l: Record<string, string> | undefined) =>
  Object.entries(l ?? {})
    .map(([k, v]) => (v ? `${k}=${v}` : k))
    .join(", ");
const flags = (p: { delete?: boolean; rebuild?: boolean } | undefined) =>
  [p?.delete && "delete", p?.rebuild && "rebuild"].filter(Boolean).join("+") || "none";

/** Markdown sections per resource kind; empty kinds are omitted. */
export function renderInventory(inv: Inventory): string {
  const serverName = new Map(inv.servers.map((s) => [s.id, s.name]));
  const sections: [string, string[], Cell[][]][] = [
    [
      "Servers",
      ["name", "id", "type", "location", "status", "ipv4", "labels", "protection", "created"],
      inv.servers.map((s) => [
        s.name,
        s.id,
        s.server_type.name,
        s.location.name,
        s.status,
        s.public_net.ipv4?.ip,
        labels(s.labels),
        flags(s.protection),
        s.created.slice(0, 10),
      ]),
    ],
    [
      "Volumes",
      ["name", "id", "size GB", "location", "attached to", "protection"],
      inv.volumes.map((v) => [
        v.name,
        v.id,
        v.size,
        v.location.name,
        v.server ? (serverName.get(v.server) ?? v.server) : "—",
        flags(v.protection),
      ]),
    ],
    [
      "Primary IPs",
      ["ip", "type", "location", "assigned to", "auto_delete"],
      inv.primaryIps.map((ip) => [
        ip.ip,
        ip.type,
        ip.location.name,
        ip.assignee_id ? (serverName.get(ip.assignee_id) ?? ip.assignee_id) : "—",
        String(ip.auto_delete),
      ]),
    ],
    [
      "Floating IPs",
      ["ip", "type", "home", "server"],
      inv.floatingIps.map((ip) => [
        ip.ip,
        ip.type,
        ip.home_location.name,
        ip.server ? (serverName.get(ip.server) ?? ip.server) : "—",
      ]),
    ],
    [
      "Load Balancers",
      ["name", "type", "location", "targets", "ipv4"],
      inv.loadBalancers.map((lb) => [
        lb.name,
        lb.load_balancer_type.name,
        lb.location.name,
        lb.targets.length,
        lb.public_net.ipv4?.ip,
      ]),
    ],
    [
      "Networks",
      ["name", "ip_range", "subnets", "servers"],
      inv.networks.map((n) => [n.name, n.ip_range, n.subnets.length, n.servers.length]),
    ],
    [
      "Firewalls",
      ["name", "rules", "applied to"],
      inv.firewalls.map((f) => [f.name, f.rules.length, f.applied_to.length]),
    ],
    [
      "Certificates",
      ["name", "type", "domains", "valid until"],
      inv.certificates.map((c) => [
        c.name,
        c.type,
        c.domain_names.join(", "),
        c.not_valid_after?.slice(0, 10),
      ]),
    ],
    [
      "Snapshots",
      ["description", "id", "size GB", "created"],
      inv.snapshots.map((i) => [
        i.description,
        i.id,
        i.image_size?.toFixed(1),
        i.created.slice(0, 10),
      ]),
    ],
    ["DNS zones", ["name", "mode", "ttl"], inv.zones.map((z) => [z.name, z.mode, z.ttl])],
    [
      "Storage Boxes",
      ["name", "type", "location", "used GB", "status"],
      inv.storageBoxes.map((b) => [
        b.name,
        b.storage_box_type.name,
        b.location.name,
        b.stats ? (b.stats.size / 2 ** 30).toFixed(1) : undefined,
        b.status,
      ]),
    ],
    [
      "Dedicated servers (Robot)",
      ["number", "name", "product", "dc", "ip", "status", "paid until", "cancelled"],
      inv.robotServers.map((s) => [
        s.server_number,
        s.server_name,
        s.product,
        s.dc,
        s.server_ip,
        s.status,
        s.paid_until,
        s.cancelled ? "yes" : "",
      ]),
    ],
  ];
  return sections
    .filter(([, , rows]) => rows.length)
    .map(([title, headers, rows]) => `### ${title} (${rows.length})\n${table(headers, rows)}`)
    .concat(inv.notes.map((n) => `Note: ${n}`))
    .join("\n\n");
}

const counts = (inv: Inventory) =>
  Object.fromEntries(INVENTORY_KINDS.map((k) => [k, (inv[k] as unknown[]).length]));

export function inventoryTools(ctx: Context): ToolDef[] {
  return [
    tool({
      name: "hetzner_profiles",
      title: "List configured Hetzner profiles",
      description:
        "Lists the configured profiles (projects/accounts), which APIs each can reach and its permission mode. Never shows secrets.",
      hints: LOCAL_READ_HINTS,
      run: async () => {
        const profiles = [...ctx.settings.profiles.values()];
        const { specs, operations } = getCatalog();
        const apis = (p: Profile) =>
          [p.token && "cloud", (p.hetznerToken ?? p.token) && "storage boxes", p.robot && "robot"]
            .filter(Boolean)
            .join(", ");
        const text = profiles.length
          ? table(
              ["profile", "default", "apis", "mode", "write scope", "source"],
              profiles.map((p) => [
                p.name,
                p.name === ctx.settings.defaultProfile ? "yes" : "",
                apis(p),
                p.mode,
                p.writeLabelSelector ?? "—",
                p.source,
              ]),
            )
          : "No profiles configured. Set HCLOUD_TOKEN or create ~/.config/hetzner-mcp/config.json.";
        const catalog = Object.entries(specs)
          .map(([api, s]) => `${api}: ${s?.title} (${s?.sha256.slice(0, 12)})`)
          .join("; ");
        return `${text}\n\nhetzner-mcp ${VERSION}, ${operations.length} operations. Specs: ${catalog}`;
      },
    }),
    tool({
      name: "hetzner_inventory",
      title: "Inventory of Hetzner resources",
      description:
        "Overview of servers, volumes, IPs, load balancers, networks, firewalls, certificates, snapshots, DNS zones and Storage Boxes of one or all profiles, as compact tables.",
      properties: {
        profile: profileParam,
        all_profiles: { type: "boolean", description: "Include every profile with a Cloud token" },
        label_selector: labelSelectorParam,
        kinds: {
          type: "array",
          items: { type: "string", enum: INVENTORY_KINDS },
          description: "Only these resource kinds (default: all)",
        },
      },
      run: async (args: Args, signal) => {
        const selected =
          args.all_profiles === true
            ? [...ctx.settings.profiles.values()]
            : [ctx.profile(str(args.profile))];
        const parts: string[] = [];
        const data: Record<string, unknown> = {};
        for (const profile of selected) {
          try {
            const inv = await loadInventory(ctx.client(profile), {
              labelSelector: str(args.label_selector),
              kinds: args.kinds as InventoryKind[] | undefined,
              signal,
            });
            parts.push(
              `## Profile ${profile.name}\n\n${renderInventory(inv) || "No resources found."}`,
            );
            data[profile.name] = counts(inv);
          } catch (error) {
            // With several profiles, one broken token must not hide the others.
            if (selected.length === 1) throw error;
            parts.push(`## Profile ${profile.name}\n\nNot available: ${describeError(error)}`);
            data[profile.name] = { error: describeError(error) };
          }
        }
        return { text: parts.join("\n\n"), data: { counts: data } };
      },
    }),
  ];
}
