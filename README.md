# archway-reviews

Product reviews and checkout social proof for Shopify Plus and Archway Commerce, from one codebase.

To move a merchant onto the service, follow `docs/pilot-cutover-runbook.md`.
The checks CI runs are in `.github/workflows/ci.yml`.

## Load and resilience test

`pnpm loadtest --database-url=postgres://<superuser>@<host>:<port>/postgres` runs four suites
against a throwaway database on a disposable PostgreSQL 18 server: a mixed-traffic soak, tenant
isolation and race checks, black-box security checks, and production boot and shutdown checks. It
creates the database, runs the server as `reviews_app`, and drops the database on exit. Add
`--mode=quick` for a one-minute smoke run and `--json-out=<path>` for the full metrics. Never point
it at a server that holds real data.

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
