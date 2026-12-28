# Find products with few published reviews

In Studio, open Analytics and find **Product review coverage**. Set **Fewer than** to a whole number from 1 to 1,000. Choose **Find products**. The default of five includes counts from zero to four.

The report shows the number of product IDs known to Reviews, how many have no published reviews and how many fall below the threshold. The last count includes zero. The list shows up to 20 matching IDs, fewest published reviews first. Ties use the byte order of the exact IDs. When an imported ID contains control or formatting characters, Studio shows them as Unicode escapes such as `\u{9}` for a tab. Literal backslashes are doubled. This affects display only. Changing the threshold clears the previous results. Submit again to refresh the snapshot.

The counts are current across all dates. Changing the period above the card does not narrow this report. The lookup never schedules a request, publishes a review, changes ranking or contacts a provider.

## Reading the totals

A store can have more products than Reviews knows about. A product name retained from an import can supply a known ID with no rating summary. A summary with no name still counts. If Reviews knows no IDs, Studio says so separately from the case where every known ID meets the threshold. A zero outside this data set cannot be inferred.

Each stored rating key keeps its own published count. For an older Okendo key such as `shopify-123`, Reviews can display the name stored under `123`. The plain name alone supplies no extra product in that case. If both keys have rating summaries, they count separately. Reconcile aliases and the current host catalog before interpreting this as a count of distinct items for sale. Group membership does not pool the counts.

## API and verification

A signed-in person can read `GET /v1/admin/products?below=5&limit=20` in the current tenant. Use canonical positive integers. The limit defaults to 20 and cannot exceed 50. Search and extra query parameters are unavailable in this mode. The existing picker keeps its normal behavior when `below` is absent.

The response contains `items` and `coverage`. The latter carries `below`, `known`, `zero` and `belowThreshold` for the entire known selection before the limit. The server reads both aggregates and examples in one PostgreSQL statement. Studio verifies the requested threshold, totals, ordering, exact row count, unique IDs and placement of zero counts before showing results. An older picker response with only `items` cannot establish coverage. Reverting the UI hides the report without a schema change.

```sh
pnpm test --maxWorkers=1 test/service/product-names.test.ts test/api/r7-admin-client-contract.test.ts
pnpm build:admin
node scripts/check-product-coverage.mjs
```

The local browser check exercises the built Studio against intercepted fixtures for Shopify and Commerce. It tests keyboard input, the strict boundary, a long ID without a name, two empty states and an older API at four widths in two themes. It cannot verify an installed store.
