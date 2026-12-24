# archway-reviews

Product reviews and checkout social proof for Shopify Plus and Archway Commerce.

Move a merchant onto the service with `docs/pilot-cutover-runbook.md`.
CI checks live in `.github/workflows/ci.yml`.
Archway Console registration lives in `console-app.manifest.json`, and the admin UI exports standalone and host-mounted components from `apps/admin`.

## Load and resilience test

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites against a throwaway database on a disposable PostgreSQL 18 server: a mixed-traffic soak, tenant isolation and race checks, black-box security checks, and production boot and shutdown checks.

Each run creates and drops its own database and login role (member of `reviews_app`). Pass `--suites=1,2,3` to skip the network-dependent `pnpm audit` check in Suite 4, `--mode=quick` for a 10-second soak (45 to 50 seconds total on an 8-CPU host), and `--json-out=<path>` for full metrics. Never point `pnpm loadtest` at a server that holds real data.

## Open operational gaps

- The public read limit (`PUBLIC_READ_RATE_LIMIT_PER_MINUTE`, default 600 per client IP) lives in memory in the single process or the cluster primary. Two hosts behind one load balancer each allow the full limit, and a restart resets the counts. Keep a limit at the edge as well when running more than one host.
- A moderation alert is recorded by the background worker, so it lags by up to `WORKER_INTERVAL_MS` plus tick time, multiplied by the number of 100-tenant pages (at most 200 alerts recorded and 20 webhook deliveries sent per tenant per tick). Changing `decision_sla_hours` applies only to reviews that have not yet alerted.
- `erasure_tombstone` stores three items for an erased review: its review ID, the keyed hash of its import key, and each vendor reference as raw vendor source and source ID. Because vendor source IDs are not hashed, keep the table on the privacy counsel list.
- Never remove a key ID from `KEYRING_JSON`. Erased imports match under the key that hashed them.
- A helpfulness vote does not purge the CDN. A cached product page shows vote counts up to 5 minutes old; the vote response itself returns the fresh counts.
- A shopper is told apart by a keyed hash of client address and user agent under the current key ID. After a key rotation each shopper can vote and report once more.
- The all-reviews feed (`GET /v1/:publicKey/reviews`) has no `q` search. Across a whole shop a rare word costs about 240 ms per 30,000 reviews, so search runs on product pages only.

## Design

[DESIGN.md](DESIGN.md) says how Reviews uses the shared Archway frame, sign-in and design rules. Read it before you change a screen.
