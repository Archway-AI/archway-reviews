# syntax=docker/dockerfile:1.7
FROM node:24.11-slim AS dependencies
WORKDIR /app
RUN npm install --global --ignore-scripts pnpm@10.34.7
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/admin/package.json apps/admin/package.json
COPY packages/reviews-widgets/package.json packages/reviews-widgets/package.json
RUN --mount=type=cache,id=pnpm-reviews,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store install --frozen-lockfile --ignore-scripts --prod --filter .

FROM node:24.11-slim
WORKDIR /app
ENV NODE_ENV=production
# Retail SFTP syndication runs the system OpenSSH client at /usr/bin/sftp
# (src/service/sftp-transport.ts). The slim base image does not ship it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src/ ./src/
COPY schemas/ ./schemas/
COPY migrations/ ./migrations/
COPY scripts/migrate.ts ./scripts/migrate.ts
# Owner-run grants for the reviews_app role, so the image alone can bootstrap a database.
COPY scripts/grant-app-role.sql ./scripts/grant-app-role.sql
# MEDIA_STORAGE_DIR default. The node user must own it so the first upload succeeds, and a named
# volume mounted here starts with this ownership.
RUN mkdir -p /var/lib/archway-reviews/media && chown -R node:node /var/lib/archway-reviews
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "src/runtime/server.ts"]
