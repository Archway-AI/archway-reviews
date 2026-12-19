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

## Moderation alerts

The background worker records an alert when a review has waited for a decision too long. The
clock starts when the waiting revision was submitted, so an edit restarts it.

| Alert            | Fires at                                   | For                                      | Webhook topic               |
| ---------------- | ------------------------------------------ | ---------------------------------------- | --------------------------- |
| `decision_sla`   | `decision_sla_hours` of the publish policy | every review that waits for a decision   | `moderation.sla_breached`   |
| `flagged_day_3`  | day 3                                      | a flagged review with a flag not cleared | `moderation.flagged_day_3`  |
| `flagged_day_10` | day 10                                     | a flagged review with a flag not cleared | `moderation.flagged_day_10` |

Each alert fires once per revision. None fires at or after `deadline_days`, when the deadline
rule publishes the review. `GET /v1/admin/moderation/alerts` lists them, newest first, for a
moderator or a lead. `limit` is 1 to 500 and defaults to 100. `activeOnly=true` keeps the alerts
whose revision still waits. A tenant with the outbound webhooks entitlement also gets each alert
as a signed webhook on the topic above. The alert, the list and the webhook hold no rating, no
review text, no flagged span and no author detail (16 CFR 465.7). The webhook event id is
`moderation_alert:<alert id>`. It names the alert and not the review.

Erasing a review deletes its alerts at once. It also strips every outbound webhook delivery about
the review, in any status: the payload is emptied, the event id becomes `erased:<delivery id>`,
and an unsent delivery goes to `dead_letter`. While a dispatcher still holds one of those
deliveries, the erasure cannot be finalized and answers `erasure_jobs_pending`. The dispatcher
checks the tenant, the delivery and the review once more right before it sends, and sends nothing
for an erased review or an uninstalled tenant. A delivery queued before an uninstall is never
sent after a reinstall.

Timing, for one worker:

- One tick visits a page of 100 tenants. With more tenants, a tenant is visited every
  `ceil(tenants / 100)` ticks.
- One sweep records at most 200 alerts for a tenant, oldest first. An alert is one review and one
  alert kind. The rest wait for the next visit.
- One tick sends at most 20 webhook deliveries for a tenant. A sweep that records 200 alerts for
  one endpoint therefore takes 10 visits to send.
- The webhook is queued when the alert is recorded, for the endpoints that are enabled and
  subscribed to its topic at that moment. An endpoint added later gets the later alerts only.
  The admin list shows every alert either way.

## Public read rate limit

`PUBLIC_READ_RATE_LIMIT_PER_MINUTE` (default 600, `0` turns it off) caps public storefront reads
per client IP. One budget covers every public read route, and the key is the IP alone, so a caller
cannot widen it by changing the public key. A caller over the limit gets `429` with `Retry-After`
before any database read. The client IP comes from the socket and `TRUST_PROXY_HOPS`. With
`HTTP_WORKERS` above 1, the primary holds the counts for all workers.

The limit is a sliding-window counter, and it is approximate. It looks at two clock minutes: it
counts the current one and weighs the one before by the share of it that is still inside the last
60 seconds, as if those reads were spread evenly. A burst late in one minute can therefore pass
over the limit in a true 60 second span, but stays under twice the limit. `Retry-After` is exact
for the counter: it is 1 to 61 seconds, and a caller that waits that long and sent nothing else is
served. The counter never moves back in time. A clock reading earlier than the last one counts as
the last one, so a clock step does not reset a refusal. That guarantee counts limiter time, which
moves only while the clock moves forward. After a clock step back, the limiter time stands still
until the clock passes its last reading again, so a caller can wait longer than `Retry-After` in
wall-clock seconds.

A worker that gets no answer from the primary within 2 seconds, or whose primary is gone, answers
that request with `500`. It does not wait without end and it does not let the request through.

## Open gaps

- The public read limit (`PUBLIC_READ_RATE_LIMIT_PER_MINUTE`, default 600 per client IP) is held
  in memory, in the one process or in the cluster primary. Two hosts behind one load balancer each
  allow the full limit, and a restart forgets the counts. Keep a limit at the edge as well if you
  run more than one host.
- A moderation alert is recorded by the background worker, so it is as late as
  `WORKER_INTERVAL_MS` plus the time a tick takes, times the number of 100-tenant pages. See
  "Moderation alerts" for the per-tick bounds on alerts and deliveries.
  A change to `decision_sla_hours` applies to reviews that have not yet alerted. It does not
  re-send an alert that was already recorded.
- `erasure_tombstone` keeps three things about an erased review: its review ID, the keyed hash
  that is its import key, and each vendor reference as the raw vendor source and source ID. A
  vendor source ID is not hashed. All of it is pseudonymous personal data. Keep the table on the
  counsel list.
- Never remove a key id from `KEYRING_JSON`. An erased import is matched under the key that hashed
  it.
