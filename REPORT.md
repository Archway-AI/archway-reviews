# Release candidate report: `parity/release-rc`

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
