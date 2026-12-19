# archway-reviews

Product reviews and checkout social proof for Shopify Plus and Archway Commerce, from one codebase.

To move a merchant onto the service, follow `docs/pilot-cutover-runbook.md`.
The checks CI runs are in `.github/workflows/ci.yml`.

## Archway Console

`console-app.manifest.json` registers Reviews with Archway Console as a Tier 1 app
(`archway.console-app.v1`). `test/domain/console-app-manifest.test.ts` checks every field. It ties
the config schema, the config and MCP paths, and the deep links to the code in this repository.

`apps/admin` exports two ways to mount the admin UI. `ReviewsAdminApp` is the standalone app with
its own sidebar. `ReviewsAdminWorkspace` is the same content without a shell, for a host that
brings its own navigation, such as Archway Console or the embedded Shopify admin. Such a host builds
its navigation from `buildReviewsAdminNavItems()`.

## Load and resilience test

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites
against a throwaway database on a disposable PostgreSQL 18 server: a mixed-traffic soak, tenant
isolation and race checks, black-box security checks, and production boot and shutdown checks.

Each run creates its own database and its own login role, and drops both on exit. The login role
is a member of `reviews_app`, so the server runs with the `reviews_app` grants. The run never
changes an existing `reviews_app` role. It creates `reviews_app` as `NOLOGIN` only when the role is
missing, and then drops it on exit.

Suite 4 runs `pnpm audit` against the npm registry, so it needs network access. To run without
network access, leave it out with `--suites=1,2,3`.

The default `--mode=full` seeds 100,000 reviews and soaks for three minutes. Seeding, the other
three suites and the audit add to that. `--mode=quick` seeds a small dataset and soaks for ten
seconds. A quick run of all four suites took 45 to 50 seconds on an 8-CPU host. Both times depend on
the host and on the registry. Add `--json-out=<path>` for the full metrics. Never point the test at
a server that holds real data.

## Open gaps

- The public read handler has no rate limit. Put one at the host or the edge before public traffic.
- Nothing sends the decision SLA alert or the day 3 and day 10 alerts for flagged reviews. The
  service only stores `decision_sla_hours`.
- `erasure_tombstone` keeps three things about an erased review: its review ID, the keyed hash
  that is its import key, and each vendor reference as the raw vendor source and source ID. A
  vendor source ID is not hashed. All of it is pseudonymous personal data. Keep the table on the
  counsel list.
- Never remove a key id from `KEYRING_JSON`. An erased import is matched under the key that hashed
  it.
