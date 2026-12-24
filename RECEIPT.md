# Wave 2-B receipt: AI topics, debounced AI refresh, review-influenced revenue attribution

## Result

All three parts are built and tested. Every check on the verification bar passes. Nothing was pushed or merged.

- **Code HEAD:** `7a40523b6d8f2f60733c11540fb86056cbb410b2` on `feat/parity-w2b-ai-topics-attribution`. This receipt is one commit on top of it.
- **Base:** `02aca3a346c85e1715692af53a0b5155de537025`.
- **Migration:** `migrations/0038_w2b_ai_topics_and_attribution.sql`.
- **Widget bundle:** no build was run, for two reasons. This branch has no widget build script; `package.json` has only `build:admin`. A direct esbuild bundle needed a permission approval, and I may not approve prompts myself. See "Not checked".

## Verification (run at the code HEAD)

| Command                 | Result                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`        | pass (root and admin)                                                                                                                    |
| `pnpm lint`             | pass: 0 errors. Prettier is clean. oxlint shows only style warnings (`consistent-function-scoping`), some in this lane's new test files. |
| `pnpm boundaries:check` | `boundaries ok`                                                                                                                          |
| `pnpm build:admin`      | pass (vite; only the existing chunk-size warning)                                                                                        |
| `pnpm test`             | **188 files, 3668 passed, 33 skipped, 0 failed.** Type errors: none.                                                                     |
| `pnpm test:admin`       | **45 files, 1292 passed.**                                                                                                               |

Before any change, the base run was 180 files, 3461 passed, 33 skipped.

One earlier full run had a timing failure in `test/domain/pr41-reply-lint-and-ai-text.test.ts`: 17.9 ms against a 15 ms limit, under full-suite load. That test covers reply lint, which this lane does not touch. It passed on its own and in the final full run.

### New tests

| File                                              | Tests     | What it proves                                                                                                                                                                                                              |
| ------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/domain/w2b-ai-topics.test.ts`               | 7         | slugs; safe regex patterns; ratings set sentiment and a model can only lower it; non-positive topics are chosen first; keyword-list criticism is kept; strict model parsing (no judging labels); refresh pacing and backoff |
| `test/service/w2b-ai-topics.test.ts`              | 13        | real PostgreSQL. See "AI refresh proof".                                                                                                                                                                                    |
| `test/domain/w2b-attribution.test.ts`             | domain    | beacon parsing; currency minor units (JPY, KWD, USD); order decision; summary math                                                                                                                                          |
| `test/service/w2b-attribution.test.ts`            | service   | real PostgreSQL. Engagement, orders, rollups, retention, cancellation, `customers/redact`, the `reviews_app` role and the shell bridge.                                                                                     |
| `test/service/w2b-pixel-forwarder.test.ts`        | forwarder | pinned HTTPS; bounded queue; shadow mode sends nothing and its log is throttled                                                                                                                                             |
| `test/api/w2b-telemetry.test.ts`                  | API       | status codes; body cap; IP and per-tenant limits; fail-open; admin summary auth                                                                                                                                             |
| `test/api/w2b-attribution-wiring.test.ts`         | 5         | the whole path through `composeReviewsApp`. See "Attribution proof".                                                                                                                                                        |
| `test/domain/w2b-widget-topics-telemetry.test.ts` | widget    | chips; topic filter; beacons; session token; cart attribute write                                                                                                                                                           |
| `apps/admin/test/w2b-attribution-card.test.tsx`   | card      | the Studio ROI card, empty and error states, and money formatting                                                                                                                                                           |

## AI refresh proof (`test/service/w2b-ai-topics.test.ts`)

- **No model configured:** 4 published reviews give topics from the keyword list: `quality` (positive, 3), `runs-small` (mixed, 2), `color` and `comfort`. A chip's sample review ids are the reviews that mention it.
- **Freshness:** one new published review hides every topic at once. The stored hash no longer matches the published input hash.
- **Pacing:**
  - Delta 1, not yet quiet: the pass waits.
  - Quiet, but inside the 15-minute cooldown: it waits.
  - After the cooldown: it refreshes. The new counts follow the ratings (`runs-small` becomes negative).
  - Fewer than 3 published reviews: no refresh at all.
- **Model path:** one model call saves the summary and the topics together. A model that calls sizing "positive" gets "mixed", because one of the two mentions is 2 stars. A model topic that no review mentions is dropped. When both are fresh, the next pass makes no model call.
- **FTC 16 CFR 465:**
  - When the model proposes only "Color", the keyword list's `runs-small` (negative) still shows.
  - Mixed and negative topics are chosen before any positive one.
  - A model label that judges, such as "Excellent quality", is rejected.
  - The balanced-summary rule (`criticalThemes` must be non-empty when any 1–3★ review exists) and the `product_ai_summary_generation_seq` ordering are unchanged. The existing `test/service/qa-and-ai.test.ts` passes.
- **Unusable model topics** fall back to the keyword list. The summary is still saved.
- **AI budget refused:** the chips still refresh, no model call is made, and `rateLimited` is true. After the cooldown, the next pass makes the call.
- **Per-pass cap:** with `maxModelCalls: 2` and 3 products, it makes exactly 2 calls, and all 3 products get topics.
- **Provider failure:** the topics are still recounted. `failure_count` becomes 1 and the next attempt is 10 minutes later. Inside the backoff there are no calls. After it, a success clears the count.
- **Worker:** one model-call budget is shared across tenants in a tick (`[2, 2, 1]`, then `[2, 1, 0]`). One tenant's failure does not stop the others. Attribution rollups run every tick, and the purge runs once per UTC day.
- **Public route:** `/topics` returns `{slug,label,sentiment,mentionCount,sampleReviewIds}`. It returns 404 when the plan lacks `qaAndAi`.
- **`?topic=` filter:** `runs-small` returns exactly the 2 reviews the chip counts. A bad slug returns 400. An unknown slug returns an empty page.
- **Erasure:** erasing a review hides the product's topics at once. Finalizing the erasure deletes the rows, and a later pass rebuilds them.
- **`shop/redact`:** run as the strict `reviews_app` role, it clears `product_ai_topic`, `product_ai_refresh_state`, `review_engagement_event`, `review_attributed_order` and `review_attribution_daily_rollup` for that tenant only.
- **Row-level security:** all 5 tables have it enabled and forced. With no tenant setting, `reviews_app` sees 0 rows, and it is refused UPDATE on `review_attributed_order`.

## Attribution proof (`test/api/w2b-attribution-wiring.test.ts`)

Everything goes through the composed app, with the real router, shell bridge and admin S2S auth.

- **The beacon** takes `widget_viewed` on product 11, `filter_used` on 11, and `widget_viewed` on 22. Every call answers 204.
  - A bad event type gives 400. An unknown key gives 404.
- **The order:** `orders/create` and then `orders/paid` arrive for one order. It carries `_archway_rev_session` and three lines:
  - product 11: 2 × $20.00, less $5.00
  - product 22: $100
  - product 33: $9
- **The summary** (`GET /v1/admin/attribution/summary?days=30`):
  - `widgetViews 2`, `viewingSessions 1`, `interactingSessions 1`, `filterUses 1`
  - `interactionRate 1`, `influencedOrders 1`, `influencedConversionRate 1`
  - **`influencedRevenueCents 3500` USD**: only the line of product 11, which the shopper interacted with. Product 22 was only viewed and does not count. The order counts once, although it arrived twice.
  - `days=0` returns 400.
- **After the 7-day window:** an order placed 8 days later is not attributed.
- **Cross-origin access through the real Node server:** the `OPTIONS` preflight and the `POST` to `/v1/:pk/telemetry` get `access-control-allow-origin: *`, with `POST, OPTIONS`. The admin summary gets no wildcard origin.
- **Pixel forwarder** (`ARCHWAY_PIXEL_INGEST_URL` set, transport injected): both `checkout_block_viewed` and a review engagement event reach the ingest. With `REVIEWS_SHADOW_MODE=true`, nothing is sent.
- **MCP:** the `reviews_attribution_summary` tool is listed.

Honest reporting rules in the code:

- "Influenced" needs an interaction, not only a view, within 7 days before the order.
- Revenue counts only the interacted products' line items, in the currency's ISO 4217 minor units.
- Cancelled orders and orders in `customers/redact` are removed, and their day is recounted.
- An order older than 30 days, or dated in the future, is not attributed.
- Session counts are per-day session-days, so the conversion rate can only read low, never high.

## What changed

New files:

- `migrations/0038_w2b_ai_topics_and_attribution.sql`
- `src/domain/ai-topics.ts`, `src/domain/attribution.ts`
- `src/store/attribution.ts`
- `src/service/attribution.ts`, `src/service/pixel-forwarder.ts`
- `src/api/telemetry.ts`
- `apps/admin/src/studio/views/AttributionCard.tsx`
- the 9 test files above

Changed files:

- **Config and SQL:** `.env.example`, `scripts/grant-app-role.sql`
- **API:** `src/api/app.ts`, `src/api/mcp.ts`, `src/api/public-read.ts`, `src/api/qa-and-ai.ts`, `src/api/shopify-shell-bridge.ts`
- **Domain:** `src/domain/qa-and-ai.ts`
- **Runtime:** `src/runtime/config.ts`, `src/runtime/server.ts`
- **Service:** `src/service/ai-providers.ts`, `src/service/host-bridge.ts`, `src/service/order-webhook-payload.ts`, `src/service/public-reads.ts`, `src/service/qa-and-ai.ts`, `src/service/review-core.ts`, `src/service/worker-runner.ts`
- **Store:** `src/store/public.ts`, `src/store/qa-and-ai.ts`
- **Widget:** `packages/reviews-widgets/src/index.ts`
- **Studio:** `apps/admin/src/client.ts`, `apps/admin/src/studio/sample-data.ts`, `apps/admin/src/studio/views/OverviewView.tsx`
- **Existing tests updated** for the new behavior:
  - `apps/admin/test/admin-client-routes.test.ts`, `apps/admin/test/r5-setup-resource.test.tsx`, `apps/admin/test/sample-data.test.ts`
  - `test/api/r7-admin-client-contract.test.ts`, `test/domain/widgets-wave2.test.ts`
  - `test/service/security-hardening.test.ts`, `test/store/security-audit-hardening.test.ts`. Both now list `review_attributed_order` as append-only.

The ROI card is its own component, mounted in `OverviewView`. It does not touch `AnalyticsView` (open PR #66).

## Review

An opus review of the whole diff found no row-level security gaps, no cross-tenant leaks, no injection and no broken webhook paths. It found 2 high, 5 medium and 3 low defects. All 10 are fixed and tested:

- currency minor units
- the model choosing which complaints show
- non-positive topics first
- a per-tenant beacon limit
- cancelled orders
- old orders
- the bounded refresh query
- `customers/redact`
- erasure refresh state
- the shadow-mode log flood

## Not checked, or known limits

- **No widget bundle build or size check.** See Result. The widget code is typechecked and runs in 1267 domain tests under happy-dom.
- **No real browser and no real Shopify store.** The chips, beacons and the `/cart/update.js` write are tested only in happy-dom with fake fetch.
- **No `<archway-reviews>` custom element on this branch.** The chips render inside the widget section `[data-archway-reviews-widget]` and its hydrator. The Liquid theme block has no JS, so it has no chips.
- **The widget never sends `cartToken`.** Matching uses the `_archway_rev_session` cart attribute. The widget writes it once, on the first interaction (it can be turned off with `cartAttribution: false`).
- **The pixel forwarder sends no auth header.** The ingest endpoint may need one.
- **The Studio card keeps its own copy of the currency table**, because the domain file imports `node:crypto`. An admin test pins the copy to the server table.
- **A narrow refresh race.** A review change can be missed until the next change if its transaction commits with an `updated_at` older than the newest change a pass already saw.
- **The host bridge** `orders/cancelled` and `customers/redact` changes mirror the shell bridge ones but have no test of their own. The shell bridge path is tested.
