# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/hetzner-sdk/package.json packages/hetzner-sdk/
COPY packages/mcp/package.json packages/mcp/
RUN pnpm install --frozen-lockfile
COPY packages packages
RUN pnpm build && pnpm --filter @joerndyherrn/hetzner-mcp deploy --prod --legacy /out

FROM node:22-alpine
LABEL org.opencontainers.image.title="Hetzner MCP (Community)" \
      org.opencontainers.image.description="Safe, cost-aware MCP server for Hetzner (unofficial)" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.modelcontextprotocol.server.name="io.github.joerndyherrn/hetzner-mcp"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out .
USER node
ENTRYPOINT ["node", "dist/cli.js"]
