# @joerndyherrn/hetzner-sdk

Typed TypeScript client for the Hetzner Cloud API, the Hetzner API (Storage Boxes) and the Robot webservice (dedicated servers, server auction). Types and routing are generated from Hetzner's official OpenAPI specs and a community-curated Robot spec, and are updated automatically when Hetzner changes its API.

> Unofficial. Not affiliated with Hetzner Online GmbH.

```ts
import { HetznerClient } from "@joerndyherrn/hetzner-sdk";

const hetzner = new HetznerClient({ token: process.env.HCLOUD_TOKEN });

// Typed by operationId: arguments and result come from the spec.
const { servers } = await hetzner.call("list_servers", { query: { label_selector: "env=prod" } });

const { action } = await hetzner.call("poweron_server", { path: { id: servers[0].id } });
await hetzner.waitForAction("cloud", action.id);

// All pages of a list
const volumes = await hetzner.paginate("list_volumes");

// Robot (dedicated servers) uses the webservice user
const robot = new HetznerClient({ robot: { user: "#ws+abc", password: "…" } });
const offers = await robot.call("robot_list_market_products");
```

Features: one generic, fully typed `call` for 250+ operations, pagination, action polling, rate-limit handling (one automatic retry when the budget resets within 15 s), typed errors (`HetznerApiError`, `HetznerClientError`), PHP-style form encoding for Robot, and an operation catalog with JSON Schemas (`getCatalog()`, `getOperation()`).

Part of [Hetzner MCP](https://github.com/joerndyherrn/hetzner-mcp). License: Apache-2.0.
