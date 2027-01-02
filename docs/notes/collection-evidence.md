# Review request and hosted form evidence

Local run on 25 December 2026, based on `402ddd3`. All destinations were synthetic. The release gates in [Reviews parity](../reviews-parity.md) still apply.

## Changing an active sequence

An accepted email can start a reminder only when the sending policy planned one and the current policy still permits it. The new row records the current settings version and wait. Pausing email or SMS, switching off SMS or reducing the reminder cap before provider acknowledgement can prevent the next step. A later increase cannot add a reminder to a first text that had none planned. The email sender receipt and workflow checkpoint both record the planned successor. A recovered email must name the exact next step. Older incomplete email or SMS receipts and SMS idempotency rows without evidence of a planned reminder skip that follow-up. Terminal SMS workflows clear the stored phone. This does not change existing queued dates or recall accepted deliveries.

The [sequence tests](../../test/service/request-sequence.test.ts) use synthetic mail and SMS capture on both host settings. They cover updated templates, delayed receipts, duplicate opt-outs, a restored older dispatch result and an unaffected store. Run with `REVIEWS_SEQUENCE_BENCH=1` to measure three delivery batches and 101 idempotent profile retries per host. Provider delivery and mobile carrier behavior remain unverified.

## What the tests establish

| Concern              | Behavior                                                                                                                                                                                                                                                                                            | Evidence                                                                                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reminders            | A lower reminder limit stops an already queued email or SMS beyond that limit. A restored eligibility checkpoint cannot revive an out-of-policy step.                                                                                                                                               | `test/service/w0a-reminders.test.ts`, `test/service/sms-requests.test.ts`                                                                                                    |
| Stale invitations    | After the sender claims an email, the tenant transaction checks the policy version, invited lines, required consent, cancellation and test orders. Even an unrelated policy edit withholds delivery.                                                                                                | `test/service/r4-c-request-fencing.test.ts`, `test/service/w0a-reminders.test.ts`                                                                                            |
| Multi-product orders | The preview, email, SMS and hosted form select the first eligible line per product. The invitation stops at the merchant cap. All eligible products remain on the form. Excluded products cannot be submitted through the link.                                                                     | `test/domain/request-preview.test.ts`, `test/service/request-parity.test.ts`, `test/api/hosted-review-form.test.ts`                                                          |
| Drafts               | Changing products keeps the rating, headline, text, display name, answers and media with their own product. Drafts live only in page memory. The form disables product changes during submission and upload. A validation refusal allows corrections. Missing confirmation locks only that product. | `scripts/verify-request-form.mjs`                                                                                                                                            |
| Appearance           | The hosted form follows the browser color scheme, keeps the merchant submit color, and distinguishes empty and selected stars by shape.                                                                                                                                                             | Computed color, filled star and keyboard focus checks in the browser script. Archway UI audit passed light and dark at 390 × 844 and 1440 × 900 with no horizontal overflow. |

After waiting for locks and checking suppressions, email dispatch checks for a submitted first request or an existing review of any product in the email. An onsite review counts even when the buyer never opened an invitation. The lookup matches the customer ID or the current address across retained key versions, ignores erased reviews and never reads ratings. A match ends the invitation or reminder as `already_reviewed`. The sender stores the reason with its idempotency receipt and leaves recipient subscriptions unchanged.

The dispatch check covers changes visible to its database statement. It cannot recall an accepted send or eliminate the interval between a database check and an external provider call. A paused invitation needs review before any attempt to deliver it again. Existing suppression, idempotency and publication controls remain in place.

### Verify SMS opt-out and quiet hours on each host

Run `pnpm test --maxWorkers=1 test/runtime/sms-twilio-webhook.test.ts test/service/sms-requests.test.ts`. Both Shopify and Archway Commerce fixtures receive a signed local STOP callback for the bound sender. A control recipient remains eligible. Another case makes suppression visible at the final claim, then checks the withheld send, reminder and phone removal. The clock crosses the quiet period both before processing and during the claim. All sends use test doubles. Carrier behavior, regional configuration and production sender bindings require separate checks.

### Keep the rendered product selection current

The final locked read compares the PostgreSQL row version with the version used to render the invitation. An unchanged order needs no second transfer of its lines. If a writer updated the order, the service repeats the same exclusions, first-line selection per product and invitation limit. Any difference in the selected lines, including their sequence, pauses this attempt before provider invocation. Replaying the same order or changing the title of a product beyond the cap still permits delivery.

Run `pnpm test --maxWorkers=1 test/service/r4-c-request-fencing.test.ts -t 'ordered selection'` for five mid-claim updates on each synthetic host. Run `REVIEWS_REQUEST_BENCH=counts pnpm test --silent=false test/service/request-delivery-scale.test.ts` to compare database calls for 1, 7 and 500 lines. The version comparison is local to rendering and dispatch. It supplies no durable host revision or proof of shipment.

### Retry one-click email opt-outs

The first one-click POST stores the tenant-scoped email suppression. A valid retry acknowledges the opt-out without rewriting its time or replacing an earlier import or complaint. A buyer's opt-out replaces a manual hold or soft bounce threshold and survives replays of either. A complaint supersedes the opt-out. A later hard bounce still escalates the suppression. Sender feedback can update the effective reason, so the table is not an event history. Email opt-outs do not grant or withdraw SMS consent.

Run `REVIEWS_UNSUBSCRIBE_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/w0a-reminders.test.ts -t one-click` against isolated PostgreSQL 18. Each synthetic host sends a captured invitation. A GET leaves the address eligible. The first POST, two concurrent retries and 100 measured sequential retries leave one unchanged row version. The reminder with a saved eligibility decision stops and the other shop still sends to the same address. Timings cover the in-process HTTP handler, response assertions and local database. They exclude the network and external providers. This check covers neither installed mail clients nor carrier delivery.

### Recheck the plan for queued requests

The runtime checks the current subscription on the dispatch transaction for both email and SMS, including reminders and resumed workflow steps. A cancelled or frozen plan pauses delivery. A plan in its grace period remains eligible. For an advertised reward, dispatch checks the incentive capability and locks the current program for a shared read. A missing or disabled program or a change in any signed offer term, including disclosure text, pauses the email. Re-saving identical terms still permits delivery. Emails without an advertised reward do not acquire a program lock. These checks do not change submitted reviews, the quota calculation for a first email, or buyer preferences.

The plan read follows the order and recipient locks, before the provider starts. An existing subscription row stays locked through invocation. The network response is awaited outside the transaction. A tenant without a subscription row uses the default plan, with no existing row to lock. A custom standalone resolver runs outside the transaction to avoid a second checkout from a single-connection pool. That resolver cannot hold a plan lock. Keep the runtime transaction resolver wired when deploying or rolling back workers. A paused request is terminal. Never replay an uncertain send as a new command.

Run `pnpm test --maxWorkers=1 test/service/sms-requests.test.ts -t 'checks the current plan'` with isolated PostgreSQL 18. The capture fixture uses each host, a single application connection and both resolver modes. Two initial orders and three subsequent steps on two channels require ten final plan reads in transaction mode. Check that the resumed cancelled order releases its email claim, paused phones are cleared and only the grace-period reminder reaches the captures.

Run `pnpm test --maxWorkers=1 test/service/r4-c-request-fencing.test.ts -t 'checks the rendered offer'` for five changes during the sender claim. Only the identical program reaches the capture. Reviving an earlier program cannot replay a paused email. This check covers the offer at provider invocation. A merchant can still change terms after acceptance, so the existing hosted form and award checks remain necessary.

### SMS decisions at dispatch

After committing a unique attempt, the worker reacquires tenant, order and phone locks. A fresh read checks consent, eligibility, current phone and buyer, the first request and suppression. The worker checks quiet hours again after locking the attempt. An attempt created in this call that has never reached a provider can be released for a later wake. A prior ambiguous attempt always blocks another send. Inbound STOP and carrier opt-outs share the same phone lock. Delivery starts inside the transaction and the network response is awaited outside it.

PostgreSQL trigger fixtures exercise consent withdrawal, a replacement encrypted phone during a wait and an unchanged phone crossing the quiet boundary. The replacement fixture simulates an intervening database change. Normal order replay may retain or clear the phone. A status-only opt-out cannot be matched until its provider message ID has been stored. These checks do not establish carrier callback order or a delivery guarantee.

## Reproduction

Use Node 24, pnpm 10 and the repository's disposable PostgreSQL 18 harness. The original local run passed 228 tests across 19 files, along with type checking and boundary checks. The email follow-up based on `1971574` passed 45 tests across three files with one worker. Reproduce the follow-up and print its query counts with

```sh
REVIEWS_REQUEST_BENCH=counts pnpm exec vitest run --maxWorkers=1 --silent=false \
  test/service/w0a-reminders.test.ts \
  test/service/r4-c-request-fencing.test.ts \
  test/service/request-delivery-scale.test.ts
```

Run the broader checks with

```sh
pnpm exec vitest run --maxWorkers=2 \
  test/service/w0a-reminders.test.ts \
  test/service/sms-requests.test.ts \
  test/service/requests-and-host.test.ts \
  test/service/request-parity.test.ts \
  test/service/r4-c-request-fencing.test.ts \
  test/service/r5-b-request-worker-fencing.test.ts \
  test/domain/request-preview.test.ts \
  test/api/collection.test.ts \
  test/api/hosted-review-form.test.ts \
  test/api/w2a-hosted-form-i18n.test.ts \
  test/api/media-upload-hardening.test.ts \
  test/api/onsite-custom-answers-and-uploads.test.ts \
  test/service/request-delivery-scale.test.ts \
  test/service/custom-questions.test.ts \
  test/service/collection-inactive-tenant.test.ts \
  test/service/incentives-inactive-tenant.test.ts \
  test/service/video-and-incentives.test.ts \
  test/service/w0a-auto-coupons.test.ts \
  test/service/w2c-loyalty-incentives.test.ts
pnpm typecheck
pnpm boundaries:check
node scripts/verify-request-form.mjs
REVIEWS_REQUEST_BENCH=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/service/request-delivery-scale.test.ts
```

## Optional writing ideas

**Get a writing idea** offers a neutral question for the selected product. An empty draft or a mention of time leads to a question about how the product worked. Other drafts get a question about duration or frequency of use. The browser checks only the headline and body when asked. The question stays put as the shopper writes. **Skip this idea** returns focus to the review. Each product keeps its own choice in page memory. No model, network request or persistent storage is involved. The form still requires its usual review text. It never inserts words or requires an answer to the prompt.

On 26 December 2026, 71 focused tests passed. A local browser showed the same choices at all five ratings in 18 locales. Keyboard checks covered opening, skipping, switching products and receipt recovery. The page mounts an empty status region before the first question so assistive technology can observe updates. A rendered check confirms the region is present. Speech output still needs device testing. The two sample submissions carried exactly the expected 130 and 151 bytes of JSON. Against `cef5f6b`, the one-product hosted page grew by 688–759 bytes gzipped across locales (English 10,406 to 11,094). At 390 px light and 1440 px dark, 100 scripted openings each measured 0.1 ms at p95 and p99 through synchronous layout. The median was below timer resolution. These measurements exclude paint. Reproduce with `REVIEWS_PROMPT_BENCH=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/api/w2a-hosted-form-i18n.test.ts` and `node scripts/verify-request-form.mjs`.

C05 remains partial. Literal time cues can miss idioms or match unrelated words. Native-language review, live commerce hosts, later media additions and effects on review quality remain unverified.

## Recovering a lost submission response

On 26 December 2026, the regression at `f1f1b17` reproduced two failures on the implementation from `278f790`. Repeating a signed-link submission created another revision. Reloading the page after a lost response enabled the same product’s submit button.

The hosted form now saves a random command UUID under a digest of the link and product in the current browser history entry before sending. If it cannot record the attempt it does not send. The marker contains no draft, file, rating, product ID or link. No local or session storage is used. The form waits up to 30 seconds for the status and complete JSON receipt. A missing, malformed or mismatched success response or server error leaves the draft and files visible, moves focus to the warning and locks that product. Validation refusals allow correction. Other products remain usable.

Reloading this history entry keeps the affected product locked and discards the draft and files. **Check review status** makes a read-only request. A confirmed attempt goes to the receipt screen without uploading attachments or sending another review. A missing receipt may still be in flight, so the form stays locked and allows another explicit check. A confirmed receipt proves acceptance of that attempt, even if a later revision exists. It says nothing about moderation, publication or delivery of a reward.

Opening the link in a new history entry or losing browser history does not restore a marker. Clients without a key retain the existing edit behavior. No check can distinguish a never-dispatched attempt from an unresolved write. An already-started media upload is a separate operation with a 30-second inactivity limit and a five-minute absolute limit. This flow does not resume uploads.

### API and rollout

1. Apply `0051_collection_command.sql` with the normal migration runner before serving the new API. The migration adds an empty table and indexes. It grants the existing `reviews_app` role select, insert and delete. The standard `scripts/grant-app-role.sql` also revokes updates on subsequent provisioning. Forced tenant row security and a composite foreign key keep the command and review in the same tenant. No historical review is backfilled.
2. Route both the page and requests to compatible servers. Preserve `Idempotency-Key` in requests and successful responses. An old server cannot record a receipt. A client seeing an uncorrelated success will keep the item locked. Rolling application code back requires preserving the table and draining open forms. An old server cannot guarantee deduplication for a new client.
3. `POST /v1/collect/:token/submit` accepts the UUID in that header. The review or revision, custom answers, receipt and any sent invitation’s transition to submitted commit together. A synthetic failure in that transition confirmed that no review or receipt survived the rollback. Subsequent edits preserve the first submission timestamp and cannot overwrite a complaint or bounce. A replay returns 409 before an additional revision can commit. Concurrent duplicates that both pass preflight can consume additional submission quota. A refusal after writing the receipt in the transaction rolls it back.
4. `GET /v1/collect/:token/receipt?productId=…` requires the same header and returns only `{"confirmed":true}` or `{"confirmed":false}` for an eligible product. It checks current tenant lifecycle, recipient, signed invitation, product eligibility, exact link, selected line, unambiguous variant and review state. It uses the public IP budget in a separate scope, default 30 checks per minute. A revoked link or excluded product is unavailable. Erasure hides the receipt immediately and finalization removes it. A tenant purge removes all remaining receipts.

### Browser and database evidence

The 26 December follow-up passed 268 tests in the 19 files above plus `test/domain/form-answer-locales.test.ts` with one worker. Type checking, boundary checks and lint passed. Lint reported 113 warnings. The separate schema and grant checks passed 31 tests in `test/service/security-hardening.test.ts`, `test/store/security-audit-hardening.test.ts` and `test/store/release-migration-scale.test.ts`. The legacy 0041 upgrade regression also passed through migration 0051.

The browser check requires `agent-browser` and Node 24. It starts an ephemeral loopback listener with the real collection handler and a synthetic service. Run `node scripts/verify-request-form.mjs --serve` to inspect the page and press Enter to stop the listener. The automated run exercised Spanish mobile light mode and English desktop dark mode, keyboard product switching, ratings, delayed responses, validation, stalled headers and bodies, stale and incomplete receipts, a server failure after acceptance, unavailable history, reload during a request and repeated checks. The verifier recorded 17 accepted synthetic submissions, 13 explicit checks and four uploads. A synthetic link expiry leaves the item locked with its localized explanation. A failed history cleanup after a successful upload leaves a stale marker. Checking that marker uploaded no second file and made no claim about the attachment or reward. The separate Archway UI audit passed desktop and mobile in both color schemes with zero horizontal overflow. Native-language review and live host validation remain open.

Reproduce the PostgreSQL 18 receipt test and benchmark with

```sh
REVIEWS_RECEIPT_BENCH=1 pnpm exec vitest run --maxWorkers=1 --silent=false test/api/hosted-review-form.test.ts
```

The local test uses the application role and a single pooled connection. The first run measured the receipt service at `e031258`. The second measured `3cdce7b` after moving invitation attribution into the write transaction. Each row has one untimed query-count sample and 100 sequential service lookups on a three-line order. An absent receipt uses a new UUID each time. Timing excludes HTTP, rate limiting and assertions. The test runner shared the machine with other work. RSS is a process high-water mark. These samples establish a query budget, without measuring production concurrency, network round trips or lock contention.

| Revision  | Tenant host | Present | PG client calls | p50 ms | p95 ms | p99 ms | Checks/s | Node CPU ms per 100 | Node peak RSS KiB |
| --------- | ----------- | ------- | --------------: | -----: | -----: | -----: | -------: | ------------------: | ----------------: |
| `e031258` | Shopify     | Yes     |               9 |   3.08 |   8.90 |  13.73 |   241.37 |              136.03 |            132272 |
| `e031258` | Shopify     | No      |               9 |   2.77 |  10.63 |  17.55 |   255.53 |              113.67 |            136688 |
| `e031258` | Commerce    | Yes     |               9 |   3.36 |  20.05 |  25.29 |   188.28 |              110.28 |            151248 |
| `e031258` | Commerce    | No      |               9 |   3.92 |  15.38 |  36.47 |   169.06 |              112.57 |            160240 |
| `3cdce7b` | Shopify     | Yes     |               9 |   3.64 |  13.00 |  18.14 |   187.24 |              134.75 |            134400 |
| `3cdce7b` | Shopify     | No      |               9 |   3.92 |  25.78 |  54.28 |   127.96 |              137.82 |            143968 |
| `3cdce7b` | Commerce    | Yes     |               9 |   2.14 |   8.88 |  89.63 |   195.30 |               96.11 |            154144 |
| `3cdce7b` | Commerce    | No      |               9 |   3.95 |  19.72 |  50.75 |   139.41 |              133.75 |            168576 |

The read path used nine database client calls in every case. The high variation at p99 needs an isolated, repeated load test before setting any latency target.

## Attributing authenticated email bounces

The Resend and SES webhook handlers first verify the report, resolve the tenant and process sender feedback for every recipient. Hard and soft bounces can also stamp `request.bounced_at` for one recipient. The first matched report sets the local observation time. Later reports leave that timestamp alone. A bounce can coexist with a submission or a delivery event. Attribution does not change request state, trigger a send or decide suppression. The sender still owns suppression and telemetry.

The lookup requires an active tenant, exactly one request for the provider message ID in that tenant, a sent invitation with a retained recipient and the corresponding completed send record. It checks the provider, message ID and recipient HMAC against that record. Campaigns and Klaviyo also use the Resend transport label. The sender records the adapter checked at dispatch as `result.invitationAdapter` on successful receipts with that label. The schedule can predate a policy change and cannot establish which adapter sent the email. SES has its own transport label and remains identifiable on older receipts. No new customer data or schema is needed.

An early report without a committed mapping, multiple recipients, ambiguous IDs, a Resend receipt without direct adapter evidence, a missing send record or an erased recipient leave the timestamp empty. A verified retry can fill an earlier gap after the mapping commits. There is no automatic replay or historical backfill. Counts cover matched invitations only. Live provider verification remains open.

Reproduce the local application-role run on disposable PostgreSQL 18 with

```sh
REVIEWS_BOUNCE_BENCH=1 pnpm exec vitest run --maxWorkers=1 --silent=false \
  test/service/request-bounce.test.ts test/service/w0a-reminders.test.ts \
  test/service/r5-a-mail-sender-fencing.test.ts test/api/app.test.ts \
  test/service/r4-c-request-fencing.test.ts test/service/request-delivery-scale.test.ts
```

All 92 tests passed. The fixture uses synthetic provider dispatch, signed bodies, a test tenant resolver and the real webhook handlers. Shopify and Commerce tenants share an email and provider message ID. Tests cover invalid signatures, early and repeated reports, a prior submission, wrong transport and recipient, switching between Campaigns and Resend in both directions before dispatch, ambiguous and erased sends, and unchanged suppression and event counts.

Each benchmark row measures 100 sequential duplicates of a recorded hard bounce, alternating between sender feedback alone and the complete handler. One untimed request per row counts PostgreSQL client calls. Timing includes signing, in-process request construction and processing, without provider or HTTP network latency. RSS is the process high-water mark. The additional transaction rechecks tenant, redaction and attribution on retries because sender deduplication can precede request bookkeeping. It adds six database client calls. The shared machine and small samples limit conclusions about tail latency.

| Provider | Handler          | PG client calls | p50 ms | p95 ms | p99 ms | Reports/s | Node CPU ms per 100 | Node peak RSS KiB |
| -------- | ---------------- | --------------: | -----: | -----: | -----: | --------: | ------------------: | ----------------: |
| Resend   | Sender only      |               6 |   1.69 |  33.03 |  81.56 |    176.43 |               79.55 |            123904 |
| Resend   | With attribution |              12 |   3.52 |  19.99 |  36.74 |    160.68 |              148.11 |            123920 |
| SES      | Sender only      |               6 |   1.68 |  12.17 |  27.74 |    268.43 |               68.57 |            126992 |
| SES      | With attribution |              12 |   3.42 |  46.08 |  82.55 |    104.35 |              120.54 |            126992 |

## Request benchmark

The harness measures order creation, delivery trigger and a due-job pass through the in-memory capture adapter, using one application connection. Each size has one untimed query-count sample and 100 timed unique orders. Each iteration checks one captured invitation, the intended recipient, a single sent row and at most seven selected lines. Timings exclude the final assertions. Both host values exercise the shared request service.

The final review check added one query. The follow-up recorded 149 calls for each combination of host and line count. The first set of timings below predates that check.

| Tenant host | Lines | PG client calls | p50 ms | p95 ms | p99 ms | Orders/s | Node CPU ms per 100 | Node peak RSS KiB |
| ----------- | ----: | --------------: | -----: | -----: | -----: | -------: | ------------------: | ----------------: |
| Shopify     |     1 |             148 |  56.85 | 185.83 | 239.88 |    13.22 |             1386.90 |            154624 |
| Shopify     |     7 |             148 |  53.12 | 137.15 | 177.45 |    16.21 |             1028.59 |            160064 |
| Shopify     |   500 |             148 |  97.40 | 251.64 | 326.68 |     8.95 |             1406.24 |            217424 |
| Commerce    |     1 |             148 | 124.64 | 260.19 | 342.23 |     7.49 |             1344.35 |            233488 |
| Commerce    |     7 |             148 | 123.21 | 275.64 | 357.33 |     7.18 |             1377.32 |            233488 |
| Commerce    |   500 |             148 |  98.09 | 236.26 | 358.63 |     8.95 |             1350.57 |            233488 |

A later run on `10a7a16` used the new final review check. Each of 600 timed synthetic orders produced one captured message. The per-size control order recorded 149 database client calls in every cell. Concurrent activity on the shared machine included a large import. The runs cannot establish the latency impact of adding that check.

| Tenant host | Lines | PG client calls | p50 ms | p95 ms | p99 ms | Orders/s | Node CPU ms per 100 | Node peak RSS KiB |
| ----------- | ----: | --------------: | -----: | -----: | -----: | -------: | ------------------: | ----------------: |
| Shopify     |     1 |             149 |  47.53 |  91.80 | 126.28 |    18.35 |             1262.70 |            156144 |
| Shopify     |     7 |             149 |  41.40 | 264.26 | 297.53 |    10.66 |             1295.74 |            161904 |
| Shopify     |   500 |             149 |  31.07 | 174.59 | 217.86 |    19.55 |             1152.57 |            218656 |
| Commerce    |     1 |             149 |  20.14 |  37.97 |  45.06 |    44.50 |              809.59 |            249296 |
| Commerce    |     7 |             149 |  26.94 | 108.80 | 145.62 |    27.71 |              767.62 |            256928 |
| Commerce    |   500 |             149 |  27.97 |  80.07 | 163.34 |    26.71 |              993.67 |            262864 |

The query-count check guards against per-line queries. It includes transaction control and workflow bookkeeping. It counts calls to `pg.Client.query`, which can differ from network round trips. Peak RSS is the cumulative process high-water mark. The run used a shared Mac Studio, Node 24.22.2 and local PostgreSQL 18.4 with test durability settings. The host groups ran sequentially under changing load. These figures cannot establish a host advantage, tail-latency objective or production capacity.

## When review acceptance races dispatch

The [early receipt fixture](../../test/service/request-early-receipt.test.ts) pauses the synthetic sender before transport and again after the provider begins accepting a request. It covers both Shopify and Commerce. There is no live account or delivery claim in these checks.

- A signed-link acceptance on a claimed first request can stamp its earliest submission time while it stays scheduled. Only a confirmed sender result can advance that invitation. Refusal clears provisional attribution. Cancellation remains terminal even after the provider has accepted a message.
- The final checks for email and SMS now consider a signed-link review of another eligible product on this order, including one outside the rendered product limit. A review from a different tenant or an erased review cannot satisfy this condition. Neither channel gains permission to send.
- The paired reminder and order tests used one permitted product in the message and a second eligible product on the form. Before the correction, the email or next SMS could still go out. The revised capture checks held them back. The synthetic delivery benchmark still observed 149 application database calls at one, seven and 500 lines for each host.

```sh
unset TEST_DATABASE_URL
pnpm test --maxWorkers=1 --silent=false test/service/request-early-receipt.test.ts \
  test/service/sms-requests.test.ts test/service/request-delivery-scale.test.ts \
  test/service/request-bounce.test.ts test/service/r4-c-request-fencing.test.ts
```

## Split shipments and refunds

The [signed webhook tests](../../test/service/requests-and-host.test.ts) use synthetic Shopify and Archway Commerce shops, isolated PostgreSQL and an in-memory mail capture. A shipment used to set the delivery timestamp for the entire order. Even an explicit partial fulfillment could start the fallback timer if the order listed a shipment.

The receiver now compares one delivered shipment with every stored order line and quantity under the order lock. The line order can differ. A subset, a short quantity, duplicate IDs or an empty list cannot start a request. A delivery without a line list works only for one line of one unit. For compatibility with the two synthetic host formats, the parser assumes one unit when a fresh order or delivery line omits quantity. Older stored lines without a quantity cannot prove delivery. Neither can an invalid quantity, a missing line ID or an order whose parser discarded a line. A cancelled or voided shipment report cannot establish delivery. These checks rely on the host supplying the complete order and cannot detect lines omitted upstream without any indication.

The [Shopify shell test](../../test/api/shopify-shell-bridge.test.ts) and both direct host fixtures cover a partial fulfillment that adds a second product and withdraws marketing consent. The service records those changes before the next delivery. A fulfillment snapshot cannot restore consent on a previously declined order. An event with no line list leaves the previous lines intact. If a supplied list has no usable lines, the service preserves existing display items and invalidates shipment coverage.

The [consent replay fixture](../../test/support/fulfillment-consent.ts) sends the same signed scenarios through both direct hosts and the Shopify shell. A matching fulfillment that omits email or SMS consent keeps that channel’s previous value. An SMS withdrawal before, during or after scheduling clears the saved phone and leaves email eligibility unchanged. An email withdrawal does not disable a previously authorized text. A replacement customer receives neither channel’s permission from the previous recipient. These checks use the subscribed-only policy and synthetic destinations during allowed hours. They do not verify live host consent propagation.

The service does not add separate shipment notifications together. It waits for a single matching delivery or an order with `fulfillment_status` set to `fulfilled` on `orders/fulfilled`. An array of shipments alone no longer starts the fallback timer. This can delay or prevent a request if the host omits full status. An explicit cancellation or void still stops collection. In these tests the first matching delivery starts a seven-day timer, and full fulfillment starts a fourteen-day fallback. Replays of the same shipment leave the original schedule intact.

On both direct hosts and the signed Shopify shell, a full order snapshot returns the PostgreSQL row version from its write. Before setting the fulfillment time, the scheduler compares that value with the locked order. An intervening write prevents that attempt from starting a timer. A later full notification can schedule the current order. The comparison reuses the write and the existing locked read. It applies only across these two transactions. It cannot identify an out-of-order host event that overwrites newer data, or prove the contents of a status-only notification.

Repeating a full notification with the same lines and unknown quantities leaves the original schedule in place. Variants that share a fallback product ID must keep the same order. That quantity still cannot establish delivery on its own. Run `pnpm test --maxWorkers=1 test/service/requests-and-host.test.ts test/api/shopify-shell-bridge.test.ts -t 'locked revision|legacy fulfillment|same order revision'` to exercise an intervening partial write and a duplicate legacy notification.

Once a shipment starts a schedule, adding, removing or replacing a line, changing a variant or quantity, introducing a duplicate line ID or supplying an unreadable line list withdraws pending email and SMS requests. The service keeps the order and historical sends. It does not automatically reinstate the schedule. An omitted line list leaves the existing lines intact. Reordering uniquely identified lines and changing display text alone do not withdraw the schedule. A change while the message is being rendered still passes through the final locked selection check.

Run `pnpm test --maxWorkers=1 test/service/sms-requests.test.ts -t 'shipments without'` to replay both hosts, including saved eligibility for the first request and reminder. The final email check reads the current request in the same query as the existing review check. SMS drops the stored phone on withdrawal. No check can recall a message a provider has already accepted.

On `orders/create` replays the paid, partially refunded and refunded buyers with consent each receive one captured invitation and one reminder. A refunded buyer without consent exits at the first step with `no_consent`. Varying a synthetic rating field has no effect. The request policy excludes refund and rating signals. These cases do not establish standalone `refunds/create` support, live host payloads, financial reconciliation or external delivery. Verify actual line identifiers, quantity conventions and complete fulfillment events on each installed host before rollout.

```sh
env -u TEST_DATABASE_URL PG_BIN=/opt/homebrew/opt/postgresql@18/bin repo-run pnpm test --maxWorkers=1 test/service/requests-and-host.test.ts test/api/shopify-shell-bridge.test.ts
```

## Remaining evidence

- Profile the 149 calls by workflow step, transaction overhead, lock wait and transport cost on a controlled worker. Test mixed-tenant contention and compare changes against an interleaved baseline.
- Qualify the provider acknowledgement boundary, outbound latency and consent propagation with approved test accounts. No external mail, SMS, Shopify Plus or Archway Commerce service participated.
- Verify real devices, screen readers and large video uploads separately. The browser fixture captures a synthetic PNG and uses a stubbed service. Failed upload resumption and cross-session drafts remain outside this proof.
- Obtain independent review and CI results for the integrated revision.
