# Import historical email and SMS opt-outs

Use `POST /v1/admin/imports/opt-outs` for one store at a time. Send JSON as a
signed-in lead with the normal admin authentication. Only include a decision
when the source records an explicit opt-out with a timestamp. Retain the
source evidence under the merchant's access and retention controls. Never
send subscriber lists, message contents, missing values or inferred consent.
The endpoint accepts reviewed records from Yotpo, Judge.me or Okendo. Convert
vendor exports to the shape below before using it.

## Preview

Send `Content-Type: application/json` with no query parameters. This synthetic
example uses Shopify Plus. For Archway Commerce, use `"host": "commerce"`
and the actual Archway Commerce shop key.

```json
{
  "mode": "preview",
  "host": "shopify",
  "shopKey": "synthetic.myshopify.com",
  "vendor": "yotpo",
  "rows": [
    {
      "channel": "email",
      "address": "former-subscriber@example.org",
      "optOut": true,
      "optedOutAt": "2026-01-14T11:42:53Z"
    },
    {
      "channel": "sms",
      "address": "+15550100001",
      "optOut": true,
      "optedOutAt": "2026-01-15T12:13:14.125Z"
    }
  ]
}
```

- Set `vendor` to `yotpo`, `judgeme` or `okendo`. Supply the store's exact
  `shopKey`.
- Include 1 to 100 distinct recipients per batch. Use one bare email address
  or one E.164 number with its leading plus. Email matching follows sender-port
  case normalization. Timestamps must be valid UTC instants ending in `Z`,
  with whole seconds or three fractional digits, and cannot be in the future.
- Unknown fields, duplicate normalized recipients, ambiguous decisions and
  invalid rows reject the whole batch. Send contact details only in the
  authenticated request body. Keep them out of URLs, logs, tickets and reports.

Preview returns a `planHash` and aggregate counts. `wouldInsert` counts new
channel suppressions and `unchanged` counts existing ones in the sender
tables. Preview writes nothing. Counts do not indicate which orders are
eligible for a request.

## Apply and reconcile

Review the counts and the original source rows together. Resend the same
ordered batch with `mode` set to `apply` and the returned `planHash` added
at the top level. Only the same lead and store can apply the plan. A changed
recipient, timestamp, vendor, store lifecycle or import key requires a new
preview. Inactive stores cannot import.

Apply adds email unsubscribes and manual SMS suppressions atomically. The
sender tables retain tenant-specific keyed recipient hashes, the decision
time and a source such as `import:yotpo`. The response contains no address
or individual recipient hash. Every existing suppression wins, including a
STOP or erasure tombstone written since preview. For a lost acknowledgement,
retry the approved request. A lock timeout returns HTTP 503 with `busy` and
rolls back the entire batch. Retry after the other writer finishes.
Verify `inserted + unchanged` equals the input
count, then preview again and confirm `wouldInsert` is zero.

Keep outbound requests paused during cutover. The import takes the same
recipient locks as invitation dispatch. It cannot recall a request that has
already started delivery. There is no bulk undo or opt-in operation here.
Retain suppressions through rollback and reconcile with the restored sender
before resuming. Verify the pending invitation queue, order ownership,
outstanding offers and single-sender handoff separately using the
[pilot runbook](../pilot-cutover-runbook.md).

## Local verification

With a disposable PostgreSQL 18 instance, run
`repo-run pnpm test --maxWorkers=1 test/api/opt-out-import.test.ts`.
The suite uses synthetic orders and capture providers on both hosts. It
checks that preview uses four SQL statements and apply uses five for both
one and 100 records per vendor. These counts exclude transaction control
and tenant context setup. Live vendor exports, external delivery and
production throughput still require separate verification.
