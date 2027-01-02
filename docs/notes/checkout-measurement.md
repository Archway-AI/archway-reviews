# Reading checkout experiments

Studio, the admin experiment report and MCP read the same checkout exposures and attributed orders. The denominator is assigned carts per variant. Each converted cart counts once for completion even when several orders name that cart. Average order value counts orders. Revenue per session counts all exposed carts, including those with zero revenue. The variance calculation squares the sum for each cart. A 100-unit order and a 300-unit order on one cart contribute 160,000 squared units.

Use the named holdout, sample size and completion uncertainty when evaluating an experiment. No difference and a negative difference are both valid results. The [interaction report](../../src/domain/attribution.ts) separately attributes individual product lines after a review interaction. Adding the two reports would count overlapping orders. Neither report estimates the effect on returns.

## Amounts

The shared webhook parser accepts a three-letter uppercase currency and a nonnegative price. `total_price` is in major units and `total_price_cents` takes priority as integer minor units, including when encoded as text. For example, a JPY price of 1500 records 1500 units. A KWD price of 1.355 records 1355. A payload missing required amount information, a test order, or an order already cancelled or voided at intake is excluded from this checkout calculation. A later cancellation recorded against the request order excludes it from reporting and recalculates the affected UTC days. The cart stays in the denominator. A delayed retry cannot restore the conversion while the cancellation is recorded. Reconcile missing host events, corrections predating this upgrade, test orders recorded by old code, partial refunds and returns separately. Producers that previously sent numeric minor units in `total_price` must switch to `total_price_cents` before upgrading. The three-letter validation does not verify the currency against a registry.

- A single verified currency appears in `currencyCode`. Money fields use its minor units. There is no exchange-rate conversion.
- Before any order the response omits the currency. Studio leaves monetary cells empty.
- A legacy order, multiple currencies or a total outside the safe integer range sets the currency and monetary fields to null for the entire experiment. The service withholds monetary inputs from both kernels. It still returns counts and completion lift. Clients must preserve nulls.
- The daily rollup describes each variant and UTC day. Inspect `amount_in_minor_units` before using money from it. This flag is false for pre-upgrade rows and for unavailable amounts. A cart's orders on different days contribute to different daily totals. The lifetime report reads the ledger directly.

## Upgrade and recovery

Follow the [pilot runbook](../pilot-cutover-runbook.md). Rehearse on PostgreSQL 18 with a backup and a copy of the migration ledger. Pause all checkout writers and daily refreshes through [0057](../../migrations/0057_checkout_amount_basis.sql), [0058](../../migrations/0058_later_media_approval.sql) and [0059](../../migrations/0059_checkout_cancellation.sql). Budget time for the tenant and order index build. Earlier cancellations require separate reconciliation. A new cancellation retains the cart link so a later erasure can remove exposure and conversion rows. Allow for exclusive table locks. The migration preserves the original amounts, marks the basis unverified by default and allows null amounts on new daily summaries. Apply the existing grants after the migration. Upgrade readers, workers and writers together. Confirm unverified history stays hidden and reconcile eligible carts and orders. Never infer the unit of a historical value from its size or recertify it on webhook replay.

On rollback pause experimental reporting and daily refreshes. Retain the ledger and migration. An older writer does not mark the unit and an older reader can add incompatible amounts. Restore a compatible revision before reopening. Corrections of historical data need separate evidence and authorization.

For the synthetic PostgreSQL check run the following with an isolated database.

```sh
env -u TEST_DATABASE_URL REVIEWS_LIFT_PROFILE=1 pnpm test --maxWorkers=1 --silent=false test/service/checkout-cro.test.ts test/service/w2b-attribution.test.ts test/store/release-migration-scale.test.ts
```

The profile makes 101 service calls after three warmups against 10,000 carts and 5,000 orders. It checks both arms on every call. It excludes HTTP and the hosting platform.
