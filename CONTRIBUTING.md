# Contributing

Thanks for helping! Please open an issue before larger changes so we can agree on the direction.

## Setup

```sh
pnpm install
pnpm build
pnpm test
```

Node.js 22.12 or newer and pnpm 10 are required.

## How the code is organised

- `specs/`: Hetzner's OpenAPI specs (synced) and the community-curated Robot spec (`robot.openapi.json`, edited by hand).
- `scripts/`: `sync-specs.ts` (download + clean), `generate.ts` (types + operation catalog), `catalog-diff.ts` (changelog for spec updates).
- `packages/hetzner-sdk`: typed client for all Hetzner APIs, driven by the generated catalog. Never edit `src/generated` or `catalog/` by hand.
- `packages/mcp`: the MCP server. `src/curation.ts` holds the human review layer (risk classes, billable operations, toolsets).

## Updating the Hetzner specs

```sh
pnpm sync:specs && pnpm generate && pnpm catalog:diff
```

The daily `spec-sync` workflow does this automatically and opens a pull request. New state-changing operations are treated as destructive until they are classified in `packages/mcp/src/curation.ts`; the curation test lists them.

## Pull requests

- Add a changeset (`pnpm changeset`) for user-facing changes.
- Run `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- Sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/).

## Releases

Releases run through Changesets and `.github/workflows/release.yml`: merging the version PR publishes both packages to npm (trusted publishing with provenance), the Docker image to GHCR and the entry in the MCP Registry. The workflow only runs once the repository variable `NPM_PUBLISH` is set to `true`, after trusted publishing for the `@joerndyherrn` scope is configured on npmjs.com.
