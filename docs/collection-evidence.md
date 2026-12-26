# Review request and hosted form evidence

Local run on 25 December 2026, based on `402ddd3`. All destinations were synthetic. The release gates in [Reviews parity](reviews-parity.md) still apply.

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

The signed-link form waits up to 30 seconds for the status and JSON receipt. A missing or invalid receipt or server error leaves the draft and files visible, moves focus to the warning and blocks further submissions and uploads for that product on this page. Another product remains usable. Reloading loses this state. A GET cannot establish which revision was saved and another accepted POST can create a revision. A stalled upload also has a 30-second inactivity limit and a five-minute absolute limit. A timeout cannot prove that a write failed.

The browser check requires `agent-browser` (tested on 0.43.0). It starts an ephemeral loopback HTTP listener with the real collection handler, synthetic service responses and no customer account. It submits two different ratings, handles a delayed response and a failed attempt, then verifies the photo reached only the correct review ID. With accelerated timers, Spanish mobile and English desktop fixtures also stall headers or JSON, simulate a failure after acceptance and return an incomplete edit receipt. No attachment was uploaded for an uncertain review. Successful revision receipts on both viewports did allow an upload to the confirmed review. The complete run recorded 14 accepted synthetic requests and four uploads. Run with `--serve` for interactive inspection of the synthetic page. Press Enter to close the listener.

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

## Remaining evidence

- Profile the 149 calls by workflow step, transaction overhead, lock wait and transport cost on a controlled worker. Test mixed-tenant contention and compare changes against an interleaved baseline.
- Qualify the provider acknowledgement boundary, outbound latency and consent propagation with approved test accounts. No external mail, SMS, Shopify Plus or Archway Commerce service participated.
- Verify real devices, screen readers and large video uploads separately. The browser fixture captures a synthetic PNG and uses a stubbed service. Failed upload resumption and cross-session drafts remain outside this proof.
- Obtain independent review and CI results for the integrated revision.
