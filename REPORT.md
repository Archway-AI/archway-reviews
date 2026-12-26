# Release candidate report: `parity/release-rc`

> **Migration renumbering note (reconciliation onto `origin/main` `738cdf9`):** The historical sections below were written before `migrations/0034_product_names.sql` (PR `#88`) and `migrations/0035_held_back_reviews.sql` (PR `#91`) landed on `main`. In the final release candidate, those two shipped migrations remain untouched at `0034` and `0035`, the nine parity migrations shifted by `+2` from `0034..0042` to `0036..0044`, and `0045_redaction_and_media_upload_fencing.sql` was added for durable customer-redaction recovery and pre-upload media fencing:
>
> - `0034_product_names.sql` (shipped on `main`, PR `#88`)
> - `0035_held_back_reviews.sql` (shipped on `main`, PR `#91`)
> - `0036_w0a_reminder_and_coupon_automation.sql` (historically `0034`)
> - `0037_decided_reviews_filtered_indexes.sql` (historically `0035`)
> - `0038_w1b_public_filters_helpfulness_abuse.sql` (historically `0036`)
> - `0039_w1c_custom_question_definitions.sql` (historically `0037`)
> - `0040_w1d_sms_collection_and_suppression.sql` (historically `0038`)
> - `0041_w2a_review_translations.sql` (historically `0039`)
> - `0042_w2b_ai_topics_and_attribution.sql` (historically `0040`)
> - `0043_w2c_ecosystem_integrations.sql` (historically `0041`)
> - `0044_w2d_sampling_and_syndication_sftp.sql` (historically `0042`)
> - `0045_redaction_and_media_upload_fencing.sql` (durable `customer_redaction_job` & `media_upload_intent`)
> - `0046_cross_key_erasure_hmacs.sql` (non-PII `retained_email_hmacs` cross-key erasure linkage across 90-day contact ciphertext retention)
>
> The historical entries below are preserved verbatim for audit traceability.

## R6 patch (`e1cd7ee` merge, `c91386d` tests, `38de00c` fixes, `4040c6d` stress tests)

### Result

- **Done:** the PR #85 merge, the Studio CSP blocker, the advisories and the stress tests are all committed.
- **Checked:** all 7 checks pass on `4040c6d`. I ran them one at a time, with no pipe. There are 0 test failures: 289 files and 5,424 tests in the main suite, and 64 files and 1,546 tests in the admin suite. See `RECEIPT.md`.
- **Tests first:** `c91386d` holds the regression tests alone. On the `e1cd7ee` code, 16 checks failed: 13 root and 3 admin. All of them pass on `38de00c`.
- **Review:** an independent reviewer read the fix commit. It found no blocker and nothing that must be fixed. Its notes are under "Review notes".
- **Skipped on purpose:** the RTL logical CSS swap. It broke the size gate. See "Widgets".
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched. No migration changed.

### §0 Merge (`e1cd7ee`)

- `origin/main` `1a62469` (PR #85, Okendo plain Shopify product IDs) merged with 0 conflicts. It changes 7 files and adds no migration.
- `git diff origin-main-1a62469 -- migrations/0032_* migrations/0033_*` is empty.

### §1 Blocker: Studio CSP and the email preview

- **The gap:** the email preview is `<iframe sandbox="" srcDoc=…>`. A `srcdoc` frame inherits Studio's CSP. Studio sent `style-src 'self'` and `img-src 'self' data: blob:`. So the preview lost every inline `style` attribute, showed the hidden preheader, and blocked the merchant's https logo and product photos.
- **The fix:** Studio now sends `style-src 'self'`, `style-src-elem 'self'`, `style-src-attr 'unsafe-inline'` and `img-src 'self' https: data: blob:`.
- **What stays strict:** `<style>` and `<link>` elements are still limited to `'self'`. `script-src` is still hash-only.
- **Checked first:** the email HTML from `src/domain/email-template.ts` has no `<style>` block. It uses only `style` attributes and https images. So `style-src-elem 'self'` removes nothing the preview needs.
- **Test:** `studio-server.test.ts` checks all four directives on a standalone page and on a Shopify page. It also checks that `script-src` has no `unsafe-inline` and that `default-src` is `'none'`.

### §2 Advisories

1. **JSON-LD disclosure:** the snippet now prints `rev.incentiveDisclosure` when it is set. It falls back to "Incentivized review" when only the flag is set.
   - A free-product review now says "[Received free product in exchange for an honest review]", as the widget package and `rich-snippets.ts` do.
   - **Test:** no Liquid engine is installed here. So `r6-theme-liquid.test.ts` reads the snippet's own `if` chain and evaluates it with a small interpreter. It then compares the result with both TypeScript builders for 6 cases. The interpreter handles only `if`, `elsif`, `else`, `endif` and `{{ rev.x }}`, and throws on anything else.
2. **Photo alt text:** the photo strip now uses `{{ 'reviews.photo_alt' | t | escape }}`. I added `| escape` to `archway-review-media.liquid` too, so both use the same form. No locale's `photo_alt` contains `&`, `'`, `"`, `<` or `>`, so the output text is unchanged.
3. **Q&A verified badge:** the SSR answer badge now needs `show_verified`, like `elements/qa.ts`.
4. **`window.ArchwayReviews`:** the loader now sets the API unless the value already there has a `configure` function.
   - A `<div id="ArchwayReviews">`, two such elements (a collection) and a form with a `configure` field are all replaced.
   - A second copy of the script keeps the first copy's object.
   - I dropped the brief's extra `instanceof Element` check. An element never has a `configure` function, so the check added 16 gzip bytes and changed nothing.
5. **`safeMediaUrl` in the SSR renderer:** it uses `new URL()` in a `try`, as `dom.ts` does. `URL.canParse` is gone. Safari 15.4 lacks it.
6. **Sampling metrics:** the `<dd>` figures have `tabular-nums`.
7. **Hosted form ids:** `renderQuestion` escapes the question id in every `id` and in `aria-describedby`. `questionInputs` still gets the raw id and escapes it itself, so nothing is escaped twice. `pickRating` is unchanged.
8. **Test send race:** say shop/redact starts after the handler's active check. The send store then refuses the dispatch with `tenant_inactive`. That error now goes to `reviewErrorResponse` and becomes 409 `illegal_transition`. Before, it was 502 `mail_delivery_failed`. Any other provider error is still 502.
9. **Profile apply:** `admin-profile.ts` maps `illegal_transition` to 409, like `admin-moderation.ts`. I searched the tests first. No test expects 400 for this handler and this code. The only 400 on `illegal_transition` is in `r4-f-store-reviews.test.ts`, for the store-reviews handler, which I did not change.

### Widgets

- `archway-reviews.js` is 24,716 gzip bytes (was 24,705). `archway-reviews-forms.js` is unchanged at 5,843.
- **RTL not done:** the brief allowed the logical-property swap only if the file stayed at or under 24,720 B.
  - I swapped three properties: `margin-left` in `card.ts`, `border-left` in `qa.ts` and `text-align:left` in `reviews.ts`. The file went to 24,731 B.
  - That is over the gate before the fourth swap. The fourth, `.ar-reply`, also needs its physical `border-radius` rewritten.
  - I reverted all three. No element CSS changed in R6.

### §3 Stress and runtime proofs (`4040c6d`)

A helper agent wrote these two files. I read both before the commit. They pass on the current tree, and each ran 3 times with no flaky result.

`test/service/r6-load-and-concurrency.test.ts`, on real PG18:

1. **20 concurrent workers:** each one runs the send store (`markDispatchStarted` and `recordResult`) and the feedback store (claim and `recordResult`) for the same shop, on its own key.
   - The pool uses `lock_timeout: 3000`, as production does.
   - All 40 runs succeed. Each key has one `completed` row. A watcher on the pool saw no failed statement at all.
   - Wall clock: 98 to 117 ms over four runs. The test bound is 10 s.
2. **`FOR SHARE` does not serialize writers:** a store write is held mid-transaction while it holds the tenant row `FOR SHARE`. During the hold:
   - the uninstall's row lock (`for no key update nowait`) fails with 55P03;
   - a second send-store write and a feedback-store write on the same shop both finish.
3. **shop/redact under load, 3 rounds:** each round uses a fresh shop with rows in all 8 tables.
   - The host's real uninstall and redaction request start at the moment the email request reads the buyer's address.
   - `processTenantRedaction` then runs at the same time as:
     - the request worker (`evaluate_eligibility`, `dispatch_mail`);
     - the SMS step that runs `assess`;
     - both sender stores;
     - `sampling.dispatchDueInvites`;
     - the coupon workflow's `issue` and `email` steps, which run `incentives.deliver`;
     - `collection.submitByToken`;
     - `billing.createSubscriptionCheckout`.
   - Each round checks:
     - no 40P01 and no 55P03 anywhere;
     - the redaction returns `completed: true`;
     - `redacted_at` is set;
     - all 8 tables have 0 rows for the shop.
   - **PII:** the PII key count is the same when the redaction resolves, when the race ends, and after each path runs once more.
4. **Uninstall, then reinstall:** a bounce and a complaint are recorded while the shop is uninstalled. After the real reinstall (`ensureManagedShopifyTenant`), both addresses are still suppressed. A fresh address is sent. Its `mail_send_idempotency` row is `completed` with `ok: true`.

`test/runtime/r6-klaviyo-env.test.ts`:

- `parseRuntimeConfig` reads `MAIL_PROVIDER=klaviyo_event` and a fake key. `composeReviewsApp` builds the Klaviyo provider from that config.
- A sampling invite goes out as "Archway Review Sampling Invited". No "Message has no Klaviyo event" error was thrown, and the roster row ends `invited`.
- Only DNS and the `node:https` socket are replaced. All of our own code runs, including the pinned transport. No real Klaviyo call is made.

### Tests

| File                                         | Tests | Red on `e1cd7ee` | What it proves                                                                       |
| -------------------------------------------- | ----- | ---------------- | ------------------------------------------------------------------------------------ |
| `apps/admin` `studio-server` (2 new)         | 2     | 2                | The email preview CSP directives, on standalone and Shopify pages                    |
| `apps/admin` `w2d-sampling-tab` (1 extended) | 1     | 1                | The metric figures use `tabular-nums`                                                |
| `domain/r6-theme-liquid`                     | 9     | 5                | JSON-LD disclosure parity (6 cases), photo alt text, Q&A badge guard                 |
| `reviews-widgets/r6-browser-hardening`       | 5     | 4                | Clobbering by an element, a collection or a form; double load; no `URL.canParse`     |
| `api/r6-advisories`                          | 5     | 4                | Test-send race is 409, other errors are still 502, profile apply is 409, ids escaped |
| `service/r6-load-and-concurrency`            | 6     | proof            | Load, `FOR SHARE`, shop/redact stress, reinstall                                     |
| `runtime/r6-klaviyo-env`                     | 3     | proof            | The Klaviyo config path, end to end                                                  |

- **Controls:** 6 root cases pass on both trees by design. Four are JSON-LD cases whose output did not change. One is the 502 path. One is the double load.
- **Two test edits after the red commit:**
  - The question-id test first checked the whole `<p …>` tag for `<`, and every tag starts with `<`. It now checks only the id value. On `e1cd7ee` it still fails, at the earlier `<img src=x` check.
  - The reviewer noted that the Q&A badge test would also pass with `or show_verified`. It now requires the guard to end in `and show_verified` and to contain no `or`.

### Review notes (not fixed)

- **Cross-origin frame:** say a page has a cross-origin `<iframe name="ArchwayReviews">`. Reading `.configure` on that window throws a SecurityError at the end of the loader. The elements are already registered by then, so the widgets still work. The old code kept the frame, so the API was missing there too. A `try` would close this, at a few bytes. I left it.
- **Studio message:** a 409 `tenant_inactive` from profile apply or test send now shows Studio's "this changed, refresh" conflict message. Refreshing cannot help an ended shop. Before, profile apply showed a bare 400. `admin-moderation` already behaves this way.
- **Older browsers:** Firefox before 108 and Safari before 15.4 ignore `style-src-attr`. They fall back to `style-src 'self'`, so the preview stays unstyled there. That is what happened before.
- **Weak tests:** the alt-text and tabular-nums checks read the source text, and the JSON-LD check uses a small interpreter, not Shopify's Liquid.
- **Helper's note:** `createIncentiveAutomation().enqueue` (`src/service/incentives.ts:946`) has no tenant check. Its only callers are review events, and those already refuse ended shops. I did not change it.

### Not checked in R6

- No browser: I did not open Studio's email preview or a storefront page. The CSP inheritance and the `window` clobbering rest on the specs and happy-dom.
- No Shopify CLI, so no Theme Check run and no real Liquid render.
- No live Klaviyo, Resend, SES or Twilio traffic.
- In the shop/redact stress test, the request worker, SMS and coupon runs have nothing to do on the pass after redaction, because redaction deletes their workflow runs. For those paths, the "no PII after redaction" check covers only the race itself.
- The redaction in the stress test runs without the host's grant, video and syndication hooks. This harness has no adapters for them.
- The load test timings were measured on this droplet only.

## Upstream sync: `origin/main` `a287857` (PR #84, PR #90)

### Result

- **Done:** `origin/main` `a287857` is merged into `parity/release-rc` as `9614ad8`. It adds PR #84 (buyers choose their own star rating) and PR #90 (`@archwayai/ui` `^0.14.0`).
- **Checked:** all 7 checks pass on `9614ad8`, run one at a time with no pipe. There are 0 test failures: 282 files and 5,375 tests in the main suite, and 64 files and 1,544 tests in the admin suite. See `RECEIPT.md`.
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched. No migration, extension or widget file changed.

### Conflicts

- **`src/api/collection.ts`: our side kept.** PR #84 added a `Choose a rating` placeholder to the `<select id="rating">` in `renderCollectionHtmlForm`. This branch had already replaced that form with the star radio picker in `renderHostedForm`, and the old function no longer exists. PR #84 changed nothing else in the file. So the merged file equals `ca9a0ee`'s.
- **The picker already does what PR #84 asks.** A star is checked only when `n === rating`. `pickRating(null)` parses `""` and returns `null`. So with no `?rating=`, all 5 `name="rating"` radios are unchecked.
- **`test/api/wave5-integration.test.ts`: both sides kept.** Our `productId` radio assertion stays. PR #84's check is ported to the picker. With no `?rating=` in the URL, the `<fieldset class="stars"` must hold exactly 5 `name="rating"` inputs, and none may be `checked`. The count of 5 stops the check from passing on an empty match.
- **The ported check fails when it should.** With a temporary `?? 5` default in `renderHostedForm`, the test failed and named the checked `rating-5` radio. I then restored the file.

### PR #90

- `apps/admin/package.json` and `pnpm-lock.yaml` merged with no conflict. Both match `a287857`, except for this branch's existing `packages/reviews-widgets` dev dependencies in the lockfile.
- `pnpm install --frozen-lockfile --ignore-scripts` installed `@archwayai/ui@0.14.0`. It changed no tracked file.
- The admin build and all 64 admin test files pass against `0.14.0`. I did not open Studio in a browser, because no browser is installed on this workbench.

### Note (not changed)

- `pickRating` clamps out-of-range values. `?rating=9` checks 5 stars, and `?rating=0` checks 1 star. A value is checked only when the URL passes one, so this is not a default. It is older than this merge, and I left it alone.

## R5 patch (`b1172aa` tests, `92a78ab` fixes)

### Result

- **Done:** the three mail and SMS sender blockers and the four advisories are fixed and committed.
- **Checked:** all 7 checks pass on `92a78ab`, run one at a time with no pipe. There are 0 test failures. See `RECEIPT.md`.
- **Tests first:** `b1172aa` holds the tests alone. On the `1740272` code, 40 of the 57 new tests fail. All 57 pass on `92a78ab`.
- **Review:** an independent reviewer read the fix commit. It found no deadlock and no change for active shops. It raised four low-severity notes. They are listed under "Review notes".
- **Deviations:** three places differ from the brief's wording. They are listed under "Deviations from the brief".
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched. No migration, widget, Liquid or Studio file changed.

### Blocker 1: sender stores and mail feedback

- **Lock order:** every write transaction in `createPgSendIdempotencyStore` and `createPgFeedbackDedupeStore` calls `lockTenantState` first. This covers `markDispatchStarted`, `markDispatchUnknown`, `recordResult`, `markSentRecorded`, `markEventPublished`, the feedback claim, the feedback `recordResult` and `markEventPublished`, and the cleanup after a failed callback.
- **Redacting or redacted shop:** no store writes a row.
  - `markDispatchStarted` and the feedback claim throw `illegal_transition` / `tenant_inactive`.
  - The other writes return without writing.
  - shop/redact deletes these rows, so nothing can bring one back.
- **Uninstalled shop that is not redacting:** nothing changes. Bounce and complaint suppressions are still recorded.
- **Feedback claim:** the claim runs before the sender-port callback. So a refused claim also means no suppression write, no in-memory deliverability change and no event.
- **Webhooks:** Resend and SES feedback that the store refuses gets `200 { ok: true, skipped: "redacted" }`.
- **Engagement:** `recordEngagementByMessageId` locks the tenant row first and returns `false` for a redacting shop.
- **Review requests:** `invitationDispatch` turns a refused dispatch claim into `paused_deliverability`. The request then exits `paused`. Nothing is sent and nothing is recorded.
- **Other `sender.send` callers:** replies, incentives, sampling and the test send already catch a thrown error. Each one fails closed and sends nothing.
- **Shared helper:** `tenantInactiveError()` and `isTenantInactiveError()` are new in `domain/errors.ts`. Only the new code uses them. I did not migrate the four older local copies.

### Blocker 2: SMS

- `assess` returns `{ action: "exit", reason: "uninstalled" }` right after the order read. This happens before `decryptPhone` and `lockSmsPhone`.
- The exit reason is the same as before. `uninstalled` was already the first SMS check.

### Blocker 3: email request worker

- **`evaluate_eligibility`:**
  - `getEntitlements` runs before the transaction.
  - `lockTenantLifecycle` is the first statement in the transaction.
  - An ended shop gets `failWith("paused")` before any decrypt or claim.
  - A missing or already-exited request still gets `skip`, as before.
- **`dispatch_mail`:**
  - `lockTenantLifecycle` replaces `isTenantUninstalled`.
  - The address is decrypted inside that transaction, after the active check and the revoked, missing-address and suppression checks.
- **Shop asked to redact before uninstall:** before this patch, `dispatch_mail` read only `uninstalled_at`. So it decrypted the address of a shop that was asked to redact but not uninstalled. It now pauses that shop.
- **`claimRequestSend`:** the update requires `state in ('scheduled', 'waiting_for_trigger')`. Its one caller has already checked that state.
- **Removed:** `isTenantUninstalled` had no callers left.

### Advisories

1. The rating-sync fan-out transaction locks the tenant and returns 0 for an ended shop.
2. `refreshStoreSummary` locks the tenant and writes nothing for an ended shop.
3. The Customer Accounts tenant check also requires `redact_requested_at is null and redacted_at is null`. A redacting shop now gets 401, like an uninstalled one.
4. `PayloadTooLargeError` is rethrown in `reviewErrorResponse`, admin-profile `mapError`, collection `readJson` and `mapError`, and config-v1 `readJsonObject` and its outer `catch`. The Node server then answers 413. Malformed JSON keeps its old 400.

### Tests

| File                                  | Tests | Red on `1740272` | What it proves                                                                             |
| ------------------------------------- | ----- | ---------------- | ------------------------------------------------------------------------------------------ |
| `service/r5-a-mail-sender-fencing`    | 28    | 23               | Webhooks skip redacting shops; each store write waits on the tenant row; no row comes back |
| `service/r5-b-request-worker-fencing` | 12    | 8                | 0 phone or address decrypts for ended shops; the tenant row comes first; claim guard       |
| `service/r5-d-advisories`             | 9     | 5                | No fan-out row, no summary row, 401 for redacting shops                                    |
| `api/r5-d-payload-too-large`          | 8     | 4                | The handler rejects with `PayloadTooLargeError`; malformed JSON still gets 400             |

- **Lock-order tests:** another connection holds the tenant row and waits until the code under test queues on it. It then takes the child rows with `nowait`, deletes them as shop/redact does, and commits. On the old code, either `nowait` fails or nothing ever waits on the tenant row.
- **Decrypt counts:** a keyring spy counts `order_pii` key use, like the R4 sampling and integration-delivery tests.
- **`dispatch_mail` race:** the spy starts shop/redact at the moment `evaluate_eligibility` decrypts. The test then checks that `dispatch_mail` decrypts nothing.
- **Controls:** 17 tests pass on both trees by design. They check the active path, and that an uninstalled shop still records suppressions and claims dispatches.
- **Written by a helper:** a helper agent wrote the two advisory test files. I reviewed both before the test commit.

### Deviations from the brief

- **`server.ts` is unchanged.** The brief asked for a tenant check in `mailFeedbackWebhooks` before `handleFeedback`. A read there takes no lock, so shop/redact could still start right after it. Instead the feedback store checks under the tenant lock, before any write or callback, and the webhook maps its refusal to 200. This covers every caller of the store, including test setups that inject their own `resolveMailWorkspaceId`.
- **`collection.ts` `mapError` and the config-v1 outer `catch` also rethrow.** Without these, the `readJson` and `readJsonObject` rethrows still ended as 500.
- **`recordEngagementByMessageId` got a tenant lock.** The brief listed it as something to check before. Locking it in the service keeps the tenant-row-first order, the same as the stores.

### Review notes (not fixed)

- `getEntitlements` now runs on every `first` step before the request check. If the billing read fails, the step retries where it used to `skip`. The brief asked for this move.
- The rating fan-out skips a shop that uninstalls between the product sync and the fan-out. The group's jobs are still marked done. After a reinstall, those siblings are not re-synced from that review. I did not check whether a reinstall re-syncs all ratings.
- Say shop/redact starts between the sampling gate and `markDispatchStarted`. The invite is then logged as `send_error`, not `tenant_inactive`. It writes nothing that survives shop/redact.
- Say sender-port replays a completed send with `sentRecorded` false on a redacting shop. It calls its in-memory `deliverability.recordSent` again on each retry. That code is in the library, not in this repo.

### Not checked in R5

- No live Resend, SES or Twilio traffic. The webhooks were tested with signed requests in process.
- No load test for the extra `FOR SHARE` on the tenant row in the sender stores.
- No reinstall-after-redaction flow for the mail stores.

## R4 patch (`6cf7560` merge, `b6156c0` tests, `5b349bb` fixes)

### Result

- **Done:** the `d1391db` merge, all five blockers, the eight inherited items and the eight clean-sweep items are committed.
- **Checked:** all 8 checks pass on `5b349bb`, with 0 test failures. Exit codes are the commands' own, with no pipe. See `RECEIPT.md`.
- **Tests first:** `b6156c0` holds the tests alone. On the unfixed code, 106 of 233 root tests and 1 of 31 Studio tests failed. All pass on `5b349bb`.
- **Review:** an independent reviewer read the full diff before I committed it. It found a deadlock that the §6.7 lease delete had added. I fixed it, with its own red test. Details are below.
- **Deviations:** four places differ from the brief's wording. Each one is listed under "Deviations from the brief".
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched.

### §0 Merge

- `d1391db` (PR #87) adds `.github/workflows/release-images.yml`, `apps/admin/Dockerfile` and `apps/admin/Dockerfile.dockerignore`. The merge had 0 conflicts.
- `git diff origin-main-d1391db -- migrations/0032_* migrations/0033_*` is empty.

### What "ended shop" means here

- shop/redact never deletes the tenant row. It sets `redacted_at`.
- `lockTenantState` returns `redacting` when `redact_requested_at` or `redacted_at` is set. It returns `undefined` only for a missing row.
- So the check `!state || state === "redacting"` refuses redacting, redacted and missing shops, and still lets an uninstalled shop through. The brief uses it where an uninstalled shop must keep working.

### Blocker 1: sampling

- **Sender gate:** sampling invites now go through `guardedReplySender`. A tenant with `senderAdapter: "capture"` on a Resend, SES or Campaigns deployment sends no live invite.
- **No early decrypt:** `sendInvite` locks the tenant first. An ended shop gets `tenant_inactive`. Its address is not decrypted and its recipient row is not changed.
- **`capture_blocked`:** the invite is `deferred`. No attempt is spent and the recipient is not failed. The batch stops.
- **Klaviyo:** `sampling_invited` is in `KLAVIYO_METRICS`. When the provider takes Archway context, the invite carries the sample URL, campaign, recipient, product and disclosure text. The test checks that the buyer's address is in the Klaviyo profile only, never in the event properties. Before this, Klaviyo threw "Message has no Klaviyo event" for sampling invites.

### Blocker 2: billing

- Both checkout branches call `assertTenantActive` before `lockSubscription`. The paid branch also checks before the provider call, and again after it. A shop that uninstalls during the provider call gets no subscription row.
- `recordSubscriptionUpdate` locks the tenant first. It returns `null` once shop/redact begins, so no row comes back after redaction. A late CANCELLED or FROZEN webhook still applies to an uninstalled shop. The one production caller ignores the result.

### Blocker 3: widget refresh

- `enqueueWidgetRefresh` returns 0 unless the tenant is active, and locks the tenant row first.
- Test: `customers/redact` Q&A erasure, by email and by customer, on an uninstalled, redacting or redacted shop queues no `rewrite_widget_metafield` job. This runs through the composed app's `eraseQaForEmail` and `eraseQaForCustomer`.

### Blocker 4: shadow mode

- `createShadowBillingProvider` and `createShadowVideoAdapter` record shadow actions and call no provider.
- Shop App sync in shadow mode records `shop_app_sync` and never resolves a Shopify session.
- `createShadowVideoAdapter` lives in `video-processing.ts`, not in `shadow-fence.ts`. In `shadow-fence.ts` it pulled `video-processing.ts` into the admin typecheck, which failed there under the DOM lib types.

### Blocker 5: requests and invitation dispatch

- `scheduleOrderRequest` locks the tenant first and schedules nothing for an ended shop. Its return type is still `Promise<void>`, so no caller changed.
- Invitation dispatch locks the tenant before the order row. An ended shop gets `blocked: "paused"`, and nothing is sent.

### Inherited items (§6)

1. `decide` and `setReviewAttributes` assert the tenant active, tenant row first.
2. `putIfMoreSevere` and `handleCustomerRedact` write no suppression once shop/redact begins. An uninstalled shop still records them.
3. `incentives.upsertProgram` asserts the tenant active after `lockTenantConfig`.
4. `record_send_result` locks the tenant first. It stops once shop/redact begins, and creates a reminder only for an active shop.
5. `sampling.eraseForEmails` and `scrubExpiredRecipients` lock the tenant first, with no active check. A non-UUID tenant gets 0.
6. `0035` no longer creates `decision_reverts_target`. `0033`'s `decision_reverts_decision (reverts_decision_id, tenant_id)` serves the only query. A new test checks there is one revert index. Both index tests and the scale test pass.
7. Single-review erasure deletes the review's translation leases, in the service and in the `0039` trigger.
8. `attribution.summary` answers `not_found` for a non-UUID or missing tenant, and `tenant_inactive` for an ended one.

### Clean sweep (§7)

1. `moderateMedia`, `setReviewAffiliation`, `resolveFlag`, `savePolicy` and `applyProfile` assert the tenant active. No existing test expected an inactive-shop write on them.
2. Video cleanup, reconciliation, provider webhooks and the second erasure transaction lock the tenant first.
3. `draftReplyForReview` asserts the tenant active before the model call.
4. Feed token rotation is refused for an ended shop. Syndication and Google feeds for an ended shop return not found and write no export log or feed state.
5. `recordOrderAttribution` and `refreshDailyRollups` write nothing for an ended shop.
6. Integration delivery checks the tenant before it decrypts an address. A delivery attempt that throws releases its claim in a `finally`.
7. Studio proxies `PATCH /v1/admin/sampling/campaigns/:id`. The campaign list and its sub-resources still get 405.
8. The store-reviews POST answers 404 for a shop that ended under a cached key, like a GET. `readJson` rethrows `PayloadTooLargeError`, so the runtime answers 413.

### Found in review

- **Deadlock added by the lease delete:** a translation save locked its lease row and then the review row. An erasure locks the review row and now deletes the lease. The two could deadlock, and the erasure could fail with a 500.
  - **Fix:** the save locks the review row right after the tenant row, before the lease.
  - **Proof:** the new test holds the review row as an erasure does, then takes the lease row with `nowait`. Before the fix it failed with `could not obtain lock`.
- **Translation error code:** because the erasure now removes the lease, a translation that loses its review mid-call answered `in_progress`, not `not_found`. One existing test caught this. A lost lease now answers `not_found` when the review is gone or the shop ended, and `in_progress` otherwise.
- **Video webhook:** the first version ignored every webhook for an uninstalled shop. A shop that reinstalls would keep a video stuck in `processing`. Now an uninstalled shop records the provider's status but publishes nothing. A redacting shop takes nothing. I removed the active gate on the publish step and saw the uninstalled test fail.

### Deviations from the brief

- **§1.1:** I moved `guardedReplySender` up instead of moving `createSamplingService` down. The webhook bridge uses `sampling` before the gate's old position, so moving sampling down would break it.
- **§1.3:** a `capture_blocked` invite keeps the 15-minute lease the claim set. It is due again when the lease ends. That is the release: no attempt is spent and the recipient is not failed. Setting the due time back to now would make every worker tick claim and block the same invites again.
- **§4:** the shadow billing and video adapters replace only a live provider that would exist, and an injected adapter still wins, as the brief says. Coupons, mail and webhooks work the other way: shadow mode wins over an injected adapter there. Production passes no adapters, so this only matters in tests.
- **§5.2:** sender-port has no "paused" suppress reason. A blocked "paused" dispatch records the status `paused_deliverability`. `requests.ts` already maps that status to the "paused" exit, so the line near 720 did not change.

### Changed existing tests

- `requests-and-host` [5.9] expected a fulfillment after uninstall to create a request row. That is the write §5.1 forbids. It now expects no row, and still checks that no email is sent.
- `webhooks-and-billing` and `security-hardening`: `recordSubscriptionUpdate` may now return `null`, so the result is read with `?.`. The assertions are the same.

### Not checked in R4

- I did not run a real shop/redact against each new path at the same time. The lock-order tests show the queueing, not a full redaction run.
- I did not send the `POST /v1/admin/shop-app/sync` route over HTTP with admin auth. The test calls the same service object the route uses.
- The `MAIL_PROVIDER=klaviyo_event` config path is covered by reading the code. The tests inject the Klaviyo provider.
- The video `queueSubmissionCleanup` lock order is proven by the recorded statement order, not by a live lock wait.
- Integration delivery checks the tenant in `prepare()` with an unlocked read. A `FOR SHARE` lock there blocked an existing test whose handler uninstalls the shop. `confirmDeliverySend` still checks under the lock before the send.
- The delivery claim is matched by its `lease_until` timestamp. If prepare took exactly 20,000 ms, the send window's end could equal the claim's end, and a later throw would release a row that may have been sent. I did not change this.
- `0035` and `0039` were edited in place, as in R1 to R3. The migration runner tracks files by name, so a database that already ran the release-candidate versions will not get these edits. Main ends at `0033`.
- REPORT R1 below says `0035` holds `decision_reverts_target`. That is no longer true.
- I did not open Studio or the widgets in a browser.

## R3 patch (`baa0126` tests, `143946c` fixes)

### Result

- **Done:** all four blockers, the three Theme Check findings and the bundle trim are committed.
- **Checked:** all 8 checks pass on `143946c`, with 0 test failures. Vitest exit codes are recorded unpiped. See `RECEIPT.md`.
- **Tests first:** `baa0126` holds the regression tests alone. They failed on the `e2168b2` code.
- **Missed:** `archway-reviews.js` is 24,705 gzip bytes. That is 5 bytes over the 24,700 target, and 295 bytes under the 25,000 limit. See "Bundle".
- **Not run:** Shopify Theme Check. No Shopify CLI is installed here.
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched.

### Blocker 1: signed collection links (`collection.ts`)

- **The gap:** a link kept working after its shop uninstalled or asked for shop/redact. The form loaded with its items and questions. A submit wrote a `collection_submit_rate` row. An upload stored the file before any tenant check.
- **The fix:** a new `lockActiveTenant` locks the tenant row first and answers `not_found` for an inactive shop.
  - It runs first in `loadFormByToken`, `submitByToken` (before the advisory lock), `assertLinkActive` and `resolveVerifiedBuyerByToken`.
  - It runs in `assertMediaUploadAllowed` for both the preflight and the locked pass. So preflight refuses before `putMediaBlob`.
- **Orphan blobs:** `discardOrphanBlob` now locks the tenant row and writes no outbox row for a redacted shop. Shop redaction drains that outbox before it sets `redacted_at`, so a later row would never drain.
- **Behavior change:** the locked upload pass used to answer `illegal_transition` / `tenant_inactive`. It now answers `not_found`, like the other link calls. No test expected the old answer.

### Blocker 2: incentive coupons (`incentives.ts`)

- **Step 3:** `issueForReview` locks the tenant before the review. This is the shop/redact order, so the two can no longer deadlock.
  - If the shop ended during the remote coupon call, step 3 does not finalize. It marks the issuance erased with the revocation pending, then tries to revoke the remote coupon. This is the erased-review path.
  - The result is `{ issued: false, reason: "tenant_inactive" }`. I added this reason to `IssuedCouponResult`, the admin response parser and the review drawer's messages.
- **Email step:** `deliver()` checks the tenant first. An inactive shop gets `{ emailed: false, reason: "tenant_inactive" }`. The buyer's address is not decrypted and nothing is sent.
- **`emailed_at`:** the stamp now locks the tenant first. It is skipped for a redacting shop. An uninstalled shop is still stamped, because the email did go out.

### Blocker 3: erasure lock order (`review-core.ts`)

- **The fix:** a new `lockForErasure` locks the tenant row, or checks the redaction cycle on it, and only then locks the review.
- **Callers:** `erase()` has two callers, `eraseUnlessErased` and `eraseReview`. Both now take the review from `lockForErasure`. The cycle check inside `erase()` is gone.
- **Proof:** the new test holds the tenant row on a second connection, waits until the erasure waits on a lock, then takes the review row with `for update nowait`. Before the fix, the shop/redact case failed with `could not obtain lock` on `review`. That is the deadlock's half.
- **Side effect:** a shop/redact erasure now checks its cycle even when the review is already erased. A stale cycle stops one review earlier. The end state is the same.

### Blocker 4: test send (`email-templates.ts`)

- The handler calls `assertTenantActive` before rate limiting, rendering or sending. An inactive shop gets 409 `illegal_transition` / `tenant_inactive`, as in `integration-delivery.testConnection`.
- The handler already had the pool, so `app.ts` and `server.ts` did not change.

### Theme Check (`blocks/reviews.liquid`)

- **Syntax errors:** the `<h3>`, `<p>` and original-text `<div>` now use the inline conditional attributes from the brief. The three unused captures are gone.
- **Image size:** the photo strip `<img>` has `width` and `height` (default 160). No other `<img>` in the extension lacked them.
- **Complexity:** three snippets now hold the JSON-LD, the photo strip and each review's media. The block renders them with explicit arguments. The block went from 543 to 393 lines.
- **Static test:** `theme-check-static` checks every block and snippet for a tag name glued to Liquid, an `<img>` without size, and an unread assign or capture. It allows `{% if %}` and `{% unless %}` after a tag name, because the brief's own markup does that.
- **Contract tests:** four existing theme tests now read the block plus the snippets it renders, through `test/domain/theme-liquid-source.ts`. One assertion changed. The `<archway-reviews>` test now checks that the JSON-LD `render` sits inside the element, instead of the script text itself.

### Bundle

- **What ships:** the widget build drops CSS whitespace the parser does not read. It turns each run of whitespace into one space. It removes that space next to `{ } ; , >`, before `!important` and after `@media`. It drops a `;` before `}`. A `${}` slot keeps the space beside it.
- **Proof:** `css-shrink` checks that esbuild parses each shrunk template exactly as it parses the source. Letting the rule join `.a .b` makes 6 templates fail.
- **Size:** 24,758 → 24,705 gzip bytes. The template CSS was already dense, so whitespace saves 53 bytes, not the 64 the brief expected. No newline or indent is left in any CSS template.
- **Rejected:** the subagent first ran esbuild's full CSS minifier on the templates (24,702 B). I removed it.
  - It broke dark mode. `DARK_TOKENS` is a bare declaration list, and the minifier emitted `--_star-empty:…{}` inside `:host([theme=dark])`.
  - It also rounded `rgba()` alphas into hex colors, which is a small visual change.
  - It still missed 24,700.

### Not checked in R3

- I did not run Shopify Theme Check. The LiquidComplexity score is not measured. The fixes rest on reading the code and on the static test.
- I did not render the Liquid. "Identical output" rests on reading the whitespace control. The one intended change is the new `width` and `height` on the strip image.
- I did not open the widgets in a browser. The CSS proof is esbuild's parser, not a browser.
- A gap remains in `deliver()`: the tenant check commits before the external send. A shop that uninstalls during that one send still gets the email. Holding a row lock across a network call would be worse.
- A redacted shop's orphan blob is now not queued. If its delete fails, the file stays in object storage. The preflight fence makes this path rare.

## R2 patch (`8378aa8`)

### Result

- **Done:** both blockers and all four hygiene items are fixed in one commit, `8378aa8`.
- **Checked:** all 8 checks pass on the committed tree, with 0 test failures. See `RECEIPT.md`.
- **Tests first:** 6 new tests failed on the `e3f4023` code and pass now. One new test passed on the first run; see "Regression-only test".
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched.

### Blocker 1: product groups (`0042`)

- **The gap:** `fetch_shared_product_reviews` and `fetch_product_group_rollup` never checked the tenant's state. For up to a minute after an uninstall or a shop/redact, a cached public key still showed the shop's grouped reviews and its rolled-up rating.
- **The fix:** both functions now compute `v_active` from `public.tenant`, as `fetch_product_page_bundle` and `fetch_published_questions` do.
  - `feeding_groups` and `sources` are filtered on `v_active`. So is `page` in the review function.
  - `sources` always held the product's own row. Filtering it matters: without that, a product in no group still showed its own reviews.
  - An inactive tenant gets no group ids, no reviews, a zero histogram and zero counts.
- **`fetch_product_group_rollup`:** `0042` now has a `create or replace` with the `0026` body plus the check. The signature, `security invoker`, `search_path`, `revoke all from public` and the `reviews_app` grant are the same.
- **Grant script:** `scripts/grant-app-role.sql` already grants both functions. It needed no change.

### Blocker 2: custom questions

- **Public reads:** `publicQuestions` and `productRollup` now read through a new `listActiveCustomQuestions`. It returns no question unless the tenant is active. An inactive shop gets `{ productId, questions: [] }`.
- **Rollup counts:** `attributeValueCounts` has the same active-tenant predicate.
- **Delete:** `remove` now calls `assertTenantActive` before `lockCustomQuestions`, like `create` and `update`. So the lock order is tenant first, then the question lock. An inactive shop gets `illegal_transition` / `tenant_inactive`.

### Hygiene

1. **QR scans:** the public QR handler now resolves the key with the uncached `findActiveTenantByPublicKey`, like `collection`. A scan stops redirecting as soon as the shop uninstalls or asks for redaction. It costs one indexed query per scan.
2. **Watermark:** `saveRollupWatermark` stores `greatest(old, new)`. A pass that read its clock earlier can no longer move the watermark back.
3. **Hosted form:** the form script looks up an answer error only when `ANSWER_ERRORS` has the code as its own property. Otherwise it shows the "other" message. The CSP hash is computed from the script, so it changed with it.
4. **FORCE RLS:** the scale test now checks every table in `public`, except `schema_migrations` and `tenant`. Each must have row level security enabled and forced.

### Tests

- `inactive-tenant-public-reads`: the shop now also has a product group, a reviewed product in no group and a custom question. After uninstall and after shop/redact, with the key still cached, the test checks:
  - `productGroups.rollupWithGroupIds` and `productGroups.sharedReviewPage`, for a grouped product and for the product in no group;
  - `customQuestions.publicQuestions` and `customQuestions.productRollup`.
- `custom-questions`: `remove` is refused after uninstall and after shop/redact, for a real question and an unknown id.
- `qr`: a scan that warmed the cache redirects; after uninstall or shop/redact the next scan is 404.
- `w2b-attribution`: a pass with an earlier clock leaves the watermark where it was.

Before the fix, all six new read checks failed after uninstall. After shop/redact, three of them failed: the grouped rollup and both shared review pages. The other three (the rollup of the ungrouped product and both custom question reads) already returned nothing after shop/redact. I did not trace which redaction step causes that. The fix does not depend on it.

### Regression-only test

The FORCE RLS check passed on the first run, because every table already had it. To prove it can fail, I removed `tenant` from its exclusion list and ran it. It failed and named `tenant` (enabled false, forced false). I then restored the line.

### Not checked in R2

- I did not run the hosted form script with an issue code such as `constructor`. No test runs that script in a browser-like DOM.
- I did not test two real concurrent rollup passes. The test runs them one after the other, with the earlier clock saving last.
- I did not upgrade an existing database. `0042` was edited in place, like `0040` and `0042` in R1.

## R1 report

### Result

The work in §1–§5 is done and committed.

- **Merge:** I merged `origin/main` `b2c259a` (PR #81, #82, #83) into the parity line.
- **Rollups:** I made attribution rollups incremental with a per-tenant watermark.
- **Inactive tenants:** I closed the remaining inactive-tenant reads.
- **Storefront language:** the storefront widgets and the hosted form now speak the shopper's language.
- **Checks:** all §6 checks pass on `e3f4023`, with 0 test failures. See `RECEIPT.md`.
- **Not done:** nothing was pushed, merged or deployed. `main` is untouched.

One target was missed: the widget script has 242 bytes of headroom, not the 300 the brief aimed for. It is still under the 25,000-byte limit.

Every new behavior and fix has a test that failed first. The exceptions are in "Regression-only tests" below.

### §1 Merge (`6d504ff`)

- **PR #81 and #83 files:** `0032` and `0033` are byte-identical to main. Their tests pass unchanged.
- **Grant script:** `scripts/grant-app-role.sql` keeps both sides. That means main's `REVOKE TEMPORARY`, and every parity table, including the new `attribution_rollup_state`.
- **Renumbering (historical, superseded by the top-of-file `0036..0045` mapping):** the nine parity migrations are now `0034`–`0042`. There are 43 files, because two share the number `0020`, as before. A fresh database applies them in order. The new scale test checks this.
- **Brief names vs disk names:** three source names in the brief did not match the disk.
  - `0032_w0a_reminders_and_auto_coupons`, `0034_w1b_helpfulness_abuse_and_filters` and `0036_w1d_sms_suppression_and_qr` were the names on disk.
  - I matched them to the brief by wave.
  - I used the brief's target names (`0034_w0a_reminder_and_coupon_automation`, `0036_w1b_public_filters_helpfulness_abuse`, `0038_w1d_sms_collection_and_suppression`).
- **0035:** now holds only `decision_reverts_target`, `review_decided_state_submitted` and `review_decided_product_submitted`.
- **Stale references:** I updated old migration names in code, comments and tests. There were nine files.
- **Decided-reviews query:**
  - PR #83's index test failed after the merge. The planner turned the parity `exists (…)` check into a hashed semi-join with a sequential scan of `decision`.
  - `src/store/decided-reviews.ts` now uses `join lateral (… limit 1)`. That forces an index probe per review. The result rows are the same.
  - The PR #83 tests and the parity decided-reviews tests pass.
- **Studio:** I kept PR #82's features: OIDC passthrough, shell chrome, Shadow banner, `Intl.NumberFormat` counts, Day-0 strip. I also kept our Reviews layout: "All reviews" first, "Needs review (N)", Collect, Catalog & feeds, AttributionCard, and no "Decided" label.
  - I removed `defaultReviewsTab` from `shell-chrome.ts`. The Reviews page now always opens on All reviews, so nothing used it.
  - The tab count pill is PR #82's markup. It now shows for any count, including 0.
  - Changed tests:
    - `w15-studio-ux-passthrough.test.tsx` (PR #82): I removed the 4 `defaultReviewsTab` assertions and renamed two tests. The "Published & decided" label became "All reviews".
    - `reviews-ia-overhaul.test.tsx` (ours): it now reads the pill.

### §2 Attribution rollup watermark

- **New table:** `0040` adds `attribution_rollup_state` (tenant, `watermark_at`). It has RLS (enabled and forced), the tenant policy, inline grants guarded by `pg_roles`, and the grant script. Shop redaction deletes it.
- **What a pass scans:** `refreshDailyRollups` reads the watermark. The default is now − 40 days. It scans only engagement and order rows stamped after the watermark, so an idle tenant costs one indexed probe.
- **Which days it recounts:** a day is recounted when one of these is true:
  - it has no rollup;
  - it has a row stamped after its last recount;
  - it has a row stamped up to 5 minutes before its last recount, and 5 minutes have passed since that recount. This re-read happens once, for rows that committed late.
- **Advancing the watermark:** after a pass under the 45-day cap, the watermark becomes now − 10 minutes. A capped pass leaves it as it was. Removing or cancelling an attributed order still recounts its day directly and never moves the watermark.
- **Lock order:** tenant row first.
- **Indexes:** the existing indexes on `(tenant_id, received_at)` and `(tenant_id, attributed_at)` cover the scans. No new index was needed.
- **Tests (PG18):**
  - The first pass sets the watermark, and the next pass refreshes 0 days.
  - A new event or order refreshes only its own day.
  - A cancellation on an older day is recounted and leaves the watermark as it was.
  - A 60-day backlog goes 45 → 15 → 0, and the watermark is unset after the first, capped, pass.
- **One test change:** an existing attribution test now moves its frozen clock 1 minute before a later order, so the two stamps no longer tie.

### §3 Hardening

- **Public reads:** `publishedReviewWithExtras` and `publishedMediaItem` now check that the tenant is active.
  - `0042` replaces `fetch_published_questions` with the `0029` body plus the same active-tenant check.
  - Its signature, `security invoker`, `search_path` and grants are unchanged.
  - The inactive-tenant test now covers a single review, media and questions.
- **Sampling:**
  - `listCampaigns`, `getCampaign` and `listRecipients` refuse an uninstalled or redacting shop.
  - In `0042`, the tenant FKs on `sampling_campaign` and `sampling_recipient` are now `on delete cascade`. A catalog test checks this.
- **Regression-only tests:** these passed on the first run, because the code already behaved correctly. To prove each test catches a regression, I removed the guard it protects, saw it fail, and restored the code.
  - W2-C delivery after a claim:
    - question erasure skips the delivery and sends an empty payload;
    - a deleted connector sends nothing;
    - a disabled connector leaves the row pending. Removing the `enabled` check fails this test.
  - `handleCustomerRedact` locks the tenant row before any request or order row. Removing `lockTenantState` fails this test.
  - The AI topic worker saves and queues nothing when the shop uninstalls during the model call. Removing `assertTenantActive` in `generate()` fails this test.

### §4 Storefront and hosted-form language

- **Liquid:** all 6 element blocks pass `locale="{{ request.locale.iso_code | escape }}"`. That is 7 tags, because the star badge has two.
  - The `reviews-core` app embed writes `<script type="application/json" data-archway-i18n>` once per page, before `archway-reviews.js`.
  - It holds 18 strings from `archway_reviews.widget.*`. Each one uses `| t | json` with the same `<`/`>` escapes as the config script.
- **Theme locale files:** all 20 have the 18 keys. The 19 non-English files are translated. A test checks that every key is present, non-empty, free of markup and different from English.
- **Widgets:** a new `t(key, fallback)` in `elements/i18n.ts`.
  - It parses the JSON inside `try`, and parses again only if the script text changes.
  - It reads only the 18 listed keys, and only the dictionary's own non-empty string values. So `__proto__`, `constructor` and non-strings are ignored.
  - Results go into text nodes and attributes only.
  - The forms chunk uses it too, for the form heading and the Ask a question label.
  - The key list (`I18N_KEYS`) lives in the widgets `locales.ts`. The build drops it from the bundle.
- **Widget tests:**
  - French, Spanish and Arabic chrome, with Arabic laid out right to left.
  - English fallback when the dictionary is missing or malformed.
  - Prototype keys and non-strings are ignored.
  - Markup in a dictionary string stays text.
  - The star badge and the form heading are translated.
- **Changed W1-A test:** `widgets-w1a-theme.test.ts` exempted only the first JSON script from its `| escape` rule. It now exempts every JSON script. The JSON scripts use `| json` plus escapes instead, and the new theme test checks that.
- **Size:** `archway-reviews.js` grew from 24,545 to 24,758 gzip bytes. That is 242 bytes under the limit, short of the 300-byte aim.
  - The only cheap saving I found was stripping CSS newlines at build time, worth about 64 bytes.
  - I did not change the build for it.
- **Hosted form:**
  - `FormStrings.answers` is now required, so every locale must define it.
  - Each of the 18 locales has a message for:
    - a missing required answer;
    - an invalid option;
    - a scale value out of range;
    - too many picks;
    - other problems.
  - Each locale also has "choose up to N" and the summary line.
  - Tests cover all locales, plus exact checks for es, fr, de, ja and ar, and the rendered Spanish form.
  - Pointing Spanish back at English makes the form test fail.

### §5 Scale test

`test/store/release-migration-scale.test.ts`:

- **Fresh migration:** it migrates a fresh PG18 database through `0001`–`0042`. A second run applies nothing.
- **App role:** it checks that `reviews_app` can submit and moderate, but cannot truncate or create temp tables.
- **Load:** it seeds 10,000 decided reviews per tenant for two tenants, plus 40 days of engagement.
- **Decided page:** the plan has no sequential scan on `decision` or `review`. The median is under 250 ms.
  - During development I measured about 100 ms.
- **Rollups:** the first pass covers at least 40 days. After that, a pass refreshes 0 days with a median under 50 ms.
  - I measured about 3 ms.

### Decisions to review

- **"Max length" in §4.3:** custom questions have no free-text kind, so there is no text-length error. I read "max length" as the most options a shopper may pick (`too_many_selections`).
- **English text on English stores:** with the theme dictionary present, the hub's empty state says "No reviews yet" instead of "No reviews yet. Be the first to write one."
  - The list widgets also drop the final period.
  - Without the dictionary, the text is as before.
- **Strings left in English:** some aria-labels are still English, such as "Helpful (N)" on the vote buttons. So are some phrases outside the 18 keys, such as "Translated from … by AI" and "Load more".
- **Migrations edited in place:** I edited `0040` and `0042` in place, as the brief asked. No released database has them, because main ends at `0033`.
  - A database built from `parity/wave2-integrated` recorded the old names, `0038`–`0040`.
  - The renumbering means such a database must be rebuilt rather than migrated forward.
- **Late commits:** an independent review raised one limit. It is not new.
  - Rollups assume a row commits within about 5 minutes of its stamp. That assumption existed before this work.
  - The watermark trails by 10 minutes, so the binding limit is still that 5-minute rule.
  - A row that commits later than that can leave its day's rollup low until the day changes again.

### Not checked

- No Shopify CLI, `theme-check` or real storefront is available here. I checked the Liquid only with static tests, not by rendering it.
- No native speaker reviewed the translations. They follow the terms each locale file already used.
- I did not upgrade an existing database that ran the old migration names.
- I did not open Studio or the widgets in a browser. No browser is installed.
- The timings in the scale test were measured on this droplet only.
