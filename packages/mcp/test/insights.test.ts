import { describe, expect, it } from "vitest";
import { filterOffers, fromFeed, fromRobot } from "../src/tools/auction.js";
import { auditInventory } from "../src/tools/audit.js";
import { estimateCosts } from "../src/tools/costs.js";
import { matchesSelector } from "../src/tools/data.js";
import { htmlToText, parseDocsIndex, searchDocs } from "../src/tools/docs.js";
import { findOffers } from "../src/tools/server-types.js";
import {
  certificate,
  firewall,
  inventory,
  loadBalancer,
  pricing,
  primaryIp,
  rrset,
  server,
  serverType,
  volume,
} from "./fixtures.js";

describe("estimateCosts", () => {
  const now = Date.parse("2026-11-02T00:00:00Z");

  it("prices servers, backups, volumes and IPs and flags waste", () => {
    const lines = estimateCosts(
      inventory({
        servers: [
          server("web", { backup_window: "22-02" }),
          server("old", { status: "off", created: "2026-03-01T00:00:00+00:00" }),
        ],
        volumes: [volume("data")],
        primaryIps: [primaryIp("203.0.113.10", { assignee_id: 100 }), primaryIp("203.0.113.99")],
        loadBalancers: [loadBalancer("lb")],
      }),
      pricing,
      now,
    );
    const byName = (name: string) => lines.find((l) => l.name.startsWith(name));
    expect(byName("web (cx23)")?.monthly.net).toBeCloseTo(5.49);
    expect(lines.find((l) => l.kind === "backups")?.monthly.net).toBeCloseTo(1.098);
    expect(byName("old")?.waste).toMatch(/powered off/);
    expect(byName("old")?.note).toMatch(/pre-2026-06-15 price/);
    expect(byName("data")?.monthly.net).toBeCloseTo(4.4);
    expect(byName("data")?.waste).toMatch(/not attached/);
    expect(byName("203.0.113.99")?.waste).toBe("not assigned");
    expect(byName("203.0.113.10")?.waste).toBeUndefined();
    expect(byName("lb")?.waste).toBe("no targets");
  });
});

describe("auditInventory", () => {
  const web = server("web", { labels: { env: "prod" } });

  it("reports sensitive ports open to the internet", () => {
    const findings = auditInventory(
      inventory({
        servers: [web],
        firewalls: [
          firewall(
            "fw",
            [
              { direction: "in", protocol: "tcp", port: "6379", source_ips: ["0.0.0.0/0"] },
              { direction: "in", protocol: "tcp", port: "443", source_ips: ["0.0.0.0/0", "::/0"] },
              { direction: "in", protocol: "tcp", port: "5432", source_ips: ["10.0.0.0/8"] },
            ],
            [web.id],
          ),
        ],
      }),
    );
    const exposure = findings.filter((f) => f.check === "firewall-exposure");
    expect(exposure).toHaveLength(1);
    expect(exposure[0]).toMatchObject({ severity: "high", resource: "firewall fw → web" });
    expect(exposure[0]?.issue).toMatch(/Redis/);
  });

  it("collapses wide port ranges into one finding", () => {
    const findings = auditInventory(
      inventory({
        servers: [web],
        firewalls: [
          firewall(
            "open",
            [{ direction: "in", protocol: "tcp", port: "1-65535", source_ips: ["::/0"] }],
            [web.id],
          ),
        ],
      }),
    );
    expect(findings.filter((f) => f.check === "firewall-exposure")).toHaveLength(1);
  });

  it("flags servers without firewall and unprotected production servers", () => {
    const checks = auditInventory(inventory({ servers: [web] })).map(
      (f) => `${f.check}:${f.severity}`,
    );
    expect(checks).toContain("no-firewall:medium");
    expect(checks).toContain("delete-protection:medium");
    expect(checks).toContain("backups:low");
  });

  it("finds DNS records pointing to foreign IPs but accepts owned IPv4 and IPv6 in the /64", () => {
    const findings = auditInventory(
      inventory({ servers: [web] }),
      new Map([
        [
          "example.com",
          [
            rrset("@", "A", ["203.0.113.10"]),
            rrset("www", "AAAA", ["2001:db8:1:2::abc"]),
            rrset("old", "A", ["198.51.100.7"]),
          ],
        ],
      ]),
    );
    const dns = findings.filter((f) => f.check === "dns-foreign-ip");
    expect(dns).toHaveLength(1);
    expect(dns[0]?.resource).toBe("old.example.com A");
  });

  it("treats IPs of Robot dedicated servers as owned", () => {
    const robot = {
      server_ip: "198.51.100.7",
      server_ipv6_net: "2001:db8:5::",
      ip: [],
      subnet: null,
    };
    const findings = auditInventory(
      inventory({ robotServers: [robot as never] }),
      new Map([["example.com", [rrset("old", "A", ["198.51.100.7"])]]]),
    );
    expect(findings.filter((f) => f.check === "dns-foreign-ip")).toEqual([]);
  });

  it("warns about expiring uploaded certificates and failed renewals", () => {
    const now = Date.parse("2026-11-02T00:00:00Z");
    const findings = auditInventory(
      inventory({
        certificates: [
          certificate("uploaded"),
          certificate("managed", { type: "managed", status: { renewal: "failed" } }),
        ],
      }),
      new Map(),
      now,
    ).filter((f) => f.check === "certificate");
    expect(findings.map((f) => f.severity).sort()).toEqual(["high", "medium"]);
  });
});

describe("findOffers", () => {
  const types = [
    serverType("cx23"),
    serverType("cax21", { architecture: "arm", cores: 4, memory: 8 }),
    serverType("ccx13", {
      cpu_type: "dedicated",
      prices: serverType("x").prices.map((p) => ({
        ...p,
        price_monthly: { net: "14.99", gross: "17.84" },
      })),
    }),
  ];

  it("filters by requirements and hides sold-out locations by default", () => {
    const offers = findOffers(types, { minCores: 2 });
    expect(offers.every((o) => o.location === "fsn1")).toBe(true);
    expect(offers.at(-1)?.name).toBe("ccx13");
    expect(findOffers(types, { architecture: "arm" }).map((o) => o.name)).toEqual(["cax21"]);
    expect(
      findOffers(types, { minCores: 2, includeUnavailable: true }).some((o) => !o.available),
    ).toBe(true);
  });
});

describe("server auction", () => {
  const feedServer = {
    Id: 1,
    Hardware: {
      CPU: { Name: "AMD Ryzen 7 3700X" },
      RAM: { Size: 64, ecc: true },
      Storage: {
        RealSize: 1024,
        Amount: 2,
        Disks: ["512 GB NVMe", "512 GB NVMe"],
        Details: { nvme: [512, 512], hdd: [] },
      },
    },
    Prices: { monthly: { EUR: 41 }, setup: { EUR: 0 }, fixed: false },
    IPPrices: { monthly: { EUR: 1.7 } },
    Details: { Datacenter: { Name: "FSN1-DC7" } },
    Timer: { ReduceNext: 7200 },
  };
  const robotProduct = {
    id: 2,
    cpu: "Intel Xeon E3-1275v6",
    cpu_benchmark: 9000,
    memory_size: 32,
    hdd_size: 4000,
    hdd_count: 2,
    hdd_text: "2x HDD SATA 4,0 TB Enterprise",
    description: ["ECC"],
    datacenter: "HEL1-DC2",
    price: "34.00",
    price_setup: "0.00",
    fixed_price: true,
  };

  it("normalises both sources", () => {
    expect(fromFeed(feedServer)).toMatchObject({
      id: 1,
      memoryGb: 64,
      diskGb: 1024,
      nvme: true,
      hdd: false,
      ecc: true,
      ipv4Monthly: 1.7,
    });
    expect(fromRobot(robotProduct as never)).toMatchObject({
      id: 2,
      diskGb: 8000,
      hdd: true,
      ecc: true,
      priceMonthly: 34,
      benchmark: 9000,
    });
  });

  it("filters and sorts offers", () => {
    const offers = [fromFeed(feedServer), fromRobot(robotProduct as never)];
    expect(filterOffers(offers, {}).map((o) => o.id)).toEqual([2, 1]);
    expect(filterOffers(offers, { noHdd: true, datacenter: "fsn" }).map((o) => o.id)).toEqual([1]);
    expect(filterOffers(offers, { minMemoryGb: 48 }).map((o) => o.id)).toEqual([1]);
    expect(filterOffers(offers, { sort: "disk" })[0]?.id).toBe(2);
  });
});

describe("matchesSelector", () => {
  const labels = { env: "prod", team: "web" };
  it.each([
    ["env=prod", true],
    ["env==prod", true],
    ["env!=prod", false],
    ["env", true],
    ["!env", false],
    ["env=prod,team=web", true],
    ["env in (prod,staging)", true],
    ["env notin (prod)", false],
    ["owner", false],
  ])("%s → %s", (selector, expected) => {
    expect(matchesSelector(labels, selector)).toBe(expected);
  });
});

describe("docs", () => {
  const index = `# Hetzner Docs\n\n## Cloud\n\n- [Floating IPs](https://docs.hetzner.com/cloud/floating-ips/overview/): Assign IPs to servers.\n- [Firewalls](https://docs.hetzner.com/cloud/firewalls/overview/): Filter traffic.\n\n## Robot\n\n- [Rescue System](https://docs.hetzner.com/robot/dedicated-server/troubleshooting/hetzner-rescue-system/): Boot a rescue system.\n`;

  it("parses llms.txt and ranks title matches first", () => {
    const entries = parseDocsIndex(index);
    expect(entries).toHaveLength(3);
    expect(entries[2]?.section).toBe("Robot");
    expect(searchDocs(entries, "rescue")[0]?.title).toBe("Rescue System");
    expect(searchDocs(entries, "floating ip").map((e) => e.title)).toEqual(["Floating IPs"]);
  });

  it("converts article HTML to text", () => {
    const text = htmlToText(
      "<html><nav>menu</nav><main><h1>Title</h1><p>Hello &amp; welcome</p><ul><li>one</li></ul><script>x()</script></main></html>",
    );
    expect(text).toBe("# Title\n\nHello & welcome\n- one");
  });
});
