# Hetzner MCP (Community)

**A safe, cost-aware MCP server for Hetzner Cloud, Storage Boxes and Robot (dedicated servers).**

This MCP server lets AI assistants such as Claude, Cursor or VS Code Copilot work with your Hetzner infrastructure without handing them a loaded gun:

- **Read-only by default.** Writing and deleting must be enabled explicitly, per profile.
- **Plan before change.** Every state-changing call first returns a plan with the monthly cost, whether the server type is orderable at that location right now, protection flags, documented consequences and blockers. Only a second call with a confirmation token bound to the exact arguments executes it.
- **Knows Hetzner's 2026 pitfalls.** Warns when resizing or replacing a server created before the 15 June 2026 price change would lose its legacy price, and checks capacity before you try to order a sold-out type.
- **Cost report and audit.** Monthly costs per resource with idle-resource savings; security audit for open database ports, servers without firewall, missing protection and backups, deprecated types and images, dangling DNS records.
- **All of Hetzner in one place.** 222 Cloud and Storage Box operations generated from Hetzner's official OpenAPI specs, plus a community-curated Robot spec for dedicated servers and the server auction.
- **Stays current by itself.** A daily job syncs Hetzner's specs, regenerates types and tools and opens a pull request with a readable changelog. New state-changing endpoints are treated as destructive until reviewed.

> Unofficial community project. Not affiliated with, endorsed or sponsored by Hetzner Online GmbH. "Hetzner" is a trademark of Hetzner Online GmbH.

## Quick start

Create an API token in the [Hetzner Console](https://console.hetzner.com/) (project → Security → API tokens). Choose **Read** unless you want to make changes.

**Claude Code**

```sh
claude mcp add hetzner --env HCLOUD_TOKEN=your-token -- npx -y @joerndyherrn/hetzner-mcp
```

**Claude Desktop, Cursor, Windsurf** (`claude_desktop_config.json`, `.cursor/mcp.json`, …)

```json
{
  "mcpServers": {
    "hetzner": {
      "command": "npx",
      "args": ["-y", "@joerndyherrn/hetzner-mcp"],
      "env": { "HCLOUD_TOKEN": "your-token" }
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "servers": {
    "hetzner": {
      "command": "npx",
      "args": ["-y", "@joerndyherrn/hetzner-mcp"],
      "env": { "HCLOUD_TOKEN": "${input:hcloud-token}" }
    }
  },
  "inputs": [
    {
      "id": "hcloud-token",
      "type": "promptString",
      "description": "Hetzner API token",
      "password": true
    }
  ]
}
```

**Docker**

```sh
docker run -i --rm -e HCLOUD_TOKEN ghcr.io/joerndyherrn/hetzner-mcp
```

Already using the [`hcloud` CLI](https://github.com/hetznercloud/cli)? the server picks up its contexts as profiles automatically, so no token needs to be configured at all.

## Tools

| Tool                                         | What it does                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `hetzner_profiles`                           | Configured profiles, reachable APIs and permission mode                                                       |
| `hetzner_inventory`                          | Servers, volumes, IPs, load balancers, networks, firewalls, certificates, snapshots, DNS zones, Storage Boxes |
| `hetzner_costs`                              | Monthly cost estimate per resource, idle resources and legacy-price hints                                     |
| `hetzner_audit`                              | Security and hygiene findings with severity and fix                                                           |
| `hetzner_server_types`                       | Server types by vCPU/RAM/disk/architecture with price per location and current orderability                   |
| `hetzner_preflight`                          | What-if analysis of any planned change, without executing it                                                  |
| `hetzner_auction_search`                     | Search the server auction (Serverbörse): Robot API with credentials, otherwise the public hetzner.com feed    |
| `hetzner_docs_search`, `hetzner_docs_read`   | Search and read docs.hetzner.com (no credentials needed)                                                      |
| `hetzner_api_search`, `hetzner_api_describe` | Find any of the 250+ operations and their parameters (no credentials needed)                                  |
| `hetzner_api_read`                           | Run any read-only operation, with field projection and pagination                                             |
| `hetzner_api_write`                          | Run a state-changing operation: plan first, then confirm (only offered if a profile allows writing)           |

Prompts: `security-audit`, `cost-review`, `safe-server-setup`. Resources: hardened cloud-init baseline, 2026 price changes, sensitive ports.

Prefer one tool per API operation? Set `HETZNER_MCP_TOOLSETS` to a comma-separated list of `servers`, `networking`, `storage`, `dns`, `robot`, `account` (or `all`). Write tools of a toolset are only registered if a profile's mode allows them.

## Modes and safety

| Mode                  | Allows                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `read-only` (default) | reading only; `hetzner_api_write` is not even offered                                    |
| `read-write`          | creating and changing, powering on, attaching                                            |
| `full`                | additionally deleting, rebuilding, resetting, power-off, detaching, disabling protection |

Set the mode with `HETZNER_MCP_MODE` or `--mode`, or per profile in the config file. A profile can also restrict writes to labelled resources with `writeLabelSelector` (e.g. `managed-by=hetzner-mcp`); resources created through the server get these labels automatically.

See [SECURITY.md](SECURITY.md) for the full model (confirmation tokens, redaction of passwords, audit log).

## Configuration

| Variable                                       | Purpose                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `HCLOUD_TOKEN`                                 | Cloud project token, creates the profile `default`                            |
| `HETZNER_API_TOKEN`                            | Token for `api.hetzner.com` (Storage Boxes) if it differs from `HCLOUD_TOKEN` |
| `HETZNER_ROBOT_USER`, `HETZNER_ROBOT_PASSWORD` | Robot webservice user for dedicated servers and the server auction            |
| `HETZNER_MCP_MODE`                             | `read-only` (default), `read-write` or `full`                                 |
| `HETZNER_MCP_PROFILE`                          | Default profile                                                               |
| `HETZNER_MCP_TOOLSETS`                         | Optional per-operation tools, see above                                       |
| `HETZNER_MCP_CONFIG`                           | Config file path (default `~/.config/hetzner-mcp/config.json`)                |
| `HETZNER_MCP_HCLOUD_CONTEXTS`                  | `false` to ignore `hcloud` CLI contexts                                       |
| `HETZNER_MCP_AUDIT_LOG`                        | Audit log path, or `off` (default `~/.local/state/hetzner-mcp/audit.jsonl`)   |
| `HETZNER_MCP_REVEAL_SECRETS`                   | `true` to include passwords returned by the API                               |
| `HETZNER_MCP_HTTP_TOKEN`                       | Bearer token required by the HTTP transport                                   |

Several projects or accounts:

```json
{
  "defaultProfile": "prod",
  "profiles": {
    "prod": { "tokenEnv": "HCLOUD_TOKEN_PROD", "mode": "read-only" },
    "lab": {
      "tokenEnv": "HCLOUD_TOKEN_LAB",
      "mode": "full",
      "writeLabelSelector": "managed-by=hetzner-mcp"
    },
    "dedicated": { "robotUser": "#ws+abc", "robotPasswordEnv": "ROBOT_PASSWORD" }
  }
}
```

## HTTP transport (self-hosted)

```sh
HETZNER_MCP_HTTP_TOKEN=change-me npx -y @joerndyherrn/hetzner-mcp --http --port 8080
```

Clients connect to `http://host:8080/mcp` with `Authorization: Bearer change-me`. With `--tenant-header`, each request may instead carry its own Hetzner token in `X-Hetzner-Token`; nothing is stored, and such tenants are always read-only. Put a TLS-terminating reverse proxy in front of it.

## Development

```sh
pnpm install
pnpm sync:specs   # download Hetzner's specs
pnpm generate     # regenerate types and the operation catalog
pnpm test
pnpm build
pnpm smoke       # start the built server over stdio and HTTP and call it
pnpm live        # read-only checks against the real APIs with your configured profiles
node packages/mcp/dist/cli.js --help
```

The packages: [`@joerndyherrn/hetzner-sdk`](packages/hetzner-sdk) (typed client for all Hetzner APIs, usable without MCP) and [`@joerndyherrn/hetzner-mcp`](packages/mcp) (the server). See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache-2.0](LICENSE)
