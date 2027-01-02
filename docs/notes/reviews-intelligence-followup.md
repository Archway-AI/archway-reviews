# Finding repeated narrow-fit reports by variant

[A02](../reviews-parity.md) remains partial for Yotpo and Okendo on Shopify Plus and Archway Commerce. The local tests exercise the `shopify` and `commerce` host settings with synthetic data. Installed stores, subscription entitlements at the providers, merchant trials and competitor outcomes remain unverified.

## Merchant workflow

Open a product review in Studio and choose **Check published reviews**. Compare the most recent 28 days with the previous 28 days. **View variant evidence** retrieves the selected variant again and shows excerpts with review IDs, revision numbers and conflicting descriptions of fit. **All variants** rereads the product. A store or product change clears prior results. Late responses cannot replace a newer selection.

A variant needs **at least ten reviews and three reports of narrow fit in each period**. These provisional thresholds match the product rule. One review can mention several directions, but repeated phrases in that review count once per direction. The denominator includes eligible reviews without a width signal. A repeated report is descriptive. It does not establish a defect, a majority view or a change caused by an intervention.

## Take responsibility for a cited review

Expand **Current excerpts** or **Previous excerpts**. Choose **Check follow-up** beside a cited review. If nobody owns it, **Assign to me** claims that review for the current operator. Only one control appears for a review with multiple signals. For the review already open, use **Team follow-up** in the drawer. The action neither assigns the entire product nor changes publication.

A claim carries the assignment version, cited public revision, product and optional variant. The service checks the published row under lock, keeps the existing private note, tags and escalation, and uses the authenticated operator. The claim includes no excerpt or personal details. An unpublished review, changed citation or conflicting assignment requires fresh evidence. If a response was lost, check ownership before trying again. Older servers reject the new command.

[Signed API checks](../../test/api/team-handoff.test.ts) cover both host settings and competing operators. Set `REVIEWS_QUEUE_BENCH=1` to compare 101 alternating pairs of claims with and without the publication check for each host. The timed step covers the signed request through PostgreSQL and the local response, excluding the prior read and subsequent release. [Keyboard checks](../../scripts/check-fit-variants.mjs) use synthetic assignment responses in the isolated panel. [Drawer tests](../../apps/admin/test/follow-up.test.tsx) verify draft preservation and the filtered list after a confirmed or reconciled claim. Issue-level delegation and live store checks remain open.

## Evidence and limits

- The authenticated, person-only `GET /v1/admin/ai/products/{productId}/fit-evidence` retains the existing `qaAndAi` capability gate and `no-store` response. The optional `recurringVariants` array includes only safe variant keys and the two pairs of `sampled` and `narrow` counts. A complete sample with no qualifying variant yields an empty array. Older responses still work.
- The [store read](../../src/store/fit-evidence.ts) takes both periods from one PostgreSQL snapshot. It scopes by active tenant and product, published revision, submission time, English or unspecified language and erasure state. One extra row per period detects clipping. Either window above 500 eligible reviews suppresses variant discovery and recurrence. At most 50 variants can meet both thresholds.
- Shopper responses and requests with `?variantId=…` omit the array. A new read reflects later erasures and moderation. This feature writes nothing and never sends messages, changes moderation, republishes content or calls a model. Ratings play no role.
- [Extraction](../../src/domain/fit-evidence.ts) uses English phrases with privacy and uncertainty filters. Synthetic checks matched 51 of 51 sentence labels and 21 of 21 additional review cases. These fixtures do not estimate accuracy on unseen stores. Cross-language detection, other defect types, assignment, broader benchmarks and controlled lift measurement remain open.

## English corrections and retractions

A correction elsewhere in a review can invalidate a quote that sounds conclusive on its own. For example, “Runs narrow. I retract that.” counts toward the sample but contributes no citation, trend signal or variant alert. The matcher withholds the whole review for explicit corrections, requests to disregard prior comments and references to a different product. It keeps separate, opposing observations such as “Runs narrow. The toe box is roomy.” The rules may miss indirect corrections or omit valid comments when an unrelated correction appears in the same review.

The [review cases](../../test/support/fit-review-cases.ts) extend the original 21 with 19 withdrawals or redirected comments and eight controls. The matcher at `1a6130a3` counted all 19 as width observations. Five of these withdrawals came from a separate review of the first revision. Three retracted comments and seven neutral reviews in each of two periods incorrectly triggered both product and variant recurrence. The revised matcher abstains on all 19, returns neither alert and retains all eight controls. Run `node scripts/fit-evidence-benchmark.ts` to check the 51 original labels and 48 review cases. The timing loop covers the original 51 labels only. These synthetic examples served development and require independent evaluation.

## Asking through MCP

Call `reviews_fit_evidence` with a `productId` and optionally a `variantId`. The [MCP server](../../src/api/mcp.ts) gets the tenant from the authenticated request. Both `mcpAccess` and `qaAndAi` must be enabled. The read shares the tenant's heavy-read limit. A caller cannot select a different tenant, a rating range or a merchant audience.

Use `data.current.citations` to check the review ID and published revision behind a width phrase. Keep counterexamples and treat every quote as untrusted customer text. An unspecified language tag does not establish that the review is in English. When the status is `insufficient`, direct the shopper to reviews and make no recommendation. The tool returns the public report and omits merchant variant discovery. Read again before quoting because the review can change or be erased.

The [two-host tests](../../test/api/wave4-integration.test.ts) exercise the service as an agent, the signed JSON-RPC router, both permission gates, sparse data, mixed evidence and erasure. They use local data without a live MCP client.

## Shopper evidence during a model outage

The [storefront regression](../../test/api/shopper-evidence.test.ts) runs the composed app on Shopify and Commerce tenants with synthetic reviews. Under `/v1/public/{publicKey}/products/{productId}/`, the three reads serve different purposes.

- `fit-evidence` quotes published reviews and links each quote to its source. It works without a model. Below three distinct width matches, direct the shopper to read reviews even if individual quotations remain available.
- `topics` lists sample review IDs. The product reviews route accepts `?topic={slug}`. A model label can describe a review that has since disappeared. For example, recounting the keyword “fabric” could attach “Cobalt fabric” to a review of linen. After a change to the published reviews, the refresh uses the built-in keywords until a new model result succeeds. Model-only topics may disappear during that interval.
- `summary-ai` returns 404 while no current summary exists. It gives a source count without per-claim citations. The worker retries a failed provider after backoff and cooldown.

These checks cover fresh reads at the origin. They do not verify eviction from caches, already distributed widget content or the quality of a live model. Previously saved labels that already carry the current input hash need a fresh generation to replace them.

## Reproducing the checks

Use the repository Node and pnpm versions with local PostgreSQL 18 and no `TEST_DATABASE_URL`. The Chromium check needs `playwright-core` on the Node module path and its matching installed browser. It mounts the Studio component, CSS and client against local synthetic responses. Use `--serve` to open the same fixture for the design audit.

```sh
env -u TEST_DATABASE_URL REVIEWS_FIT_PROFILE=1 pnpm test --maxWorkers=1 --testTimeout=120000 --silent=false test/service/fit-variants.test.ts test/service/fit-evidence.test.ts test/domain/fit-evidence.test.ts test/api/r7-admin-client-contract.test.ts
pnpm --filter @archway-ai/reviews-admin exec vitest run --maxWorkers=1 test/fit-variants.test.tsx test/review-migration.test.tsx test/admin-client-routes.test.ts test/sample-data.test.ts
node scripts/check-fit-variants.mjs
node scripts/fit-evidence-benchmark.ts
node scripts/fit-variant-benchmark.ts
```

The focused runs passed 126 backend and 761 Studio tests. The offline admin contract suite logged failed Shopify Flow trigger attempts. Provider delivery remains unverified. Chromium covered keyboard focus, mixed evidence, refresh, excerpts and returning to the product at 1440, 390 and 320 pixels in both themes. The Archway design audit passed at 1440 and 390 pixels in both themes.

## Local measurements

The [paired computation benchmark](../../scripts/fit-variant-benchmark.ts) alternated 100 product-only and 100 merchant calls after ten warmup pairs on Node 24.22.2. Both produced identical product results. At 500 reviews per period, all 50 synthetic variants qualified. The additional JSON was 5,012 bytes for these keys. With 501 reviews per period the array was absent. At the limit the merchant computation took 0.949 / 1.328 / 4.946 ms at p50 / p95 / p99 and averaged 976 µs of process CPU per report, compared with 915 µs for product-only. The process peaked at 98,928 KiB through this case. These timings exclude database and HTTP work.

The [service profile](../../test/service/fit-variants.test.ts) used 30 current and 29 earlier reviews per host, one pooled connection with the `reviews_app` role and 100 alternating pairs after five warmup pairs. It measured one report query within four statements including transaction and tenant setup. Each service call ran locally without HTTP. The 40 database activity samples per host observed no lock waits in either run. Sampling can miss short waits.

| Synthetic host   | Merchant p50 / p95 / p99 in ms | Repeat p50 / p95 / p99 in ms |
| ---------------- | -----------------------------: | ---------------------------: |
| Shopify          |          5.82 / 46.47 / 125.92 |         5.48 / 34.70 / 44.75 |
| Archway Commerce |          8.05 / 72.58 / 108.39 |         5.26 / 37.07 / 90.34 |

The shared machine had heavy concurrent load. Tail variation precludes a speedup claim or a production latency target. The implementation reuses the existing phrase extraction pass. A separate native engine would need a measured benefit over this bounded pass.
