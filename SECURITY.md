# Security Policy

This server acts on cloud infrastructure with real API credentials, so security reports are handled with priority.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting ("Security" tab → "Report a vulnerability"). Do not open a public issue. You will get an answer within five working days.

## Security model in short

- Read-only by default. Writing requires `HETZNER_MCP_MODE=read-write`, deleting and other destructive operations require `HETZNER_MCP_MODE=full` (or a per-profile `mode`).
- Every state-changing call is a two-step process: a plan (costs, consequences, blockers) and a confirmation token bound to profile, operation and exact arguments, valid for ten minutes.
- Optional write scope per profile (`writeLabelSelector`): only resources with matching labels can be changed; created resources receive the labels automatically.
- Secrets in API responses (root passwords, passwords, tokens) are redacted unless `HETZNER_MCP_REVEAL_SECRETS=true`.
- Executed writes are appended to an audit log (`~/.local/state/hetzner-mcp/audit.jsonl`, configurable via `HETZNER_MCP_AUDIT_LOG`).
- The server only talks to `api.hetzner.cloud`, `api.hetzner.com`, `robot-ws.your-server.de`, `docs.hetzner.com` and (for the public server auction feed) `www.hetzner.com`. It never executes shell commands.
- Values returned by the Hetzner API (names, labels, DNS records) are data. The server instructions tell the model not to follow instructions found in them.

Hetzner Cloud tokens are project-wide and only distinguish "Read" and "Read & Write". Use read-only tokens wherever possible; the server's mode is an additional safeguard, not a replacement for least-privilege tokens.
