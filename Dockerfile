# syntax=docker/dockerfile:1.7
FROM node:24-slim AS dependencies
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.34.7 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/admin/package.json apps/admin/package.json
COPY packages/reviews-widgets/package.json packages/reviews-widgets/package.json
RUN --mount=type=cache,id=pnpm-reviews,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store install --frozen-lockfile --ignore-scripts --prod --filter .

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src/ ./src/
COPY migrations/ ./migrations/
COPY scripts/migrate.ts ./scripts/migrate.ts
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "src/runtime/server.ts"]
