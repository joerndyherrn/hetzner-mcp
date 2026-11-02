import type {
  Certificate,
  Firewall,
  Inventory,
  LoadBalancer,
  Pricing,
  PrimaryIp,
  RRSet,
  Server,
  ServerType,
  Volume,
} from "../src/tools/data.js";

const price = (net: number) => ({ net: String(net), gross: String(+(net * 1.19).toFixed(4)) });

export const serverType = (name: string, over: Record<string, unknown> = {}): ServerType =>
  ({
    id: name.length,
    name,
    cores: 2,
    memory: 4,
    disk: 40,
    architecture: "x86",
    cpu_type: "shared",
    category: "cost_optimized",
    deprecation: null,
    locations: [
      { id: 1, name: "fsn1", available: true, recommended: true, deprecation: null },
      { id: 2, name: "nbg1", available: false, recommended: false, deprecation: null },
    ],
    prices: [
      {
        location: "fsn1",
        price_monthly: price(5.49),
        price_hourly: price(0.009),
        included_traffic: 20 * 2 ** 40,
        price_per_tb_traffic: price(1),
      },
      {
        location: "nbg1",
        price_monthly: price(5.49),
        price_hourly: price(0.009),
        included_traffic: 20 * 2 ** 40,
        price_per_tb_traffic: price(1),
      },
    ],
    ...over,
  }) as unknown as ServerType;

export const server = (name: string, over: Record<string, unknown> = {}): Server =>
  ({
    id: name.length * 100,
    name,
    status: "running",
    created: "2026-09-01T10:00:00+00:00",
    labels: {},
    protection: { delete: false, rebuild: false },
    backup_window: null,
    rescue_enabled: false,
    location: { name: "fsn1" },
    server_type: serverType("cx23"),
    image: null,
    volumes: [],
    public_net: {
      ipv4: { id: 1, ip: "203.0.113.10", blocked: false, dns_ptr: "" },
      ipv6: { id: 2, ip: "2001:db8:1:2::/64", blocked: false, dns_ptr: [] },
      firewalls: [],
      floating_ips: [],
    },
    ...over,
  }) as unknown as Server;

export const pricing = {
  currency: "EUR",
  vat_rate: "19.00",
  server_backup: { percentage: "20.0000000000" },
  volume: { price_per_gb_month: price(0.044) },
  image: { price_per_gb_month: price(0.011) },
  primary_ips: [
    {
      type: "ipv4",
      prices: [{ location: "fsn1", price_monthly: price(0.5), price_hourly: price(0.001) }],
    },
    {
      type: "ipv6",
      prices: [{ location: "fsn1", price_monthly: price(0), price_hourly: price(0) }],
    },
  ],
  floating_ips: [{ type: "ipv4", prices: [{ location: "fsn1", price_monthly: price(3) }] }],
  load_balancer_types: [
    { id: 1, name: "lb11", prices: [{ location: "fsn1", price_monthly: price(5.39) }] },
  ],
  server_types: [],
} as unknown as Pricing;

export const inventory = (over: Partial<Inventory> = {}): Inventory => ({
  servers: [],
  volumes: [],
  primaryIps: [],
  floatingIps: [],
  loadBalancers: [],
  networks: [],
  firewalls: [],
  certificates: [],
  snapshots: [],
  zones: [],
  storageBoxes: [],
  robotServers: [],
  notes: [],
  ...over,
});

export const volume = (name: string, over: Record<string, unknown> = {}): Volume =>
  ({
    id: 9,
    name,
    size: 100,
    server: null,
    location: { name: "fsn1" },
    protection: { delete: false },
    ...over,
  }) as unknown as Volume;

export const primaryIp = (ip: string, over: Record<string, unknown> = {}): PrimaryIp =>
  ({
    id: 3,
    ip,
    type: "ipv4",
    assignee_id: null,
    auto_delete: false,
    location: { name: "fsn1" },
    ...over,
  }) as unknown as PrimaryIp;

export const firewall = (name: string, rules: unknown[], serverIds: number[]): Firewall =>
  ({
    id: 4,
    name,
    rules,
    applied_to: serverIds.map((id) => ({ type: "server", server: { id } })),
  }) as unknown as Firewall;

export const loadBalancer = (name: string, over: Record<string, unknown> = {}): LoadBalancer =>
  ({
    id: 5,
    name,
    targets: [],
    location: { name: "fsn1" },
    load_balancer_type: { name: "lb11" },
    public_net: { ipv4: { ip: "203.0.113.50" }, ipv6: { ip: "2001:db8:9::1" } },
    ...over,
  }) as unknown as LoadBalancer;

export const certificate = (name: string, over: Record<string, unknown> = {}): Certificate =>
  ({
    id: 6,
    name,
    type: "uploaded",
    status: null,
    not_valid_after: "2026-11-10T00:00:00+00:00",
    domain_names: [],
    ...over,
  }) as unknown as Certificate;

export const rrset = (name: string, type: string, values: string[]): RRSet =>
  ({
    id: `${name}/${type}`,
    name,
    type,
    ttl: 300,
    records: values.map((value) => ({ value, comment: "" })),
  }) as unknown as RRSet;
