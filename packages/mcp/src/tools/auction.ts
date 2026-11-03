import type { CallResult } from "@joerndyherrn/hetzner-sdk";
import { type Context, UserError } from "../context.js";
import { table } from "../format.js";
import { num, profileParam, str, type ToolDef, tool } from "./common.js";

type MarketProduct = NonNullable<CallResult<"robot_list_market_products">[number]["product"]>;

/** Undocumented JSON behind hetzner.com/sb, used when no Robot credentials are configured. */
export const PUBLIC_FEED = "https://www.hetzner.com/_resources/app/data/app/live_data_sb.json";

/** Normalised offer from either the Robot API or the public website feed. */
export interface Offer {
  id: number;
  cpu: string;
  benchmark?: number;
  memoryGb: number;
  ecc: boolean;
  disks: string;
  diskGb: number;
  diskCount: number;
  nvme: boolean;
  hdd: boolean;
  datacenter: string;
  priceMonthly: number;
  priceSetup: number;
  ipv4Monthly?: number;
  fixedPrice: boolean;
  nextReductionSeconds?: number;
}

export function fromRobot(p: MarketProduct): Offer {
  const description = [p.hdd_text, ...(p.description ?? [])].join(" ");
  return {
    id: p.id ?? 0,
    cpu: p.cpu ?? "",
    benchmark: p.cpu_benchmark,
    memoryGb: p.memory_size ?? 0,
    ecc: /\becc\b/i.test(description),
    disks: p.hdd_text ?? "",
    diskGb: (p.hdd_size ?? 0) * (p.hdd_count ?? 1),
    diskCount: p.hdd_count ?? 0,
    nvme: /nvme/i.test(p.hdd_text ?? ""),
    hdd: /\bhdd\b/i.test(p.hdd_text ?? ""),
    datacenter: p.datacenter ?? "",
    priceMonthly: Number(p.price),
    priceSetup: Number(p.price_setup ?? 0),
    fixedPrice: p.fixed_price ?? false,
    nextReductionSeconds: p.next_reduce,
  };
}

interface FeedServer {
  Id: number;
  Hardware: {
    CPU: { Name: string };
    RAM: { Size: number; ecc?: boolean };
    Storage: {
      RealSize: number;
      Amount: number;
      Disks?: string[];
      Details?: { nvme?: number[]; hdd?: number[] };
    };
  };
  Prices: { monthly: { EUR: number }; setup?: { EUR: number }; fixed?: boolean };
  IPPrices?: { monthly?: { EUR: number } };
  Details?: { Datacenter?: { Name?: string } };
  Timer?: { ReduceNext?: number };
}

export function fromFeed(s: FeedServer): Offer {
  const storage = s.Hardware.Storage;
  return {
    id: s.Id,
    cpu: s.Hardware.CPU.Name,
    memoryGb: s.Hardware.RAM.Size,
    ecc: s.Hardware.RAM.ecc === true,
    disks: (storage.Disks ?? []).join(", "),
    diskGb: storage.RealSize,
    diskCount: storage.Amount,
    nvme: (storage.Details?.nvme?.length ?? 0) > 0,
    hdd: (storage.Details?.hdd?.length ?? 0) > 0,
    datacenter: s.Details?.Datacenter?.Name ?? "",
    priceMonthly: s.Prices.monthly.EUR,
    priceSetup: s.Prices.setup?.EUR ?? 0,
    ipv4Monthly: s.IPPrices?.monthly?.EUR,
    fixedPrice: s.Prices.fixed === true,
    nextReductionSeconds: s.Timer?.ReduceNext,
  };
}

export interface AuctionQuery {
  maxPrice?: number;
  minMemoryGb?: number;
  minDiskGb?: number;
  minDisks?: number;
  cpu?: string;
  datacenter?: string;
  ecc?: boolean;
  nvme?: boolean;
  noHdd?: boolean;
  sort?: "price" | "memory" | "disk" | "benchmark" | "value";
}

const SORTERS: Record<NonNullable<AuctionQuery["sort"]>, (a: Offer, b: Offer) => number> = {
  price: (a, b) => a.priceMonthly - b.priceMonthly,
  memory: (a, b) => b.memoryGb - a.memoryGb || a.priceMonthly - b.priceMonthly,
  disk: (a, b) => b.diskGb - a.diskGb || a.priceMonthly - b.priceMonthly,
  benchmark: (a, b) => (b.benchmark ?? 0) - (a.benchmark ?? 0),
  // Benchmark per euro where available, otherwise RAM per euro.
  value: (a, b) =>
    (b.benchmark ?? b.memoryGb) / b.priceMonthly - (a.benchmark ?? a.memoryGb) / a.priceMonthly,
};

export function filterOffers(offers: Offer[], q: AuctionQuery): Offer[] {
  return offers
    .filter((o) => q.maxPrice === undefined || o.priceMonthly <= q.maxPrice)
    .filter((o) => o.memoryGb >= (q.minMemoryGb ?? 0) && o.diskGb >= (q.minDiskGb ?? 0))
    .filter((o) => o.diskCount >= (q.minDisks ?? 0))
    .filter((o) => !q.cpu || o.cpu.toLowerCase().includes(q.cpu.toLowerCase()))
    .filter(
      (o) => !q.datacenter || o.datacenter.toUpperCase().startsWith(q.datacenter.toUpperCase()),
    )
    .filter((o) => (!q.ecc || o.ecc) && (!q.nvme || o.nvme) && (!q.noHdd || !o.hdd))
    .sort(SORTERS[q.sort ?? "price"]);
}

const duration = (seconds?: number) =>
  seconds === undefined
    ? ""
    : seconds < 3600
      ? `${Math.round(seconds / 60)} min`
      : `${Math.round(seconds / 3600)} h`;

export function auctionTools(ctx: Context): ToolDef[] {
  const doFetch = ctx.fetch ?? globalThis.fetch;

  async function loadOffers(profileName: string | undefined, source: string, signal?: AbortSignal) {
    const profile = ctx.settings.profiles.get(profileName ?? ctx.settings.defaultProfile ?? "");
    const useRobot = source === "robot" || (source === "auto" && profile?.robot !== undefined);
    if (useRobot) {
      const { client } = ctx.clientFor(profileName, "robot");
      const page = await client.paginate<{ product: MarketProduct }>(
        "robot_list_market_products",
        {},
        { signal },
      );
      return {
        offers: page.items.map((i) => fromRobot(i.product)),
        source: "Robot API (prices excl. VAT)",
      };
    }
    const response = await doFetch(PUBLIC_FEED, {
      headers: { "user-agent": "hetzner-mcp" },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(20_000)])
        : AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new UserError(`Server auction feed: HTTP ${response.status}`);
    const data = (await response.json()) as { server?: FeedServer[] };
    return {
      offers: (data.server ?? []).map(fromFeed),
      source: "public hetzner.com auction feed (undocumented; prices as shown on the website)",
    };
  }

  return [
    tool({
      name: "hetzner_auction_search",
      title: "Search the Hetzner server auction",
      description:
        "Searches the server auction (Serverbörse) for dedicated servers by monthly price, RAM, disks, CPU, datacenter, ECC and NVMe, sorted by price, size, benchmark or value. Uses the Robot API when Robot credentials are configured, otherwise the public hetzner.com feed. Read-only; ordering is not supported.",
      properties: {
        max_price: { type: "number", description: "Maximum monthly price in EUR" },
        min_memory_gb: { type: "integer" },
        min_disk_gb: { type: "integer", description: "Minimum total disk capacity in GB" },
        min_disks: { type: "integer" },
        cpu: { type: "string", description: 'Substring of the CPU model, e.g. "Ryzen", "E-2276G"' },
        datacenter: { type: "string", description: 'Datacenter prefix, e.g. "FSN", "NBG", "HEL"' },
        ecc: { type: "boolean", description: "Only offers with ECC memory" },
        nvme: { type: "boolean", description: "Only offers with NVMe SSDs" },
        no_hdd: { type: "boolean", description: "Exclude offers with spinning disks" },
        sort: {
          type: "string",
          enum: ["price", "memory", "disk", "benchmark", "value"],
          default: "price",
        },
        source: { type: "string", enum: ["auto", "robot", "website"], default: "auto" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        profile: profileParam,
      },
      run: async (args, signal) => {
        const { offers, source } = await loadOffers(
          str(args.profile),
          str(args.source) ?? "auto",
          signal,
        );
        const matches = filterOffers(offers, {
          maxPrice: num(args.max_price),
          minMemoryGb: num(args.min_memory_gb),
          minDiskGb: num(args.min_disk_gb),
          minDisks: num(args.min_disks),
          cpu: str(args.cpu),
          datacenter: str(args.datacenter),
          ecc: args.ecc === true,
          nvme: args.nvme === true,
          noHdd: args.no_hdd === true,
          sort: str(args.sort) as AuctionQuery["sort"],
        });
        const shown = matches.slice(0, num(args.limit) ?? 20);
        if (!shown.length)
          return `No auction offer matches (${offers.length} offers checked, source: ${source}).`;
        const rows = shown.map((o) => [
          o.id,
          o.cpu,
          o.benchmark,
          o.memoryGb,
          o.disks,
          o.datacenter,
          o.priceMonthly.toFixed(2),
          o.ipv4Monthly?.toFixed(2),
          o.priceSetup.toFixed(2),
          o.fixedPrice ? "fixed" : duration(o.nextReductionSeconds),
        ]);
        return {
          text:
            `${matches.length} of ${offers.length} offers match, showing ${shown.length}. Source: ${source}.\n\n` +
            table(
              [
                "id",
                "cpu",
                "benchmark",
                "RAM GB",
                "disks",
                "dc",
                "€/month",
                "+ IPv4",
                "setup €",
                "next price drop",
              ],
              rows,
            ) +
            "\n\nOrder in the Robot interface or on hetzner.com/sb; ordering through this server is intentionally not supported.",
          data: { source, total: offers.length, matches: shown },
        };
      },
    }),
  ];
}
