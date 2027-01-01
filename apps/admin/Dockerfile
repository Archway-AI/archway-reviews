# syntax=docker/dockerfile:1.7
FROM node:24.11-slim AS workspace
WORKDIR /app
RUN npm install --global --ignore-scripts pnpm@10.34.7
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.json ./
COPY apps/admin/package.json apps/admin/package.json
COPY packages/reviews-widgets/package.json packages/reviews-widgets/package.json

FROM workspace AS build
RUN --mount=type=cache,id=pnpm-reviews,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store install --frozen-lockfile --ignore-scripts --filter @archway-ai/reviews-admin...
COPY src/ ./src/
COPY extensions/ ./extensions/
COPY apps/admin/ ./apps/admin/
RUN pnpm --filter @archway-ai/reviews-admin build

FROM workspace AS prod-deps
RUN --mount=type=cache,id=pnpm-reviews,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store install --frozen-lockfile --ignore-scripts --prod --filter @archway-ai/reviews-admin...

FROM node:24.11-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=4420
COPY package.json pnpm-workspace.yaml console-app.manifest.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY apps/admin/package.json apps/admin/package.json
COPY --from=prod-deps /app/apps/admin/node_modules ./apps/admin/node_modules
COPY --from=build /app/apps/admin/dist ./apps/admin/dist
COPY apps/admin/src/ ./apps/admin/src/
COPY src/ ./src/
COPY extensions/ ./extensions/
USER node
EXPOSE 4420
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4420)+'/api/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/admin/src/studio/server.ts"]
