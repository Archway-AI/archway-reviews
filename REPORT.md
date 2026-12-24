# REPORT: Wave 2 integration and gate fixes (`parity/wave2-integrated`)

## R2 surgical patch (`5ba9338`)

### Result

The three blockers and the polish items are fixed in one code commit, `5ba9338`. All seven checks pass, run one at a time on that commit. `RECEIPT.md` has the commands and counts. Nothing is pushed or merged. `main` is untouched.

- Backend: 255 test files, 5,036 passed, 33 skipped, 0 failed. That is 15 more tests than R1, all new in this patch.
- Studio: 1,528 passed, 0 failed (one new test).
- Storefront script: 24,545 gzip bytes. The limit is 25,000.
- One brief item is not done, by the brief's own condition: the runtime role check. See below.

Each new test failed on the old code before I wrote the fix. The red output is summarized under each blocker.

### Blocker 1: forms loader clobbering (XSS)

- **What was wrong.** A page element can stand in for `document.currentScript` or `window.ArchwayReviewsForms`. With `<img name="currentScript" src="https://evil.example/x.js">`, the loader built the chunk URL from the image and injected a script from that host. With `<div id="ArchwayReviewsForms">`, the loader took the element for the forms API. The forms chunk also kept the element, because it used `??=`.
- **Fix in `lazy-forms-remote.ts`:**
  - It uses `currentScript` only when it is an `HTMLScriptElement` of this document.
  - It builds the chunk URL in a `try/catch`. It accepts the URL only when it is https or on the page's origin.
  - With no trusted URL, `load()` rejects before it makes a promise, so `pending` is never set. Every click fails cleanly and adds no script.
  - `isFormsApi` checks the shape of `window.ArchwayReviewsForms`. An element is ignored.
  - The script uses `addEventListener` with `{ once: true }`. The two oxlint warnings are gone.
- **Fix in `forms-entry.ts`.** It always sets `window.ArchwayReviewsForms = FORMS`.
- **Type.** `Window.ArchwayReviewsForms` is now `unknown`. Code must check it before use.
- **Tests.** `packages/reviews-widgets/test/lazy-forms-remote.test.ts`, 11 tests. They cover a clobbered `currentScript` (an `<img>`, a plain object, a script of another document), refused bases (http on another origin, `javascript:`, `data:`, an inline script), allowed bases (https, same origin) with a retry after a failed load, a clobbered global in the loader, and the entry overwriting a clobbered global.
- **Red on the old code.** 6 of 11 failed. The old loader injected a script for all three clobbered `currentScript` cases and for the http base. It used the `<div>` as the forms. The entry kept the `<div>`.
- **Built output.** The rebuilt `archway-reviews.js` contains the `instanceof HTMLScriptElement`, the origin check and the `load` listener. The forms chunk ends with `window.ArchwayReviewsForms=...`.

### Blocker 2: lock order in erasure and shop/redact (deadlock)

- **What was wrong.** `finalizeErasure` did not lock the tenant row. It locked `product_ai_refresh_state` and then `product_ai_topic`. The last step of shop/redact locks the tenant row, then deleted `product_ai_topic` before `product_ai_refresh_state`. The two orders can deadlock.
- **Fix.** `finalizeErasure` now calls `lockTenantState` first (`FOR SHARE`, no refusal of an inactive tenant). Shop/redact itself finalizes erasures, so a refusal would break it. Shop/redact now deletes summary, then refresh state, then topics. That is the order `finalizeErasure` and `saveTopics` use.
- **Test.** New test in `test/service/w2b-ai-topics.test.ts`. It uninstalls the shop and requests shop/redact. A second connection holds the tenant row `FOR UPDATE`, as shop/redact does. The test starts `finalizeErasure` and waits until it blocks on a lock. Then the second connection takes the AI summary, refresh state and topic rows with `NOWAIT`. That works only if the waiting finalization holds none of them. After the release, the finalization finishes and the review is scrubbed.
- **Red on the old code.** The test failed with "no backend ever waited on a lock". The old finalization never waited for the tenant row.

### Blocker 3: reads for an uninstalled or redacting shop (GDPR leak)

- **What was wrong.** The public key cache keeps a shop's tenant id for up to 60 seconds. Five read helpers did not check that the tenant is active: `productSummary`, `productRatings`, `storeSummary` (`src/store/public.ts`), `findSummary` and `attributeSummary` (`src/store/qa-and-ai.ts`). A topic or filtered product page, the ratings batch, the store page, the AI summary, the attribute counts and the widget bundle kept showing the shop's data.
- **Fix.** Each of the five now has the active-tenant condition in the same statement. In `public.ts`, one `activeTenant(ref)` function builds it, and `wherePublished` uses it too. In `qa-and-ai.ts`, the existing `activeTenant` constant moved up so both new uses can share it.
- **Callers I checked.** The AI summary writers call `findSummary` only after they check or lock an active tenant. `rating-sync.ts` calls `productSummary`, but it does not write to the host for an uninstalled shop. Neither changes behavior for an active shop.
- **Test.** New file `test/service/inactive-tenant-public-reads.test.ts`, one case for uninstall and one for shop/redact. Each builds a shop with reviews, a store review, an attribute, topic chips and an AI summary. It warms the key cache and checks that every read shows the data. Then it deactivates the shop, checks that the key still resolves from the cache, and checks that the topic page and the filtered page have no reviews and a zero summary, the ratings are zero, the store summary is zero, the AI summary is null, the attributes are empty, and the widget bundle is empty.
- **Red on the old code.** Both cases failed on the first post-uninstall check: the topic page summary still had `count: 4`.

### Polish

1. **Showcase at 390px.** `h2`, `p` and `code` now have `overflow-wrap: anywhere`. A new test in `showcase-mobile.test.ts` checks the computed value on all three. It failed before the CSS change. `examples/widgets-showcase.html` is rebuilt.
2. **`.done`.** The empty root file is removed.
3. **Studio translate control.** `ReviewDrawer.tsx` renders `<TranslateReview>` only when `item.state === "published"`. A new test in `apps/admin/test/r1-reviews-views.test.tsx` checks published, rejected and unpublished. It failed before the change.
4. **Runtime role check. Not changed.** The brief says to add `review_translation_lease` if other Wave 2 tables are checked there. None are. `databaseRoleProblems` checks four objects, all from before Wave 2: `product_rating_sync_state`, `shop_app_sync_lease`, `moderation_alert` (0027) and `product_ai_summary_generation_seq` (0028). The lease table has inline grants in 0037 and is in `scripts/grant-app-role.sql`. If you want it checked anyway, it fits the `shop_app_sync_lease` pattern (select, insert, update, delete).

### What I did not check

- I did not open the showcase in a real browser at 390px. The test checks the computed CSS in happy-dom. The 20px overflow from the brief's Playwright run is not re-measured.
- I did not load the forms chunk from a real Shopify theme. The loader tests run in happy-dom and capture the appended script instead of fetching it.
- The lock-order test proves that `finalizeErasure` waits for the tenant row before it takes the AI rows. It does not reproduce a deadlock between two real processes.

### What is left

- The runtime role check (polish item 4), if you want it despite the condition.
- Everything in R1's "What is left", except the two `lazy-forms-remote.ts` lint warnings and the role check note, which this patch settles. oxlint now reports 63 warnings, 0 errors.

## R1: Wave 2 integration

### Result

The branch is built and the gate fixes in the brief are in. All seven §8 checks pass with 0 test failures. `RECEIPT.md` has the exact commands and counts. Nothing is pushed or merged. `main` is untouched.

- Backend: 253 test files, 5,021 tests passed, 33 skipped (skipped before this work too), 0 failed.
- Studio: 62 files, 1,527 tests passed, 0 failed.
- Storefront script: 24,418 gzip bytes against the 25,000 limit. The forms chunk is a separate file of 5,728 gzip bytes. It loads only when a shopper opens a form.

Some items are open. They are listed under "What is left". None of them fails a check.

### What I did

#### §1 Merges

I started from `parity/wave1-integrated` and merged five branches with `--no-ff`, in the brief's order:

1. `feat/studio-reviews-ia-overhaul` (`c049329`);
2. W2-A, `feat/parity-w2a-i18n-translation`, migration 0037 (`b1ee96b`);
3. W2-B, `feat/parity-w2b-ai-topics-attribution`, migration 0038 (`7673d2e`);
4. W2-C, `feat/parity-w2c-ecosystem-integrations`, migration 0039 (`eb2fd7b`);
5. W2-D, `feat/parity-w2d-enterprise-syndication-sampling`, migration 0040 (`5fa9c0b`).

After the W2-A merge, one fix commit (`ba44d07`) repaired the hosted form script and the custom-question messages and did the §2 Studio polish.

I checked migrations 0032 to 0040:

- Every new table has row-level security and inline grants to `reviews_app`.
- I added the missing inline grant for `custom_question_definition` to 0035 (W1 advisory).
- `scripts/grant-app-role.sql` grants on every table and refuses to run when `reviews_app` is a superuser or has BYPASSRLS.

#### §2 Studio polish

- Page titles, ReviewCard classes, `aria-hidden` on the numeric rating, the "Needs review" and "Q&A" labels, and `validTab` are done.

#### §3 to §6 Gate fixes

Four agents did one wave each. I read their diffs, and a separate review agent read them again. Main changes:

- **W2-A (translation):**
  - A lease table, `review_translation_lease`, in 0037.
  - Translation runs in two short transactions. No database connection is held during the model call.
  - At most 4 model calls run at once. A busy call gets 503 `ai_unavailable` with `retry-after: 5`.
  - Only the published revision is translated. The rating is not sent to the model.
  - Shadow mode fences all three AI providers.
- **W2-B (AI topics and attribution):**
  - Grants in 0038. The tenant row is locked first on every write.
  - Each rollup day has its own watermark.
  - Topics are shown only when their input hash matches the published reviews.
  - Summaries need at least 3 reviews. Cancelled orders are not attributed.
- **W2-C (integrations):**
  - Grants and a `lifecycle_generation` column in 0039.
  - Unknown settings keys are refused.
  - Deliveries and Flow actions are fenced against uninstall at claim and at send.
  - URLs with a query string are refused, not redacted.
- **W2-D (syndication and sampling):**
  - Every sampling transaction checks that the tenant is active.
  - Campaign metrics count published reviews only.
  - 0040 adds the incentive disclosure to shared reviews.
  - SFTP fields are validated, and `--` comes before the destination.
  - The disclosure check is stricter. A sample submission over 32 KiB gets 413.

#### Fixes from the review of the gate fixes

The review agent (opus) reported 8 findings. I checked each one in the code. I fixed 6 and left 2, with reasons.

1. **Fixed. The sampling disclosure check could be bypassed.** "whatever you think glowing reviews are appreciated" passed, because the neutral lead-in swallowed "glowing". The lead-in now stops before every sentiment word. Two new test cases cover this.
2. **Fixed. A deadlock in customer redaction.** `customers/redact` locked request and delivery rows before the tenant row. `app/uninstalled` locks the tenant row first. Both now lock the tenant row first: `handleCustomerRedact`, and the `scrubOrderRecords` step in `host-bridge.ts` and `shopify-shell-bridge.ts`. No test reproduces the deadlock. The existing redaction tests pass.
3. **Not fixed. The attribution rollup refresh reads 40 days of rows on every worker tick.** It is correct but slow for a large shop. A real fix needs a stored per-tenant watermark, so a schema change. I did not change a merged migration at the gate. See "What is left".
4. **Fixed. AI topic chips had no AI label.** The chip row now starts with "AI-suggested topics:". Its label is "Filter by AI-suggested topic". A test checks the text.
5. **Fixed. `moderateQuestion` did not check the tenant.** It now refuses an inactive tenant and sends no event. A new test covers this. The two Q&A erase paths now lock the tenant row first, without refusing an inactive tenant.
6. **Fixed. Sampling invites could be mailed after an uninstall.** The check just before the send now also locks the tenant. If the tenant is inactive, nothing is mailed, the batch stops, and the leases run out. A new test uninstalls the tenant between the claim and the send. The "mark failed", "opted out", "invited" and "submitted" writes now lock the tenant row first, without refusing an inactive tenant.
7. **Fixed. The insights worker could send review text to the model after an uninstall.** The reviews read before the model call now checks the tenant. There is no new test: there is no hook between the two reads.
8. **Not fixed (low). Shadow mode uses AI rate budget.** Shadow mode is for trial runs only. Using the budget there acts the same as real traffic.

#### A test that failed only under full load

`moderation-alerts` "reads the time after the tenant lock" failed in two full runs and passed alone. I found the cause. After every review, W2-C starts `integrations.enqueueForEvent` without waiting for it. That call locked the tenant row even for a shop with no connector. Under load it ran late, waited on the test's tenant lock, and the test counted two waiters instead of one.

The fix is in the product, not the test. `planForEvent` now returns before the tenant lock when the shop has no enabled connector. Such a shop writes nothing, so it needs no lock. This also removes one tenant lock from every review and question for most shops. Shops with a connector take the same locks as before.

#### §7 Storefront

The `<archway-reviews>` element now shows the Wave 2 features:

- **Language (W2-A):**
  - The element asks for reviews in the shopper's language. That is the `locale` attribute, or else the page's `<html lang>`. `translate="false"` turns this off.
  - A translated review says "Translated from {language} by AI". A "Show original" button swaps to the original text with the right `lang` and `dir`.
  - The widget region gets `dir="rtl"` for Arabic and Hebrew.
  - A review marked as translated but without its original text is dropped. Showing it would hide the original.
  - JSON-LD uses the original text and its language.
- **Topics and beacons (W2-B):**
  - Topic chips filter the list (`show-topics`).
  - The element sends `widget_viewed`, `filter_used`, `review_clicked`, `qa_viewed` and `media_opened` to `POST /v1/:pk/telemetry`, batched. `telemetry="false"` turns this off.
  - On Shopify, the first interaction writes the cart attribute used for attribution.
- **Free product (W2-D):** a sampling review shows "Received free product in exchange for an honest review" instead of the generic badge.

**Bundle size.** With these features the script was 25,514 gzip bytes, over the limit. I moved the two forms (write a review, ask a question) and their CSS into a separate chunk, `archway-reviews-forms.js`:

- In the storefront script, `lazy-forms-remote.ts` loads the chunk from the same folder as the main script the first time a shopper opens a form. A failed load shows "could not load. Try again." and the next click retries.
- The ESM build, the showcase and the tests include the forms directly. An esbuild plugin swaps the module for the storefront script only.
- `pnpm build:widgets --check` checks both files. The chunk is committed to the theme extension's `assets/` folder.

**Showcase.** The 390px overflow is fixed with `grid-template-columns: minmax(0, 1fr)` and `min-width: 0`. A test checks both rules.

#### §7 W1 advisories

- 0035 now has inline grants (see §1).
- `src/api/webhooks.ts` fails closed. With no `senderBindings`, an inbound SMS webhook gets 403 `sender_not_bound`. A new test covers this.
- `auth/` is in the `STOREFRONT_KEY` lookahead (done in an earlier commit).
- `langAttrs` in the SSR core compares the primary language subtag, so `ar-EG` is right-to-left.

#### §7 Studio structure

`routes.ts` now has the brief's structure:

- Overview, with the attribution card.
- Reviews: All reviews, Needs review, Q&A.
- Widgets: Display, Theme Builder, Install. Theme Builder holds colors, style and sections. Display holds the reviews, search, sync and language settings.
- Collect: Schedule, Email template, SMS, Coupons, QR codes, Custom questions. SMS moved here from Settings. Custom questions moved here from Settings.
- Checkout CRO.
- Catalog & feeds: Import, Product groups, Feeds, Sampling.
- Activity log.
- Settings: Setup, Moderation, Integrations, Billing, Config.

Old links still work. `settings/questions` opens `collect/questions`. The old tab names `questions`, `sms` and `theme` resolve. A new test file, `w2-studio-ia.test.tsx`, checks the structure and the redirects.

### What I checked

- All seven §8 checks, in order, on the final tree. See `RECEIPT.md`.
- The review agent's 8 findings, each against the code.
- Tests for each fix that has a test hook (findings 1, 4, 5 and 6, and the webhook fail-closed rule).

### What I did not check

- I did not open the storefront in a real browser. The 390px fix and the RTL layout were checked in happy-dom only.
- I did not load the forms chunk from a real Shopify theme. The loader reads `document.currentScript.src`. That works for a normal `<script src>` tag, which is how the Liquid block loads it.
- No test reproduces the redaction deadlock (finding 2) or the worker uninstall race (finding 7).
- I did not run the migrations against a production-sized database.

### What is left

- **Rollup refresh cost (finding 3).** `refreshDailyRollups` reads all engagement and attributed-order rows of the last 40 days, for each active tenant, on every worker tick and on each attribution summary read. Proposed fix: store a per-tenant watermark, and advance it only after a pass that refreshed fewer days than its limit.
- **Shadow mode budget (finding 8).** Low. Skip `spend()` when the provider is the shadow one, if this matters for trials.
- **Sampling reads.** `listCampaigns`, `getCampaign` and `listRecipients` do not check the tenant. They only read.
- **W2-C gaps the agent reported.** Question erasure does not wait for leased deliveries. Deleting a connector is not fenced against an in-flight delivery.
- **W2-A gap the agent reported.** `checkDatabaseRole` does not list the new lease table.
- **Element text is English only.** The element chrome ("Show original", "AI-suggested topics", button labels) is not translated. Review text is.
- **Custom-question messages.** In a non-English hosted form, custom-question error messages fall back to English.
- **The Liquid block passes no `locale` attribute.** The element uses the page's `<html lang>`, which Shopify themes set.
- **Lint warnings.** oxlint reports 65 warnings and 0 errors. W1 had 21. Most of the new ones come from the W2 lanes' test files. Two are in the new `lazy-forms-remote.ts` (`onload` instead of `addEventListener`).
- **Nothing is pushed.** The work is in two local commits on `parity/wave2-integrated`: `5bcdbc6` (code) and the docs commit after it.
- **Git config.** I set `merge.conflictStyle=diff3` in the shared repository config during the merges. I unset it at the end.
