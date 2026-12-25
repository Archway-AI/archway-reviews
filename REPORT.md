# Release candidate report: `parity/release-rc`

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
- **Renumbering:** the nine parity migrations are now `0034`–`0042`. There are 43 files, because two share the number `0020`, as before. A fresh database applies them in order. The new scale test checks this.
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
