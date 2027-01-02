# Purchased variants and moderation recovery

## Rollout and rollback

Use a disposable PostgreSQL 18 checkout to rehearse the entire sequence. The changes require [0052 for Q&A](yotpo-qa.md), [0053 for targeting](../../migrations/0053_custom_question_variants.sql), [0054 for visibility](../../migrations/0054_answer_visibility.sql) and [0055 for historical answers](../../migrations/0055_restrict_historical_answers.sql). Check the exact migration ledger and use the existing runner and application grants. Do not enable targeting between migrations.

1. Pause question configuration, review edits, imports and answer writers. Inventory existing keys, answer counts and historical visibility per tenant. Deleted or previously broadened definitions cannot be reconstructed from current rows alone. Resolve unknown historical restrictions against the merchant inventory before proceeding.
2. Apply the migrations in order using the authorized migration role. The historical update fails if row policies would hide data from it. It matches on tenant and attribute key, retains stricter decisions on replay and locks definition edits. Schedule for the measured maintenance window on a representative clone. Lock time and write volume at production scale remain unqualified.
3. Verify through the normal restricted application role. Compare public cards, filters, both bundle signatures, the product attributes endpoint, custom-question distributions and the stored inventory. Variant answers stay out of product-wide distributions and public cards. A profile answer hidden on the card can contribute to aggregate counts. Separately review permitted partner exports and aggregate privacy limits. Updating a definition does not retroactively expand the stored audience.
4. Move the API, hosted form and Studio readers and writers together before resuming edits. Reconcile a ten-row review and a mixed-variant order. Keep both versions of the private source evidence until acceptance. No production change is authorized by this document.

If the rollout fails, keep those writes paused. Preserve all four migrations and the existing answers. Earlier writers can clear answers they no longer display, and earlier Studio clients cannot read a list containing variant definitions, even disabled ones. Earlier direct reads may ignore the visibility rules. Do not serve affected public reads with an older build. Use a compatible forward correction and verify the inventory again. [Sender ownership](../pilot-cutover-runbook.md) remains a separate gate.

## Merchant behavior

Open **Collect → Custom questions**. Choose **Only these purchased variants**. Specify one product and 1–500 distinct variant IDs. Use the identifiers on the order, not display labels. An order with only one known variant of that product qualifies, even across repeated lines. Conflicting or missing evidence suppresses the targeted question. A shopper cannot select the variant in the request. Public product forms cannot establish a purchase.

The review can hold ten attributes. Existing hidden answers and imported attributes occupy slots. Applicable stored answers remain editable. New required questions take priority over new optional ones in the remaining space. If a required question does not fit, it is not offered or enforced. The form and both answer writers use the same selection. An older client that omits the whole `customAnswers` object skips the answer step. Category rules, choosing between several purchased sizes, and variant-specific public distributions remain open.

In **Reviews → Moderation**, a failed response leaves the action unconfirmed. Compare the review ID and revision with **All reviews**. Only retry selected unchanged rows that lack confirmation. The retry keeps the original command and reason. A definitive refusal needs correction. Receipts describe earlier actions. Check for newer decisions. Undo is a separate confirmation per rejection and can return a review to automatic publication rules. It does not reverse publication. Recovery is limited to the current queue session.

## Reproduce locally

Use the pinned repository tools and unset `TEST_DATABASE_URL`. Run the browser checks against the built sample Studio with Playwright Core available. The membership fixtures use isolated synthetic orders on both host types.

```sh
REVIEWS_VARIANT_QUESTION_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/variant-questions.test.ts test/api/question-capacity.test.ts test/store/answer-visibility.test.ts
pnpm test --maxWorkers=1 test/service/w0d-bulk-moderation.test.ts
pnpm test:admin --maxWorkers=1 test/w0d-queue-bulk.test.tsx test/custom-questions-panel.test.tsx
pnpm build:admin
node scripts/check-question-targets.mjs
node scripts/check-studio-inbox.mjs
```

## Compare product answer distributions

Use the product's public `attribute-summary` response. Compare the number of responses on each question. The denominator excludes buyers who skipped that question. A multi-select response can contribute to several options, so their percentages may sum to more than 100. A five-point scale is the buyer's answer to that question. It is separate from the review rating.

An answer with card display off still contributes to the aggregate. Changing that setting later does not expose the earlier individual value on the review card. If aggregation itself would reveal sensitive information about a small cohort, avoid collecting that attribute. The synthetic check establishes no minimum group size.

Run `pnpm test --maxWorkers=1 test/api/custom-questions.test.ts` with PostgreSQL 18. Two stores share product and order IDs. A pending review does not enter the public totals. Editing an answer, unpublishing and marking a review erased update the totals. The test simulates completion of the outbox work before finalization removes the erased rows. This leaves real outbox delivery and the installed storefronts unverified.
