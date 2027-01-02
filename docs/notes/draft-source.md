# When Studio can use a generated reply

A human must review and send every reply. Generating a draft never saves or sends one. An operator can start a fresh draft after reloading the current review.

The [service](../../src/service/qa-and-ai.ts) checks that the tenant is active and that a decided review is eligible. The provider receives the review ID, revision, rating, an optional primary language hint, and redacted title and body. The moderation decision and reason stay inside Reviews. The provider runs once, outside the database transaction.

If a budget limiter is configured, Reviews checks the source again after admission and before calling the provider. Before returning the draft, Reviews reads the [effective decision](../../src/store/qa-and-ai.ts) again under the same tenant. A new revision or a different decision on the same revision invalidates the draft. An erased review, an inactive or reinstalled store, or a personal information restriction also prevents a result. A pending edit does not replace the decided source. A budget reservation still counts if the source changes while admission is pending. No model call runs for a source already erased at the admission recheck.

The final check covers changes visible at the last database read. It cannot cancel information already sent to a provider, prevent subsequent changes, or substantiate a generated refund, replacement or shipment claim. A merchant must check those claims separately.

## Bind the draft to the displayed decision

Studio reads the decided row and passes `expectedSource` to the draft endpoint and the reply endpoint. Its fields are the positive integer `revision` from `revisionN` and the UUID `decisionId` from `decision.id`. A decision can change without a text edit. Send both values from the original row. Never substitute a new decision ID on an old draft.

Generation rejects an already stale decision before reserving model budget. Posting checks the source under the review lock before inserting the reply. A source-bound post also requires a command UUID. Reuse that UUID on an uncertain retry and check delivery history before sending anything else. A stale decision returns HTTP 409 with `stale_revision`. Reload the review, discard the stale response or regenerate it and check the new draft. An erasure, a privacy restriction or an inactive installation can instead make the source unavailable.

For email and site together, the sender operates outside the transaction. A message already accepted by the provider cannot be recalled. Reviews checks again before automatic site display. When that check fails, the notice tells the operator to inspect the latest review and the sent reply. Never resend the email to repair site visibility. A later explicit action to show a reply is a separate manual decision.

Studio clears approval and hides the comparison when generation or posting reports a changed decision, a missing review, a personal information restriction or an inactive store. A refusal on a retry cannot rule out delivery of the original request. If a send response is lost, Studio refreshes the current page of saved replies. Use **Refresh history** again after reconnecting. Newest replies appear last. A saved row can precede provider acceptance. Check email delivery separately before clearing the editor. The command ID lives in the open editor. Closing or reloading it loses that retry context.

Existing clients that omit the source still use the legacy manual contract. For generation, send an empty request body, an empty JSON object or an object containing only `expectedSource`. Malformed JSON and unrelated fields are rejected. The two fields establish which decision the operator saw. They do not certify a model's claims or prove that an operator inspected a fulfillment record. Upgrade the server before enabling Studio clients that rely on these checks.

## Reply language and review checks

The configured adapters ask for the language of the review text. When the text is ambiguous, they use the stored language hint and fall back to English if the hint is absent. For example, a shopper who submitted `es-MX` supplies the hint `es`. A translation can correct a stored language without changing the review revision. If that happens during admission or generation, reload and request another draft. Check language and tone before sending. Simulated adapter tests verify the request and response handling. They cannot establish model quality.

Studio can select the first matching term for each of three topics in an English or Spanish draft. Use **Find refund**, **Find replacement** or **Find delivery** to inspect that part of the reply. Each button appears only when its vocabulary matches. The buttons cannot determine whether an action happened. Check the rest of the draft as well, including dates and amounts.

The shared reply checks also flag some Spanish threats, accusations and offers tied to changing a review. They use the same approval rules as English checks. For a new CSV row, a flagged reply can reject the **whole row** as `invalid_content`. Preserve the source and investigate these rows before cutover. Reconcile ratings and source references even if the importer reports successful repeats. Two distinct source IDs may point at one review when the author, day, product and body coincide.

## Repair saved templates after an upgrade

A moderator can still insert templates that pass the current checks. A lead can see previously saved templates flagged by newer wording checks and revise them together. Check the private or public destination before saving. Refreshing discards unsaved corrections. If someone else updates the library, reload the current version before trying again. A corrected entry becomes usable after the server accepts the whole set. Repairing a template never sends it.

## Reproduce with PostgreSQL 18

Run the [service tests](../../test/service/qa-and-ai.test.ts) with the repository's disposable database harness and a local provider.

```sh
REVIEWS_DRAFT_BENCH=1 REVIEWS_REPLY_BENCH=1 pnpm test --maxWorkers=1 --silent=false \
  test/service/qa-and-ai.test.ts test/service/token-custody-and-ai-providers.test.ts \
  test/service/reply-lint-es.test.ts test/domain/reply-lint-es.test.ts \
  test/service/reconcile-review-ledger.test.ts
```

The Shopify and Commerce fixtures change the review or tenant during generation and check that the provider runs once and no reply is stored. Each draft timing case, including the Spanish prompt with local admission on both hosts, warms once, measures 101 sequential calls and reports elapsed samples, process CPU time and peak RSS. Sort the milliseconds and use observations 51, 96 and 100 for nearest-rank p50, p95 and p99. The measurement excludes model inference, external network time and Studio rendering.

## Check a generated reply in Studio

Open **Compare with the review** and check every claim against the buyer's text and the store's records. Confirm the check before sending. Editing or regenerating the reply, restoring text through undo or losing the current review invalidates confirmation. A refresh that is still pending or failed prevents approval. **Discard AI draft** starts an empty manual reply.

This confirmation belongs to the Studio editor. Other API clients must handle their own review and approval. The editor cannot verify a shipment or refund with a provider. A checked reply still requires a separate send action.
