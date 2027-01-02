# Rehearse recovery, publication and withdrawal

Use a clean checkout with Node 24, pnpm 10.34.7 and local PostgreSQL 18. Use only the generated fixtures and capture adapters. None of these tests authorizes a merchant cutover. Follow the [pilot runbook](../pilot-cutover-runbook.md) for writer ownership and approval.

## Recover an interrupted import

Use the [six-case recovery procedure](migration-switch-recovery.md) for Yotpo, Judge.me and Okendo on both hosts. The initial Yotpo-only results below are a historical baseline. The Commerce fixture has no Shopify writer.

For the native rating comparison, see [memory and timing results](rating-file-memory.md). For held email attempts and publication checks, follow [reply delivery recovery](reply-delivery.md).

```sh
unset TEST_DATABASE_URL
REVIEWS_SWITCH_REHEARSAL=1 pnpm test --maxWorkers=1 --silent=false test/service/migration-switch-recovery.test.ts
```

The [rehearsal](../../test/service/migration-switch-recovery.test.ts) skips an externally supplied database because it changes the outbox constraint to inject a write failure. The fixture owner refreshes statistics and measures that cost separately. The import and reconciliation use the restricted application role. Without the scale flag each host uses 101 records. At scale the baseline has 90,000 records. The second file overlaps 5,000 and reaches 100,001 distinct identities.

On 26 December 2026 both fixture hosts preserved 95,000 committed identities. These included 89,411 publication decisions and 5,589 held reviews without a decision. Retry merged 10,000 rows and created 5,001. The independent checks found 94,118 public reviews, 5,883 held reviews, matching five-star distributions and 376,472 distinct open publication jobs per store. No request, email, SMS or reply command was recorded. A cold verification read was cancelled after 126 seconds on the first Mini attempt. After a separate 233–440 ms statistics refresh, checking the preserved rows took 1.05–1.26 seconds on PostgreSQL 18.7.

The test captures one Shopify rating write, pauses the writer during its next confirmation, resumes seven products manually and pauses again. Commerce has no Shopify writer. The open jobs remain queued. The operator must reconcile those jobs, prove a single writer and restore the prior provider in an authorized environment. A pause cannot reverse an earlier publication.

## Check a two-product order

```sh
REVIEWS_JOURNEY_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/multi-product-journey.test.ts
REVIEWS_PROMPT_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/w2a-hosted-form-i18n.test.ts
node scripts/verify-request-form.mjs --offers-only
```

The [journey](../../test/api/multi-product-journey.test.ts) runs both hosts through the application role. Duplicate delivery and worker retries must produce one captured invitation. The two signed submissions give one and five stars. Verify the incentive label on first publication, before the award worker runs, and again after the single reward for that order. Compare individual reviews, public pages, rendered HTML, structured data and product feed XML at each withdrawal. The last replay must issue no extra award or invitation.

Each new signed request email records the reward kind and a fixed-size reference to the tenant and program terms, or an explicit absence of an offer. The link omits the raw terms. The form advertises only a matching, enabled and entitled program. The first submission preserves the invitation’s disclosure even if those checks fail. In that case, or if the email offered nothing, the review cannot earn a later award. A required photo can delay an eligible award.

On a reopened form, the selected product determines the visible offer. Check both the original link after restoring a disabled program and a later reward reminder after the shopper submitted through a link with no offer. A blocked review stays ineligible. Another product on that order can still qualify. The JSON response reports eligibility per product for new email links and reports the disclosure and media rule for the selected product. Switch products with the arrow keys and check both directions. The browser uses the submission result to hide stale terms and suppress reward messages on edits and recovered receipts. A missing required attachment shows only the media reminder. An offer at submission does not confirm that a provider issued or delivered a coupon.

A changed program or inactive order blocks a new award or pending coupon retry. After resolving billing, the worker checks the pending reservation, order, review and program in a single database snapshot before requesting the coupon. It resolves billing again before reading the email recipient. Expired codes cannot be requested or mailed. An expired reservation remains available for reconciliation. Opting out stops email delivery without withdrawing an earned coupon.

The two-host rehearsal on PostgreSQL 18 counted 37 and 36 statements per submission and 100 statements for 100 public page reads, unchanged from the prior rehearsal. Total statements rose from 466 to 476 per two-product journey. Each coupon adds two entitlement checks, a pending reservation check and a program read. The two deliberately replayed submissions also resolve billing before checking the saved command. The counts exclude transaction control and tenant setup. Timings cover local page calls and rendering.

The loopback browser fixture exercises keyboard selection, disabled terms, edits and media reminders at 390 px light and 1440 px dark. Switching products made no requests. Against `4c565207`, the one-product hosted page grew 138–143 gzip bytes across 18 locales, including English from 11,094 to 11,235. The separate storefront widget measured 24,442 bytes at default gzip and 24,384 at level 9. Both pass the 25,000-byte gate.

Before enabling new links, update all collection and award workers together. An older worker ignores the extra fields. Pause issuance before rollback and reconcile pending provider calls. Each link stands alone, including reminders. For older, SMS and customer-account links that carry no signed terms, new submissions save the active eligible program reference at submission. If no offer applies, the new review is ineligible even if a program starts before the worker runs. A later attachment cannot switch the award to a different program. No such reference can be inferred for historical reviews. Reconcile those separately before resuming jobs. To show reward messages, match the form’s `incentiveVersion` to the receipt’s version and require a new review with `incentiveStatus` set to `offered`. A version authorizes no reward. No prior invitations or reviews are reconstructed. Before a pilot, verify the handling of those links, in-flight provider changes, loyalty delivery and withdrawal receipts with the authorized operator.

### Check one reward per order

Run `pnpm test --maxWorkers=1 test/service/coupon-after-checks.test.ts test/api/multi-product-journey.test.ts` with local PostgreSQL 18 and `TEST_DATABASE_URL` unset. For one delivered order with two products, expect one invitation, one reward and at most one coupon email. Both submitted reviews keep the signed offer reference and disclosure. A clean screening or publication can qualify a review. An edit can clear a held review. The decision ignores rating. An existing rejection cannot disqualify a clean review. Manually issued rewards, points and automated coupons share the same tenant and order limit. A signed offer still requires an active order belonging to the reviewer.

The first reservation holds the order during provider work. A second submission can schedule recovery of an unfinished reservation after one minute if it will still be valid then. A late screening pass can authorize an undispatched reservation within its original lifetime. The Shopify Flow incentive action and automatic submission, photo, publication, edit and order recovery jobs require a stored offer reference that matches the active program. This also applies to old queued work, including a job that already issued a coupon and has yet to send it. Pause the workers during rollout. Do not infer missing terms from the current program. Internal callers that rely on automatic awards must record the offer actually shown to the buyer and supply a matching order. Manual awards remain distinct and do not initiate mail. A historical verified review without that reference stays ineligible for these jobs. Enabling a program later cannot replace missing evidence. All retries preserve the original code and expiration. A provider reporting an occupied code or losing its response requires reconciliation. Never extend the deadline or mint a replacement automatically.

#### Preserve an order limit through erasure

In a disposable PostgreSQL 18 database, pause reward, mail and erasure workers and apply migrations through `0064_order_reward_consumed.sql` as the migration owner. Measure the table lock wait and check that the application role still sees only its own orders. Upgrade all writers and readers together. Verify both hosts with the one-reward test above.

The new flag starts false. Existing linked reservations, including revoked and pending ones, already count. When individual erasure removes the link, that transaction sets the flag on the existing order. The flag keeps no buyer or review identifier. Provider revocation leaves it set. Store redaction removes it with the order. Erasing an unrewarded review leaves the order eligible.

#### Protect a reward before the host order arrives

Apply `0065_review_erased_order_reward.sql` after 0064, then reapply `scripts/grant-app-role.sql`. Check both hosts with the same one-reward test. A native review can name an order the host has yet to send. When erasing a linked reservation without an order row, the finalizer stores a tenant-scoped HMAC and its key label. It saves no raw order, review or buyer identifier. The issuer checks that marker even after a later order import. Reviews with no order identifier keep their per-review limit. Signed invitations still require an active matching order.

Treat these markers as pseudonymous data. Keep the tenant's original key material available under its original key IDs through rotation. Check the distinct labels in `review_erased_order_key` against the configured keyring before retiring any key. A missing label blocks new order-linked rewards for that tenant with `order_inactive`. Restore the original key before retrying. Never reuse a key ID with different material. Only store redaction removes labels and their dependent markers. The application cannot update a marker or directly delete one.

The upgrade cannot infer links scrubbed before these protections were installed. Reconcile affected orders separately before enabling rewards. For rollback, keep rewards paused and preserve the column, both tables and all keys. Older workers ignore these protections. Resume only with compatible readers and erasure writers or after reconciling affected orders and pending provider work.

#### Prepare the order lookup index

Migration 0066 indexes every review with an order, including pending rewards and non-request sources. It does not change signed-link uniqueness. An ordinary build inside the migration transaction blocks writes while the index is built. For a large live table, rehearse an online build with the migration owner first. Use a standalone statement outside any transaction before 0066, with the same schema, names, key order and predicate.

```sql
CREATE INDEX CONCURRENTLY review_order_lookup ON public.review USING hash (order_id)
  WHERE order_id IS NOT NULL;
```

The index uses a fixed-size lookup value because a native order ID can exceed the B-tree entry limit. Both reward queries check the complete order ID and tenant under row-level security. Equal order numbers in different stores share an index bucket. Rehearse high-frequency order IDs across tenants and check plans under the application role. Check free space, write impact, long transactions and replica lag. Inspect pg_index for readiness and validity. Stop if a previous attempt left an invalid or different index. Resolve that state with the owner before retrying. The migration verifies the existing index. An application rollback can keep it. Run `pnpm test --maxWorkers=1 test/store/order-reward-lookup.test.ts test/store/release-migration-scale.test.ts` on a disposable PostgreSQL 18 database. Compare hits and misses under reviews_app. Record the observed plan and latency with the real order distribution before rollout.

### Reconcile pending coupons

A lead can read `GET /v1/admin/incentives/reservations?limit=50` in the active store. Follow the returned `next` value as `after` until it is null. The limit is 1–200. The list uses review UUID order and contains only review ID, reservation time, expiration time and an expiry flag. Erased reviews are excluded. A page is a live read. For a cutoff, pause writers and check again from the beginning.

Pending means a reservation exists without a completed local issuance. A provider may already have accepted the request. Keep issuance and sending paused until the authorized operator reconciles the provider receipt, submitted terms, active order and eligibility. At expiry, leave the record for investigation. Never create a second code or email a customer based on this list.

The [workflow regression](../../test/service/incentives-inactive-tenant.test.ts) exercises loss of billing access after reservation. Restoring access and repeating the submitted event does not restart that completed job. The existing issue operation can retry a still-eligible reservation using the same code. It does not send the coupon email. Optional attachments do not start an award workflow. A required attachment can trigger one if the review has no existing reservation or issuance. The worker rechecks that condition at its first attempt and records the result so a provider timeout can reuse its own reservation. Before upgrading, drain or reconcile existing media jobs that lack this recorded check. Confirm delivery separately. To profile a two-row page on each local host fixture, set `REVIEWS_JOURNEY_BENCH=1` and run that file with `--silent=false`.

### Check coupon expiry

Run `pnpm test --maxWorkers=1 test/service/incentives-inactive-tenant.test.ts test/service/video-and-incentives.test.ts` with `TEST_DATABASE_URL` unset and local PostgreSQL 18. The synthetic Shopify and Commerce stores use a memory discount provider and captured email. The Shopify adapter tests stub session and currency lookups. These tests cannot establish live redemption or provider delivery. Commerce still requires a configured provider.

The reservation expires at its stored UTC instant. Shopify rechecks the clock after session and currency lookups before requesting the discount. After the provider replies, the worker checks again under the issuance lock. A confirmation at or after the cutoff leaves the reservation pending with its provider ID, if supplied. Check that the review keeps its existing disclosure and that there is no new issuance notification or email. Reconcile the provider receipt before any recovery. A late reply does not authorize a replacement.

An already issued coupon stays on the ledger. The worker checks its deadline before reading the recipient. The runtime checks again at the mail transport after claiming the send. An expired claim records a local rejection and leaves the recipient eligible for other messages. A timeout after starting transport remains unknown. Never replay such a send without provider reconciliation. A standalone custom sender must enforce the cutoff at its own transport.

For erasure, verify the revocation receipt against the stored provider and discount ID. Missing IDs, absent revocation adapters and stale responses cannot confirm revocation. The automatic worker stops after ten failed retries. A cleared pending flag with a null revocation time and an external ID remains unconfirmed. Investigate it separately. Before rolling back code, pause issuance and mail workers and reconcile pending reservations, unknown sends and outstanding revocations.

#### Test migration 0061 and receipt recovery

In a disposable PostgreSQL 18 database, pause issuance, mail, erasure and retry workers. Apply migrations through `0061_incentive_additional_receipt.sql` with the migration owner, then reapply `scripts/grant-app-role.sql`. The new table references the existing tenant and review key on `incentive_issuance`. Check lock waits during foreign key creation. Existing primary receipts stay in place. This migration cannot reconstruct IDs lost before the upgrade.

Run `pnpm test --maxWorkers=1 test/store/release-migration-scale.test.ts test/service/incentives-inactive-tenant.test.ts test/service/security-hardening.test.ts test/service/pr42-content-lifecycle.test.ts` with `TEST_DATABASE_URL` unset. Check that the application role can update retry state only and that a foreign tenant cannot read or attach a receipt. Resume workers together on the updated code. Older workers cannot see additional receipts and may discard them during redaction.

A later real ID fills an empty slot, even after issuance. For a second distinct ID, inspect `incentive_additional_receipt` with the same tenant and review key. Extra IDs are eligible for retry only once the parent is erased. The worker applies one batch limit across primary and additional IDs and gives each ID ten retries. Read both tables when reconciling a reservation. An unavailable adapter cannot confirm revocation. On shop redaction, pending IDs keep the scrubbed issuance until the host grant ends. Removing the issuance also removes its extra receipts.

Before a code rollback, pause the same workers and drain in-flight requests. Reconcile all additional receipts and unconfirmed IDs with the issuing provider, including exhausted retries. Keep the new table and grants intact. If any live or unresolved ID still depends on it, keep the receipt-aware workers and fix forward.

#### Protect unresolved coupon creates during redaction

Before applying `0063_incentive_unresolved_creates.sql`, pause the same workers and reconcile outstanding provider calls. Run all migrations in order on a disposable PostgreSQL 18 database as the migration owner. The additive counter defaults to zero for existing rows. Measure the table lock wait on staging. The nonnegative check covers new writes immediately. Validate it separately with `alter table public.incentive_issuance validate constraint incentive_issuance_unresolved_creates_nonnegative` when the table scan is acceptable.

Each provider call records one unresolved create before dispatch. A completed response decrements it in the transaction that records the ID. A crash or ambiguous provider failure leaves an unknown outcome. Retrying the same reserved code cannot clear another call's count. Scrubbed reservations with unresolved creates survive shop redaction while grant removal is pending. A confirmed end of the host grant removes them and all associated IDs. A late null or duplicate ID cannot bypass a scheduled retry.

Check `test/service/incentives-inactive-tenant.test.ts` for concurrent creates, partial redaction, timeouts, grant end, expiry under lock and retry deadlines. Before rollback, stop workers and reconcile all nonzero counts and unconfirmed revocations. Older workers cannot protect pending creates. Keep the schema intact and fix forward while any outcome is unknown.

## Compare concurrent inbox reads

Use a second clean checkout of this repository with frozen dependencies at `496619706fb5d25715ef9aeb67c7b63c8648a321`. Both revisions perform three page statements. The [published filter](../../src/store/decided-reviews.ts) now matches tenant revisions by rating and checks the published revision pointer before searching for active decisions. The cached published rating can drift. Pending edits remain excluded. Text search and other states retain the existing path.

```sh
unset TEST_DATABASE_URL
REVIEWS_INBOX_MIXED_BASELINE=/path/to/clean/49661970 REVIEWS_INBOX_RATING_SCALE=1 \
  pnpm test --maxWorkers=1 --silent=false test/store/inbox-mixed.test.ts
```

The [comparison](../../test/store/inbox-mixed.test.ts) rotates eight reads across two connections while a third connection edits an internal note. Removing the scale flag preserves the [six-task run](inbox-count.md). The 26 December Mini run at `7eef3d8a` matched 2,000 measured pages across 125 pairs of bursts with 256 confirmed edits including warmups. Values below are nearest-rank wall milliseconds including queueing.

| Task                         | Previous p50 / p95 / p99 | Revised p50 / p95 / p99  |
| ---------------------------- | ------------------------ | ------------------------ |
| 40,000 reviews, one star     | 140.57 / 281.23 / 304.14 | 109.76 / 234.94 / 259.07 |
| 40,000 reviews, five stars   | 138.72 / 259.99 / 280.15 | 87.53 / 193.44 / 235.63  |
| 10,000 reviews, offset 4,000 | 157.74 / 236.20 / 265.46 | 128.20 / 195.77 / 276.77 |

Seven of eight p99 values fell. The deep page rose. A separate four-reader experiment also found higher tails for some unmodified queries. Giving the small store earlier access displaced a large-store read and raised the slowest delayed burst. Keep the existing pool settings and qualify sustained traffic on representative infrastructure before setting a service objective.
