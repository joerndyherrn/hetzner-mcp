/**
 * Curated Hetzner knowledge that the APIs do not expose. Each entry carries its source so it can
 * be re-checked; keep this file small and factual.
 */

export const PRICE_CHANGES = {
  source: "https://www.hetzner.com/pressroom/statement-price-adjustment/",
  /**
   * Since 2026-06-15 new prices apply to new orders and rescales of Cloud and Dedicated plans.
   * Servers created before that date keep their previous price until they are rescaled.
   */
  legacyCutoff: "2026-06-15",
  events: [
    { date: "2026-04-01", appliesTo: "new and existing contracts" },
    { date: "2026-06-15", appliesTo: "new orders and rescales only" },
  ],
} as const;

/** Was the resource created before the last price change that spared existing servers? */
export const mayHaveLegacyPrice = (created: string | undefined): boolean =>
  created !== undefined && created < PRICE_CHANGES.legacyCutoff;

export interface SensitivePort {
  port: number;
  service: string;
  severity: "high" | "medium";
}

/** Services that should never be reachable from the whole internet. */
export const SENSITIVE_PORTS: SensitivePort[] = [
  { port: 22, service: "SSH", severity: "medium" },
  { port: 23, service: "Telnet", severity: "high" },
  { port: 445, service: "SMB", severity: "high" },
  { port: 1433, service: "MS SQL", severity: "high" },
  { port: 2375, service: "Docker API (unencrypted)", severity: "high" },
  { port: 2376, service: "Docker API", severity: "high" },
  { port: 2379, service: "etcd", severity: "high" },
  { port: 3306, service: "MySQL/MariaDB", severity: "high" },
  { port: 3389, service: "RDP", severity: "high" },
  { port: 5432, service: "PostgreSQL", severity: "high" },
  { port: 5601, service: "Kibana", severity: "medium" },
  { port: 5900, service: "VNC", severity: "high" },
  { port: 5984, service: "CouchDB", severity: "high" },
  { port: 6379, service: "Redis", severity: "high" },
  { port: 6443, service: "Kubernetes API", severity: "medium" },
  { port: 8086, service: "InfluxDB", severity: "high" },
  { port: 9200, service: "Elasticsearch", severity: "high" },
  { port: 10250, service: "kubelet", severity: "high" },
  { port: 11211, service: "Memcached", severity: "high" },
  { port: 15672, service: "RabbitMQ management", severity: "medium" },
  { port: 27017, service: "MongoDB", severity: "high" },
];

/** Hardened cloud-init baseline offered as an MCP resource. */
export const CLOUD_INIT_HARDENED = `#cloud-config
# Baseline for Ubuntu/Debian on Hetzner Cloud. Review before use.
package_update: true
package_upgrade: true
packages: [fail2ban, unattended-upgrades, ufw]
users:
  - name: deploy
    groups: [sudo]
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys: []  # add your public key(s)
write_files:
  - path: /etc/ssh/sshd_config.d/10-hardening.conf
    content: |
      PermitRootLogin no
      PasswordAuthentication no
      KbdInteractiveAuthentication no
      X11Forwarding no
runcmd:
  - ufw default deny incoming
  - ufw allow OpenSSH
  - ufw --force enable
  - systemctl enable --now fail2ban
  - systemctl restart ssh
`;
