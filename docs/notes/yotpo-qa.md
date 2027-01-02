# Stage historical Yotpo questions and answers

Use the [reviews export guide](https://support.yotpo.com/docs/exporting-reviews-from-yotpo) and [question resource](https://develop.yotpo.com/reference/all-questions) to plan separate collections. A review CSV cannot establish the contents or permissions of a Q&A thread. This path takes an operator-prepared batch. It does not fetch vendor pages, discover deleted items or grant permission to publish them.

## Before preview

1. Run the repository migrations through [0052](../../migrations/0052_yotpo_qa.sql) on a disposable PostgreSQL 18 database. Verify the active store, source account, approved export window, product mapping and independent counts. The importer checks the authenticated store and shop key. It cannot confirm catalog mappings with either host.
2. Have a lead reconcile the current record of customer erasures and withdrawals with the source. Resolve consent and ownership outside the importer. Missing email, unidentified authors, non-public material, ambiguous visibility or a larger thread require private review. Send a store reply as `authorKind: "merchant"` and a shopper reply as `authorKind: "community"`. A community reply never shows a verified-buyer badge, because the import cannot prove a purchase. Do not substitute an invented address or cut replies to fit. Retain originals only in the authorized migration environment.
3. Split complete threads by product, up to 50 questions and five replies per question. Check the sum of both counts across batches against a separate inventory. An absent whole thread is not a deletion instruction. Keep the original source IDs as decimal strings and times as UTC with three fractional digits. Keep the same source account and product ID on subsequent uploads.

## Try one synthetic thread

A person with the lead role and Q&A entitlement sends an authenticated POST to `/v1/admin/qa/imports/yotpo/preview`. Replace the sample mapping with the one approved for the store. The host is `shopify` for Shopify Plus or `commerce` for Archway Commerce. Never include export bodies or author identities in a ticket or receipt.

```json
{
  "batch": {
    "host": "commerce",
    "shopKey": "shop.example.org",
    "account": "source-shop",
    "sourceProductId": "sku-14",
    "productId": "case-14",
    "questionCount": 1,
    "answerCount": 1,
    "questions": [
      {
        "id": "9007199254740993",
        "visibility": "public",
        "authorEmail": "asker@example.org",
        "body": "Does this case fit a 14 inch laptop?",
        "createdAt": "2025-04-01T08:11:12.345Z",
        "answers": [
          {
            "id": "901",
            "visibility": "public",
            "authorKind": "merchant",
            "body": "Yes, up to 15 inches.",
            "createdAt": "2025-04-02T08:11:12.345Z"
          }
        ]
      }
    ]
  }
}
```

Questions and answers may include `authorDisplayName`. Reconcile each row number and its source ID, reply count and disposition with the manifest. Stop if totals differ or the preview reports any conflict. With the same operator and unchanged batch, add the returned `planHash` beside `batch` and POST to `/v1/admin/qa/imports/yotpo/apply`. The signed HTTP test covers 50 questions and 250 replies exceeding 1 MiB. Keep the encoded request under 12 MiB.

## Verify and recover

- Compare inserted and unchanged counts with the preview and query the merchant inbox. All new questions must be pending and historical replies hidden. Check that the public product feed remains unchanged. The import does not enqueue publication, notifications or requests. In Studio, a moderator must publish the question and then approve each reply separately. Treat these actions as live changes outside a fixture.
- If the acknowledgement is lost, retry the identical command. A replay keeps any later moderation decision. New text, moved or missing replies, changed mappings and erased rows require reconciliation. A competing writer returns a conflict. Retry with bounded backoff and review the preview again. Do not retry a customer erasure conflict.
- A failed write rolls back the entire product slice. A committed slice has no automatic destructive rollback. Pause further imports and keep staged content offline. Preserve the source evidence and consult the owner before changing already published material. Never treat source disappearance as authority to remove or republish content.
- A standalone Q&A scrub invalidates outstanding previews when the erased count changes. Full customer erasure also blocks reimport under different IDs via the locked suppression for current or retained keys. An unseen ID after a standalone scrub still needs upstream reconciliation. Erasing a question scrubs its historical replies without changing independently authored native replies.

## Local checks

With `TEST_DATABASE_URL` unset and local PostgreSQL 18 available, run the following from the repository root.

```sh
REVIEWS_QA_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/yotpo-qa-import.test.ts
pnpm test --maxWorkers=1 test/api/wave4-integration.test.ts test/runtime/prod-adapters.test.ts
pnpm build:admin
node scripts/check-studio-inbox.mjs
```

The browser script uses the built sample Studio and requires Playwright Core. The database fixture checks constant query counts for clean batches with 1, 10 and 50 threads. It measures preview, apply and replay independently. The clean path uses five, seven and five work statements respectively plus transaction setup and commit. An open matching redaction job requires additional work. No live vendor completeness or installed-host validation follows from these checks.
