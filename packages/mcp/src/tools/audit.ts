import type { HetznerClient } from "@joerndyherrn/hetzner-sdk";
import type { Context } from "../context.js";
import { table } from "../format.js";
import { SENSITIVE_PORTS } from "../knowledge.js";
import { labelSelectorParam, profileParam, str, type ToolDef, tool } from "./common.js";
import { type Inventory, isOwnedIp, loadInventory, ownedIps, type RRSet } from "./data.js";

export type Severity = "high" | "medium" | "low" | "info";

export interface Finding {
  severity: Severity;
  check: string;
  resource: string;
  issue: string;
  fix: string;
}

const ORDER: Severity[] = ["high", "medium", "low", "info"];
const WORLD = new Set(["0.0.0.0/0", "::/0"]);
const DAY = 86_400_000;
const PROD = /^(prod|production|live)$/i;

const covers = (spec: string | null | undefined, port: number): boolean => {
  if (!spec || spec === "any") return true;
  const [from, to] = spec.split("-").map(Number);
  return to === undefined ? from === port : port >= from! && port <= to;
};

const names = (items: { name: string }[], max = 8) =>
  items.length > max
    ? `${items
        .slice(0, max)
        .map((i) => i.name)
        .join(", ")} and ${items.length - max} more`
    : items.map((i) => i.name).join(", ");

/** Rule-based checks on an inventory. Pure function, so it is easy to test. */
export function auditInventory(
  inv: Inventory,
  rrsets: Map<string, RRSet[]> = new Map(),
  now = Date.now(),
): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);
  const serverName = new Map(inv.servers.map((s) => [s.id, s.name]));

  for (const fw of inv.firewalls) {
    const targets = fw.applied_to.flatMap((a) =>
      a.type === "server" && a.server
        ? [serverName.get(a.server.id) ?? String(a.server.id)]
        : (a.applied_to_resources ?? []).map(
            (r) => serverName.get(r.server?.id ?? -1) ?? "label target",
          ),
    );
    if (!targets.length) {
      add({
        severity: "info",
        check: "firewall-unused",
        resource: `firewall ${fw.name}`,
        issue: "Firewall is not applied to any resource.",
        fix: "Apply it (apply_firewall_to_resources) or delete it.",
      });
      continue;
    }
    for (const rule of fw.rules) {
      if (rule.direction !== "in" || !(rule.protocol === "tcp" || rule.protocol === "udp"))
        continue;
      if (!(rule.source_ips ?? []).some((ip) => WORLD.has(ip))) continue;
      const exposed = SENSITIVE_PORTS.filter((p) => covers(rule.port, p.port));
      if (exposed.length > 3) {
        add({
          severity: "high",
          check: "firewall-exposure",
          resource: `firewall ${fw.name} → ${targets.join(", ")}`,
          issue: `${rule.protocol} ports ${rule.port ?? "all"} are open to the whole internet.`,
          fix: "Restrict the rule to the ports and source IPs you actually need (set_firewall_rules).",
        });
        continue;
      }
      for (const p of exposed) {
        add({
          severity: p.severity,
          check: "firewall-exposure",
          resource: `firewall ${fw.name} → ${targets.join(", ")}`,
          issue: `${p.service} (${rule.protocol}/${p.port}) is reachable from the whole internet.`,
          fix:
            p.port === 22
              ? "Limit SSH to your own IPs or a VPN/bastion; use keys only."
              : "Remove the public rule; reach the service through a private network or VPN.",
        });
      }
    }
  }

  const exposedServers = inv.servers.filter(
    (s) => (s.public_net.ipv4 || s.public_net.ipv6) && !s.public_net.firewalls?.length,
  );
  if (exposedServers.length) {
    add({
      severity: "medium",
      check: "no-firewall",
      resource: names(exposedServers),
      issue: `${exposedServers.length} server(s) with public IPs have no Hetzner Cloud Firewall.`,
      fix: "Create a firewall with only the needed ports and apply it (or by label selector).",
    });
  }

  const unprotected = inv.servers.filter((s) => !s.protection.delete);
  const unprotectedProd = unprotected.filter((s) =>
    Object.values(s.labels ?? {}).some((v) => PROD.test(v)),
  );
  if (unprotectedProd.length) {
    add({
      severity: "medium",
      check: "delete-protection",
      resource: names(unprotectedProd),
      issue: "Production-labelled servers without delete protection.",
      fix: "Enable it with change_server_protection (delete=true, rebuild=true).",
    });
  } else if (unprotected.length) {
    add({
      severity: "low",
      check: "delete-protection",
      resource: names(unprotected),
      issue: `${unprotected.length} server(s) without delete protection.`,
      fix: "Enable delete/rebuild protection for servers that must not disappear.",
    });
  }

  const noBackups = inv.servers.filter((s) => !s.backup_window);
  if (noBackups.length) {
    add({
      severity: "low",
      check: "backups",
      resource: names(noBackups),
      issue: `${noBackups.length} server(s) without automatic backups.`,
      fix: "Enable backups (+20 % of the server price) or make sure another backup exists.",
    });
  }

  for (const s of inv.servers) {
    if (s.server_type.deprecation) {
      add({
        severity: "medium",
        check: "deprecated",
        resource: `server ${s.name}`,
        issue: `Server type ${s.server_type.name} is deprecated (unavailable after ${s.server_type.deprecation.unavailable_after.slice(0, 10)}).`,
        fix: "Plan a migration to a current server type (note: rescaling applies current prices).",
      });
    }
    if (s.image?.deprecation) {
      add({
        severity: "low",
        check: "deprecated",
        resource: `server ${s.name}`,
        issue: `Image ${s.image.name ?? s.image.description} is deprecated.`,
        fix: "Plan an OS upgrade; deprecated images stop being available for new servers.",
      });
    }
    if (s.rescue_enabled) {
      add({
        severity: "medium",
        check: "rescue-enabled",
        resource: `server ${s.name}`,
        issue: "Rescue mode is enabled; the next reboot boots into the rescue system.",
        fix: "Disable it with disable_server_rescue if not intended.",
      });
    }
  }

  const idle = [
    ...inv.volumes.filter((v) => !v.server).map((v) => `volume ${v.name}`),
    ...inv.primaryIps.filter((ip) => !ip.assignee_id).map((ip) => `primary IP ${ip.ip}`),
    ...inv.floatingIps.filter((ip) => !ip.server).map((ip) => `floating IP ${ip.ip}`),
    ...inv.loadBalancers.filter((lb) => !lb.targets.length).map((lb) => `load balancer ${lb.name}`),
    ...inv.servers.filter((s) => s.status === "off").map((s) => `server ${s.name} (off)`),
  ];
  if (idle.length) {
    add({
      severity: "low",
      check: "idle-resources",
      resource:
        idle.slice(0, 10).join(", ") + (idle.length > 10 ? ` and ${idle.length - 10} more` : ""),
      issue: `${idle.length} idle resource(s) that are billed without being used.`,
      fix: "Delete or reassign them; see hetzner_costs for the amounts.",
    });
  }

  for (const cert of inv.certificates) {
    const expires = cert.not_valid_after ? Date.parse(cert.not_valid_after) : Number.NaN;
    if (cert.status?.renewal === "failed") {
      add({
        severity: "high",
        check: "certificate",
        resource: `certificate ${cert.name}`,
        issue: "Automatic renewal failed.",
        fix: "Check that the domains still point to the load balancer; retry_certificate.",
      });
    } else if (cert.type === "uploaded" && expires - now < 21 * DAY) {
      add({
        severity: expires < now ? "high" : "medium",
        check: "certificate",
        resource: `certificate ${cert.name}`,
        issue: `Uploaded certificate ${expires < now ? "expired" : "expires"} on ${cert.not_valid_after?.slice(0, 10)}.`,
        fix: "Upload a renewed certificate or switch to a managed certificate.",
      });
    }
  }

  const owned = ownedIps(inv);
  for (const [zone, sets] of rrsets) {
    for (const set of sets) {
      for (const record of set.records) {
        if (isOwnedIp(record.value, owned)) continue;
        add({
          severity: "medium",
          check: "dns-foreign-ip",
          resource: `${set.name === "@" ? zone : `${set.name}.${zone}`} ${set.type}`,
          issue: `Points to ${record.value}, which is not an IP of this project.`,
          fix: "If the IP used to belong to you (deleted server), remove or update the record: dangling records allow subdomain takeover. Ignore if it points to another provider on purpose.",
        });
      }
    }
  }

  return findings.sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
}

/** A/AAAA records of up to 25 primary zones. */
async function loadAddressRecords(
  client: HetznerClient,
  inv: Inventory,
  signal?: AbortSignal,
): Promise<Map<string, RRSet[]>> {
  const zones = inv.zones.filter((z) => z.mode === "primary").slice(0, 25);
  const entries = await Promise.all(
    zones.map(async (zone) => {
      const page = await client.paginate<RRSet>(
        "list_zone_rrsets",
        { path: { id_or_name: zone.id }, query: { type: ["A", "AAAA"] } },
        { maxItems: 500, signal },
      );
      return [zone.name, page.items] as const;
    }),
  );
  return new Map(entries);
}

export function auditTools(ctx: Context): ToolDef[] {
  return [
    tool({
      name: "hetzner_audit",
      title: "Security and hygiene audit",
      description:
        "Read-only audit of a project: sensitive ports open to the internet, servers without firewall, missing delete protection and backups, deprecated server types/images, rescue mode, idle billed resources, certificate problems and DNS records pointing to IPs the project does not own (dangling DNS).",
      properties: { profile: profileParam, label_selector: labelSelectorParam },
      run: async (args, signal) => {
        const { profile, client } = ctx.clientFor(str(args.profile), "cloud");
        const inv = await loadInventory(client, {
          labelSelector: str(args.label_selector),
          signal,
        });
        const records = await loadAddressRecords(client, inv, signal);
        const findings = auditInventory(inv, records);
        const counts = Object.fromEntries(
          ORDER.map((s) => [s, findings.filter((f) => f.severity === s).length]),
        );
        const summary = `Audit of profile "${profile.name}": ${ORDER.map((s) => `${counts[s]} ${s}`).join(", ")}.`;
        const text = findings.length
          ? `${summary}\n\n${table(
              ["severity", "check", "resource", "issue", "fix"],
              findings.map((f) => [f.severity, f.check, f.resource, f.issue, f.fix]),
            )}`
          : `${summary}\n\nNo findings.`;
        return { text, data: { counts, findings } };
      },
    }),
  ];
}
