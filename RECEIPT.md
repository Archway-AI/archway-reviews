# RECEIPT: Wave 2-A, international parity (i18n and review translation)

Branch: `feat/parity-w2a-i18n-translation`. Nothing was pushed or merged.

## Result

All six verification commands pass on the code commit below.

- **Code HEAD:** `e041443a` (`fix(translation): plan gate, one provider call per key, erasure race, better detection`).
- **Receipt commit:** this file is committed on top of `e041443`. That commit adds only `RECEIPT.md`.
- **Base:** `02aca3a`. The branch has 7 code commits on that base: `1bfb73d`, `4a8bb8f`, `f7d9cf2`, `22b8f62`, `989e03f`, `7d2d526`, `e041443`.
- **Migration:** `migrations/0037_w2a_review_translations.sql`, number 0037 exactly.
- **Size:** 79 files changed, 9,766 insertions, 255 deletions.

## Verification (run on `e041443`, machine otherwise idle)

| Command                 | Result                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`        | pass (root and `apps/admin`, no errors)                                                                                     |
| `pnpm lint`             | pass (oxlint: warnings only, all in tests that predate this branch; prettier: "All matched files use Prettier code style!") |
| `pnpm boundaries:check` | `boundaries ok`                                                                                                             |
| `pnpm build:admin`      | `✓ built`. Only the existing warning about chunks over 500 kB.                                                              |
| `pnpm test`             | **189 of 189 files passed. 3,818 tests passed, 33 skipped, 0 failed.** "Type Errors no errors". 161 s.                      |
| `pnpm test:admin`       | **46 of 46 files passed. 1,270 of 1,270 tests passed.**                                                                     |

**Widget bundle build:** `packages/reviews-widgets` has no build script; it exports TypeScript source. It is checked by the root `tsc` run and by its tests in `pnpm test`. No separate bundle was built.

**Earlier flaky run:** one earlier full run, made while other work was using the CPU, failed the timing test `pr41-reply-lint-and-ai-text` ("reads ratings in long hostile replies in linear time"). That test passed alone and passed in the final full run. The code it covers is not touched by this branch.

## What was built

### 1. 18-locale UI pack

The locales are en, es, fr, de, it, pt, nl, sv, da, no, fi, pl, ja, ko, zh, ar, he and tr.

- **Core locale model:** `src/domain/locales.ts`.
  - Holds the locale list, text direction, BCP-47 normalization (for example `pt-BR` → `pt`, `nb` → `no`, `iw` → `he`) and `Accept-Language` negotiation.
  - Also holds the strings for the hosted form, the unsubscribe page and the request email in all 18 locales, with plural rules (`Intl.PluralRules`).
- **Storefront widgets:** `packages/reviews-widgets/src/locales.ts` has all 18 locales. The Shadow-DOM `<archway-reviews>` element sets `lang`, and sets `dir="rtl"` for ar and he.
- **Theme App Extension:** `extensions/theme-app-extension/locales/`.
  - `en.default.json` plus 19 files: es, fr, de, it, pt-BR, pt-PT, nl, sv, da, nb, fi, pl, ja, ko, zh-CN, zh-TW, ar, he and tr.
  - The Liquid blocks use `| t` and set `lang` and `dir` from `request.locale`.
- **Hosted review form:** the language comes from `?lang=`, then `Accept-Language`, then the tenant's `widgets.defaultLocale`, then English.
  - The page renders `<html lang dir>`; ar and he are right to left.
  - The messages travel in a JSON data block. The script hash is the same for every language, so the CSP stays hash-only.
- **Branded request emails:** the email is localized to the tenant's default locale. When a default locale is set, the collect and unsubscribe links carry `lang=`.

### 2. Review language capture and filtering

- **Capture:** `language` is captured on four write paths:
  - `/v1/collect/:token/submit`.
  - `POST /v1/:publicKey/reviews`.
  - `POST /v1/:publicKey/store-reviews`.
  - The CSV and PowerReviews XML importers (columns `language`, `review_language`, `locale`, `lang`, `language_code`).
- **Normalization:** a captured tag is stored as its 2-letter code.
- **Fallback:** when no tag is sent, or the tag is malformed, the language comes from the heuristic detector in `src/domain/locales.ts`. The detector checks the script first, then common words.
- **Correction:** when the AI provider identifies the language during a translation, its answer replaces the stored value.
- **Read filters:** `?language=<code>` filters the public product-review and store-review reads. `?translateTo=<code>` asks for translations on those reads and on the single-review route.
  - A malformed tag returns 400.
  - A well-formed tag outside the 18 locales is ignored for `translateTo`.

### 3. Cached AI review translation

- **Service and storage:** `src/service/translation.ts` and `src/store/translations.ts`, with table `review_translation` (migration 0037).
- **Cache key:** the table's primary key is `(tenant_id, review_id, revision_n, target_lang)`, so each revision is translated into each locale at most once.
- **One provider call per key:** requests in one process share one call. App instances share a session advisory lock, so only one instance calls the provider for a key.
- **Reused AI plumbing:**
  - The existing `AI_PROVIDER` adapters (Anthropic and OpenAI) and `createPinnedAiFetch`.
  - `redactPiiForAi` on the title and the body before the call.
  - The per-tenant AI rate limits, with keys `ai:actor:<tenant>:<actor>` and `ai:tenant:<tenant>`.
- **Admin endpoint:** `POST /v1/admin/ai/reviews/:reviewId/translate` with body `{ targetLang }`.
  - Needs the `qaAndAi` plan capability and a person actor.
  - Returns `translated` (with a `cached` flag) or `same_language`.
- **Storefront:** when `widgets.autoTranslate === true` and the plan has `qaAndAi`, missing translations are queued in the background.
  - The queue is bounded: 500 jobs in total, at most 100 per tenant, 2 running at a time.
  - The page is served at once, marked `translationPending`, with `Cache-Control: public, max-age=10, s-maxage=15`. A later read gets the cached translation.
- **Config:** `autoTranslate` and `defaultLocale` are exposed in:
  - `reviews-profile.ts` and `config-v1.ts` (`auto_translate`, `default_locale`).
  - Both JSON schemas.
  - The admin client shape check.
  - The Studio Widgets view, which also adds a "Translate" action in the review drawer.
  - Both fields are optional. Absent means off and "en", so old profiles and their hashes are unchanged.
- **Widget toggle:** `<archway-reviews>` renders "Translated from X · View original" with the original text in a `<details>` element.

## Invariants and proof

### FTC 16 CFR 465

- Every translated review on a public read carries `isTranslated: true`, `translatedFrom`, `translatedTo`, `originalTitle` and `originalBody`.
  - Test: `test/service/w2a-translation.test.ts`, "discloses a cached translation and carries the unaltered original (FTC 16 CFR 465)".
- The widget refuses a translated review that lacks these fields.
- JSON-LD rich snippets use the original text, never the machine text.
  - Tests: `test/domain/w2a-widgets-translation.test.ts`.
- The provider prompt forbids softening, intensifying, summarizing and omitting. Negative stays negative.
- Output that looks like a summary is refused and never cached.
  - Test: "caches nothing when the provider fails or the output looks like a summary".
- PII is redacted before the provider call.
  - Test: "redacts PII before the provider sees the review and passes the rating as context".

### Postgres

- `review_translation` has ENABLE and FORCE row level security and a tenant policy. `reviews_app` gets CRUD on it and is NOBYPASSRLS.
- Other tenants can neither see nor insert rows.
  - Tests: "forces row level security on review_translation and grants the app role CRUD" and "hides one tenant's translations from another under the app role".
- `scripts/grant-app-role.sql` grants the table and the new 6-argument `fetch_product_page_bundle`. The 5-argument version is unchanged, for rolling upgrades.

### Translation caching

- "translates once per revision and locale, then serves the cache"
- "calls the provider once when two requests in one process translate the same key"
- "lets only one app instance call the provider for a key at a time"
- "with autoTranslate, queues missing translations in the background and serves them next"
- "asks the model once about a review whose stored language is wrong"
- "spends nothing on storefront translation for a plan without AI"
- "caps the background jobs one tenant may queue"

### Erasure cleanup

Rows are removed on review erasure in three places:

- An explicit delete in `finalizeErasure`.
- An explicit delete in the hide path.
- A trigger, `reviews_review_erased_clear_translations`, for processes of older releases.

They are removed on `shop/redact` by an explicit delete in `processTenantRedaction`. Tests:

- "deletes a review's translations when the review is erased"
- "clears translations by trigger when an older release scrubs the review"
- "stores nothing when the review is erased while the provider is working". The save locks the review row and checks it first.
- "deletes every translation of the shop on shop/redact (runtime wiring)". This runs through `composeReviewsApp` and `processTenantRedaction`.

### RTL

- **Hosted form:** `test/api/w2a-hosted-form-i18n.test.ts`, "renders Arabic and Hebrew right to left" and "follows Accept-Language, is right to left for Arabic and English by default".
- **Widgets:** `test/domain/w2a-widgets-element.test.ts`, "sets dir=rtl and lang on the host for Arabic and asks the API for translations".
- **Widget locales:** `test/domain/w2a-widgets-locales.test.ts`, "sets lang on the section root and dir=rtl only for ar and he".
- **Translation rendering:** `test/domain/w2a-widgets-translation.test.ts`, "passes translateTo to the API and renders in that locale with lang and dir".

### New W2-A test counts (`it` blocks)

| File                                             | Tests                                  |
| ------------------------------------------------ | -------------------------------------- |
| `test/service/w2a-translation.test.ts`           | 29                                     |
| `test/domain/w2a-widgets-translation.test.ts`    | 23                                     |
| `test/domain/w2a-widgets-locales.test.ts`        | 19                                     |
| `test/api/w2a-hosted-form-i18n.test.ts`          | 11                                     |
| `test/domain/w2a-widgets-element.test.ts`        | 11                                     |
| `test/api/w2a-collect-language.test.ts`          | 6                                      |
| `test/api/w2a-i18n-dictionaries.test.ts`         | 6                                      |
| `test/domain/w2a-email-locale.test.ts`           | 6                                      |
| `test/domain/w2a-locales.test.ts`                | 5 (some are `it.each` over many cases) |
| `apps/admin/test/w2a-review-translate.test.tsx`  | 6                                      |
| `apps/admin/test/w2a-widgets-translate.test.tsx` | 4                                      |

## Independent review

An opus reviewer read the whole diff without running it. The last commit, `e041443`, fixed these findings:

1. **Plan gate.** Storefront translation skipped the `qaAndAi` plan check. Now each background provider call checks it.
2. **Duplicate provider calls.** Concurrent requests could each call the provider for the same key. Now there is one call per key, in one process and across instances.
3. **Wrong language detection.** Short shared words such as "i", "e", "de" and "en" misled the detector, and a wrong stored language was never corrected. Now shared words are weighted down, and the provider's answer corrects the stored value.
4. **Erasure race.** A translation could be saved after its review was erased. Now the save locks and checks the review row first.
5. **Single-review cache.** That route cached for 300 s while a translation was pending. Now it caches for 15 s in that case.
6. **Timeout.** Long translations would hit the 20 s timeout. Translate calls now get 90 s.
7. **Old language values.** Migration 0037 now normalizes old non-conforming language values before adding the `NOT VALID` check, as migration 0029 does for names.
8. **400 on malformed language.** A malformed submitted `language` returned 400, which broke clients that worked before. It is now ignored, and detection decides.
9. **Queue fairness.** One busy tenant could fill the shared queue. Now each tenant may queue at most 100 jobs.

## Not done, or not checked

- **Index use not measured.** The language-filter index `review_published_language` may go unused. `fetch_product_page_bundle` uses `plan_cache_mode = force_generic_plan` with `(p_language is null or r.language = p_language)`, and a generic plan cannot use that partial index. I did not run EXPLAIN. If language-filtered pages are slow, split the function into two queries, or drop the index.
- **Cross-instance claim holds a connection.** One pool connection is held for the length of each provider call. That is up to 2 background calls per instance, plus admin clicks.
- **Admin click during a background job.** If another instance is translating the same key, the admin route returns 502 `ai_unavailable` with reason `in_progress`. Clicking again a moment later returns the cached result.
- **Background queue is in-process.** Queued jobs are lost on restart. The next storefront read queues them again.
- **Shopify metafield bundle not translated.** It shows reviews in their original language, with `lang` attributes. Translation happens through the API (`translateTo`) in the element and the hydrator.
- **No default locale on the unsubscribe page.** It follows `?lang=` and `Accept-Language` only.
- **Raw locale code in the admin change summary.** For example `defaultLocale: de`.
- **Old JSON-LD builder.** `src/domain/rich-snippets.ts` (core) has no translation handling. Nothing calls it with translated reviews today.
- **Old data not inspected.** I did not query production for language values that fail the new check. The migration normalizes them anyway.
- **Liquid never rendered on a real Shopify theme.** It is tested only as text.
- **No native or legal review of translations.** Native speakers should check all 18 locales. These need native and legal review before launch:
  - The FTC reward and incentive disclosure wording in sv, da, no, pl, ja, ko and zh.
  - The star-rating words in tr, ar, he, pt, sv, no and es.
  - The French "Lien d'intérêt".
- **Real providers not called.** No call was made to the Anthropic or OpenAI APIs. Every test uses fake providers.
