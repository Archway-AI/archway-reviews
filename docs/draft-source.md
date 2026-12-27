# When Studio can use a generated reply

A human must review and send every reply. Generating a draft never saves or sends one. An operator can start a fresh draft after reloading the current review.

The [service](../src/service/qa-and-ai.ts) checks that the tenant is active and that a decided review is eligible. The provider receives the review ID, revision, rating, and redacted title and body. The moderation decision and reason stay inside Reviews. The provider runs once, outside the database transaction.

If a budget limiter is configured, Reviews checks the source again after admission and before calling the provider. Before returning the draft, Reviews reads the [effective decision](../src/store/qa-and-ai.ts) again under the same tenant. A new revision or a different decision on the same revision invalidates the draft. An erased review, an inactive or reinstalled store, or a personal information restriction also prevents a result. A pending edit does not replace the decided source. A budget reservation still counts if the source changes while admission is pending. No model call runs for a source already erased at the admission recheck.

The final check covers changes visible at the last database read. It cannot cancel information already sent to a provider, prevent subsequent changes, or substantiate a generated refund, replacement or shipment claim. A merchant must check those claims separately.

## Reproduce with PostgreSQL 18

Run the [service tests](../test/service/qa-and-ai.test.ts) with the repository's disposable database harness and a local provider.

```sh
REVIEWS_DRAFT_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/qa-and-ai.test.ts
```

The Shopify and Commerce fixtures change the review or tenant during generation and check that the provider runs once and no reply is stored. Each timing case, with and without local budget admission, warms once, measures 101 sequential calls and reports elapsed samples, process CPU time and peak RSS. Sort the milliseconds and use observations 51, 96 and 100 for nearest-rank p50, p95 and p99. The measurement excludes model inference, external network time and Studio rendering.

## Check a generated reply in Studio

Open **Compare with the review** and check every claim against the buyer's text and the store's records. Confirm the check before sending. Editing or regenerating the reply, restoring text through undo or losing the current review invalidates confirmation. A refresh that is still pending or failed prevents approval. **Discard AI draft** starts an empty manual reply.

This confirmation belongs to the Studio editor. Other API clients must handle their own review and approval. The editor cannot verify a shipment or refund with a provider. A checked reply still requires a separate send action.
