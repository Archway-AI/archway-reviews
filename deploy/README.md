# Run Archway Reviews

## Local demo

From the repository root with Node 24.11+ and Docker Compose supporting `!reset`, run
`pnpm quickstart --pull` (`node scripts/quickstart.mjs --pull`) once the release images are on
GHCR. For a source build, run `pnpm quickstart`. The command waits for the database, seeds a store,
writes `REVIEWS_PUBLIC_KEY` into `apps/admin/.env`, and prints the Studio login instructions and
live playground command. Set `PORT` and `STUDIO_PORT` in `.env` or the shell to override the default
ports of 3000 and 4420. Quickstart sets `REVIEWS_PUBLIC_API_URL` to the local API address when
the setting is empty or uses HTTP on localhost. It preserves custom HTTPS addresses. Checkout and
customer account guides require HTTPS.

For hot reload, open the Codespace (`.devcontainer/devcontainer.json`) and run `pnpm dev`
(`node scripts/dev.mjs`). Outside Codespaces, see `pnpm dev --help` for database setup. For
Shopify, preview the manifest before writing it with
`pnpm shopify:init --client-id YOURID --url https://reviews.example.com --dry-run`.

## One host with automatic HTTPS

Use a fresh checkout and a separate Compose project for production. Point a DNS
name at the host and allow inbound TCP 80 and 443. Replace the domain below.
The overlay defaults to release `v1.0.0-rc.1`. Set `ARCHWAY_REVIEWS_TAG` in
`.env` to pin a different published API and Studio pair.

```sh
node scripts/init-env.mjs
printf '\nREVIEWS_DOMAIN=reviews.example.com\n' >> .env
export COMPOSE_PROJECT_NAME=reviews-production
export COMPOSE_FILE=compose.yaml:compose.prod.yaml:deploy/caddy/compose.caddy.yaml
docker compose config --quiet
docker compose up -d --pull always --no-build --wait api
docker compose exec -T api node src/cli/reviews-cli-main.ts tenant create --host commerce --shop my-store
```

Set `STUDIO_DEFAULT_TENANT_ID` to the printed tenant UUID and
`REVIEWS_PUBLIC_KEY` to the printed public key in `apps/admin/.env`. Then run
`docker compose up -d --no-build --wait` and check `https://reviews.example.com/readyz`
and `/api/ready`. Use `grep ^STUDIO_ADMIN_PASSWORD= apps/admin/.env` privately.
Keep both Compose exports in the service shell for future commands.

Caddy owns the public ports and forwards HTTPS requests to the private API
and Studio. It routes `/mcp/manifest` to the API alongside `/v1/*`.
The overlay sets `TRUST_PROXY_HOPS=1` and `STUDIO_TRUST_PROXY=true`.
If you add another proxy, review which hops replace client headers before
changing the count. Keep the upstream ports private. Without Caddy, set
`APP_BASE_URL` in `.env` and the Studio public origins in `apps/admin/.env`
to HTTPS and provide your own proxy.

## Database and storage

Compose runs migrations and grants as the owner. Only the bundled single-host
PostgreSQL service uses `ALLOW_INSECURE_INTERNAL_DB=true` on the private
bridge. For external PostgreSQL use TLS with `sslmode=verify-full` and a trusted
CA (minimum `sslmode=require`). Follow the [database runbook](../docs/pilot-cutover-runbook.md#1-database)
to create `reviews_app` before migrating. Check that the migration owner can
bypass RLS. Apply `scripts/grant-app-role.sql` after each migration. Only the
restricted role's URL belongs in the API.

The named media volume supports one host. For multiple hosts, use S3 or R2.
Set the five `MEDIA_S3_*` values from [.env.example](../.env.example) in
`.env.api` and remove the API's `MEDIA_STORAGE_DIR` assignment in a local
Compose override with `MEDIA_STORAGE_DIR: !reset null`. Migrate existing objects
before switching. Keep disks writable by the image's node user (UID 1000).

### Backup and restore

Pause writes for a consistent media snapshot. Back up the media volume or bucket
and keep encrypted copies of all three env files, including the original keyring.
A database dump alone cannot recover encrypted data. Run from the production shell.

```sh
umask 077
docker compose exec -T postgres pg_dump -U reviews_owner -Fc reviews > "reviews-$(date +%Y%m%d-%H%M%S).dump"
```

Test recovery on an isolated host with the same release, original env files,
and a fresh database volume. Start only PostgreSQL so it creates the roles,
then restore before starting migrations. Restore media before opening traffic.

```sh
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U reviews_owner -d reviews --exit-on-error < reviews-backup.dump
docker compose up -d --no-build --wait
```

## Managed platforms

Use the database steps above and set production secrets from `.env.example`
in each provider's secret store. Use the same `ADMIN_HMAC_SECRET` on Studio
and API. Set HTTPS origins and verify the proxy count for your routing.

- **Fly.io** runs the API. Rename the app in [fly.toml](fly/fly.toml), provision
  the `reviews_media` volume in the selected region and set the listed secrets.
  Use the repository root as build context and `--config deploy/fly/fly.toml`.
- **Render** provisions paid resources. Start with the `databases` section of
  [render.yaml](render/render.yaml) in a private Blueprint. Bootstrap over
  the private network, create the tenant using the same keyring, then sync
  the full Blueprint. Supply the prompted values and add `REVIEWS_PUBLIC_KEY`
  on Studio. If the managed owner cannot bypass RLS, use a compatible database.
- **Railway** runs the API. Set the service config path to
  `/deploy/railway/railway.json`. Set `NODE_ENV=production`, `BILLING_MODE=disabled`,
  the API secrets and origin, and attach a volume at `MEDIA_STORAGE_DIR` or use S3.
