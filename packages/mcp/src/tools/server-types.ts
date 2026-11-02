import type { Context } from "../context.js";
import { table } from "../format.js";
import { num, profileParam, str, type ToolDef, tool } from "./common.js";
import { getPricing, getServerTypes, money, priceAt, type ServerType } from "./data.js";

export interface ServerTypeQuery {
  minCores?: number;
  minMemoryGb?: number;
  minDiskGb?: number;
  architecture?: string;
  cpuType?: string;
  location?: string;
  includeUnavailable?: boolean;
  includeDeprecated?: boolean;
}

export interface ServerTypeOffer {
  name: string;
  cores: number;
  memory: number;
  disk: number;
  architecture: string;
  cpuType: string;
  location: string;
  available: boolean;
  recommended: boolean;
  deprecated: boolean;
  monthlyNet: number;
  monthlyGross: number;
  hourlyNet: number;
}

/** One offer per server type and location, filtered and sorted by monthly price. */
export function findOffers(types: ServerType[], q: ServerTypeQuery): ServerTypeOffer[] {
  return types
    .filter(
      (t) =>
        t.cores >= (q.minCores ?? 0) &&
        t.memory >= (q.minMemoryGb ?? 0) &&
        t.disk >= (q.minDiskGb ?? 0),
    )
    .filter(
      (t) =>
        (!q.architecture || t.architecture === q.architecture) &&
        (!q.cpuType || t.cpu_type === q.cpuType),
    )
    .filter((t) => q.includeDeprecated || !t.deprecation)
    .flatMap((t) =>
      t.locations
        .filter((l) => !q.location || l.name === q.location)
        .filter((l) => q.includeUnavailable || l.available)
        .map((l) => {
          const price = priceAt(t.prices, l.name);
          const monthly = money(price?.price_monthly);
          return {
            name: t.name,
            cores: t.cores,
            memory: t.memory,
            disk: t.disk,
            architecture: t.architecture,
            cpuType: t.cpu_type,
            location: l.name,
            available: l.available,
            recommended: l.recommended,
            deprecated: Boolean(t.deprecation || l.deprecation),
            monthlyNet: monthly.net,
            monthlyGross: monthly.gross,
            hourlyNet: money(price?.price_hourly).net,
          };
        }),
    )
    .sort((a, b) => a.monthlyNet - b.monthlyNet || a.name.localeCompare(b.name));
}

export function serverTypeTools(ctx: Context): ToolDef[] {
  return [
    tool({
      name: "hetzner_server_types",
      title: "Find server types by requirements, price and availability",
      description:
        "Lists Hetzner Cloud server types matching minimum vCPU/RAM/disk, architecture and CPU type, with monthly price per location and whether the type is currently orderable there. Sorted by price; use it before creating or resizing servers.",
      properties: {
        min_cores: { type: "integer", minimum: 1 },
        min_memory_gb: { type: "number", minimum: 0 },
        min_disk_gb: { type: "integer", minimum: 0 },
        architecture: { type: "string", enum: ["x86", "arm"] },
        cpu_type: { type: "string", enum: ["shared", "dedicated"] },
        location: {
          type: "string",
          description: "Location name, e.g. fsn1, nbg1, hel1, ash, hil, sin",
        },
        include_unavailable: {
          type: "boolean",
          description: "Also list types that are currently sold out",
        },
        include_deprecated: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        profile: profileParam,
      },
      run: async (args) => {
        const { profile, client } = ctx.clientFor(str(args.profile), "cloud");
        const [types, pricing] = await Promise.all([
          getServerTypes(profile, client),
          getPricing(profile, client),
        ]);
        const offers = findOffers(types, {
          minCores: num(args.min_cores),
          minMemoryGb: num(args.min_memory_gb),
          minDiskGb: num(args.min_disk_gb),
          architecture: str(args.architecture),
          cpuType: str(args.cpu_type),
          location: str(args.location),
          includeUnavailable: args.include_unavailable === true,
          includeDeprecated: args.include_deprecated === true,
        });
        const shown = offers.slice(0, num(args.limit) ?? 25);
        const ipv4 = (location: string) =>
          money(
            priceAt(pricing.primary_ips.find((p) => p.type === "ipv4")?.prices, location)
              ?.price_monthly,
          ).net;
        if (!shown.length)
          return "No server type matches these requirements (or none is orderable right now).";
        const text = table(
          [
            "type",
            "vCPU",
            "RAM GB",
            "disk GB",
            "arch",
            "cpu",
            "location",
            "orderable",
            "€ net/month",
            "+ IPv4",
          ],
          shown.map((o) => [
            `${o.name}${o.deprecated ? " (deprecated)" : ""}`,
            o.cores,
            o.memory,
            o.disk,
            o.architecture,
            o.cpuType,
            o.location,
            o.available ? "yes" : "sold out",
            o.monthlyNet.toFixed(2),
            ipv4(o.location).toFixed(2),
          ]),
        );
        return {
          text: `${text}\n\n${offers.length} matching offers, cheapest first. Prices are list prices excl. VAT (${Number(pricing.vat_rate)} %).`,
          data: { offers: shown },
        };
      },
    }),
  ];
}
