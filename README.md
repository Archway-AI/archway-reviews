# archway-reviews

Product reviews and checkout social proof for Shopify Plus and Archway Commerce, from one codebase.

To move a merchant onto the service, follow `docs/pilot-cutover-runbook.md`.
The checks CI runs are in `.github/workflows/ci.yml`.

## Open gaps

- The public read handler has no rate limit. Put one at the host or the edge before public traffic.
- Nothing sends the decision SLA alert or the day 3 and day 10 alerts for flagged reviews. The
  service only stores `decision_sla_hours`.
- `erasure_tombstone` holds a keyed hash of vendor data. That is pseudonymous personal data. Keep
  the table on the counsel list.
- Never remove a key id from `KEYRING_JSON`. An erased import is matched under the key that hashed
  it.
