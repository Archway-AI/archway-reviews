# Wave 2-C receipt: Ecosystem Integrations

## Result

Wave 2-C is built, tested and committed on `feat/parity-w2c-ecosystem-integrations`.
Nothing was pushed or merged.

- Implementation HEAD: `28c9979b0bc20054523ef44a0d7641bad465f489`
- Base: `02aca3a` (Wave 0 integrated). This receipt is committed after HEAD, in its own commit.
- Migration: `migrations/0039_w2c_ecosystem_integrations.sql`, with that number.
- All six checks in the verification bar pass (see "Checks").

## What was built

**Klaviyo profile and event sync** (`src/service/klaviyo-sync.ts`):

- Sends three metrics: "Submitted Product Review", "Published Product Review" and "Submitted Product Question".
- Each event carries the product ID, verified status, media flag, incentive disclosure and the review's attributes, used as the custom buyer attributes.
- On publish, it upserts profile attributes through `POST /api/profile-import/`.
- The buyer address is resolved at send time from sealed order data, and suppressed addresses are skipped.
- Events never carry a rating, title or body.

**Helpdesk routing** (`src/service/helpdesk-routing.ts`):

- Connectors: `archway_helpdesk`, `gorgias` and `zendesk`, each with `triggerOn` set to `all_published`, `low_rating_published` or `new_question`.
- A ticket carries the order ID, product ID, an excerpt, a Studio reply link and the FTC reminder "Do not offer incentives to alter or remove reviews".
- Deliveries are logged durably and retried with backoff.
- Erasure stops queued tickets and wipes their payload.

**Shopify Flow actions:**

- Built in `extensions/flow-actions/`, `src/api/shopify-flow-actions.ts` and `src/service/shopify-flow-actions.ts`, and registered in `shopify.app.toml`.
- Three actions: `send-review-request`, `issue-review-incentive` and `refresh-ai-summary`.
- The handler checks the HMAC before parsing. It resolves the tenant only from an installed shop, and each `action_run_id` runs once.

**Loyalty points** (`src/service/loyalty-incentives.ts`, plus the incentive domain, store and service):

- New `reward_type` `loyalty_points`.
- The award is an HMAC-signed webhook to the merchant's endpoint. The provider label can be LoyaltyLion, Smile, Yotpo Loyalty, Archway Loyalty or a custom endpoint.
- `incentive.kind: "points"` works end to end: automatic issuance, the FTC disclosure badge and the erasure audit.

**Delivery engine** (`src/service/integration-delivery.ts`, `src/store/ecosystem-integrations.ts`):

- One queue serves all integration kinds.
- Connector credentials are sealed with AES-256-GCM, under the new key purpose `integration_credential`.

**Config-as-Code:**

- `archway.reviews.config.v1` gains a person-only `ecosystem_integrations` section.
- Credentials appear only as `$secretRef` pointers.
- `incentive_program` accepts `loyalty_points`.
- The schema, agent pack and evals are updated.

**Studio** (`apps/admin/src/studio/views/settings/IntegrationsPanel.tsx`):

- `@archwayai/ui` cards for Klaviyo, the helpdesks, Loyalty and Flow actions.
- Each card has a write-only credential field, a live connection test and a delivery log.

**Runtime** (`src/runtime/server.ts`, `src/api/app.ts`):

- The service is wired into the server, both HTTP routes and the worker.
- `STUDIO_BASE_URL` (in `.env.example`) sets the ticket reply link.

**Grants and redaction:**

- `scripts/grant-app-role.sql` now documents the three new tables. They keep delete on purpose.
- `shop/redact` deletes all integration data through `deleteTenantIntegrations`.

## Commits

```
28c9979 feat(runtime): wire ecosystem integrations and Flow actions into the server
7b1f895 feat(studio): add the Integrations panel for Klaviyo, helpdesk, loyalty and Flow
49019d0 feat(flow): add HMAC-verified Shopify Flow actions
32672c7 feat(config): carry ecosystem integrations and loyalty points in config v1
29b1fd4 feat(incentives): add the loyalty points reward type
24cb043 feat(integrations): deliver Klaviyo events and helpdesk tickets through a durable queue
7def55e feat(integrations): add the W2-C data shape, migration 0039 and routing plan
```

## Migration 0039

The migration creates three tables:

- `integration_connector`: one row per tenant and kind. It holds a sealed credential or a secret reference. A CHECK keeps the ciphertext and the key ID together.
- `integration_delivery`: the durable queue and log. Status is `pending`, `delivered`, `skipped` or `dead_letter`. A sealed subject email is allowed only while a row is `pending`, enforced by a CHECK.
- `shopify_flow_action_run`: one row per Flow run. Status is `running`, `completed`, `accepted` or `rejected`.

All three tables use FORCE ROW LEVEL SECURITY with tenant policies.

The migration also re-adds named `reward_type` checks on `incentive_program` and `incentive_issuance`. These checks include `loyalty_points`, with a value from 1 to 1,000,000 and no currency.

## Changed files

71 files changed: 9,865 insertions and 135 deletions since `02aca3a`. `git diff --stat 02aca3a..28c9979` lists them.

New source files:

- `migrations/0039_w2c_ecosystem_integrations.sql`
- `src/domain/ecosystem-integrations.ts`
- `src/store/ecosystem-integrations.ts`
- `src/service/integration-delivery.ts`
- `src/service/integration-handlers.ts`
- `src/service/klaviyo-sync.ts`
- `src/service/helpdesk-routing.ts`
- `src/service/loyalty-incentives.ts`
- `src/service/shopify-flow-actions.ts`
- `src/api/ecosystem-integrations.ts`
- `src/api/shopify-flow-actions.ts`
- `extensions/flow-actions/shopify.extension.toml`
- `apps/admin/src/integrations.ts`

Changed source files:

- Runtime and API: `server.ts`, `app.ts`, `runtime/config.ts`.
- Services: `review-core.ts`, `worker-runner.ts`, `pinned-https.ts`, `shadow-fence.ts`, `qa-and-ai.ts`, `incentives.ts`, `config-v1.ts`, `config-limits.ts`.
- Domain: `incentive-program.ts`, `incentives.ts`, `config-v1.ts`, `keyring.ts`.
- Store: `incentives.ts`, `qa-and-ai.ts`.
- Other: the config schema, the agent pack, `shopify.app.toml`, `.env.example`, `scripts/grant-app-role.sql`.
- Studio: `client.ts`, `index.tsx`, `sample-data.ts`, `CollectView.tsx`, `ReviewDrawer.tsx`, `IntegrationsPanel.tsx`.

New test files: 16 server tests and 5 Studio tests, all named `w2c-*`.

## Checks

Each check was run on the final tree before the last commit.

| Check                   | Result                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm typecheck`        | pass (server and admin)                                                                                                                                      |
| `pnpm lint`             | pass: no errors; Prettier clean. 21 oxlint warnings remain, all `consistent-function-scoping` or `no-shadow` in test files. 6 of them are in new W2-C tests. |
| `pnpm boundaries:check` | `boundaries ok`                                                                                                                                              |
| `pnpm build:admin`      | built in 6.08 s (the existing warning about chunks over 500 kB remains)                                                                                      |
| `pnpm test`             | `Test Files 194 passed (194)`, `Tests 3586 passed, 33 skipped (3619)`, 233.5 s                                                                               |
| `pnpm test:admin`       | `Test Files 49 passed (49)`, `Tests 1324 passed (1324)`                                                                                                      |

## Proof: helpdesk routing never gates publication

- **Domain routing** (`test/domain/w2c-ecosystem-integrations.test.ts`):
  - "never routes a submitted, unpublished review to any helpdesk"
  - "routes low-rating tickets only for published reviews at or below the threshold"
  - "plans the same deliveries for a 1-star and a 5-star published review, apart from low-rating tickets"
- **Engine** (`test/service/w2c-integration-delivery.test.ts`, under "FTC non-gating"):
  - "plans no helpdesk row for a submitted review".
  - "publishes while a helpdesk send hangs, and a failing send leaves the review published". The review publishes while the helpdesk transport never answers.
  - "review-core imports no integration sender". `review-core.ts` has no path to a sender.
- **Wiring:**
  - `server.ts` queues integration work only inside `onReviewEvent` and `onQaEvent`, which run after the commit.
  - The call is `void ... .catch(...)`: never awaited, and errors are only logged.
  - A send also re-checks that the review is still published. An unpublished review is skipped as `not_published`.

## Proof: loyalty points are rating-blind

In `test/service/w2c-loyalty-incentives.test.ts`:

- "awards the same points to a 1-star and a 5-star review, discloses them and queues one award". The review is stamped `{ kind: "points", disclosed: true }`.
- "prepares a signed award POST that a receiver can verify and that carries no review content".
- "erasure audit: the points issuance ends erased with erased_at, and its award is skipped".
- The points path never reads the rating.

Review events never plan a loyalty delivery: see "never plans loyalty deliveries from review events: points come from incentive issuance".

## Proof: SSRF guard, retry queue and shadow fence

- **SSRF guard.** Every integration call goes through `send()` in `integration-delivery.ts`:
  - `validateHttpsMediaUrl` checks the URL.
  - `resolveHostIps` and `selectPinnedIp` pick a public IP.
  - The transport then connects to that pinned IP.
  - Test: "refuses a private DNS answer before the transport is called" (it ends `dead_letter` with `ssrf_rejected:private_ip`).
  - Endpoint settings also refuse private hosts and hosts outside the vendor's domain, in the domain tests.
- **Retry queue:**
  - "retries a 503 with backoff and dead-letters a 401 at once".
  - "retries a DNS failure with backoff instead of dead-lettering it".
  - Claims are leased, and an outcome is written only while the lease still holds.
- **Shadow fence:**
  - When `REVIEWS_SHADOW_MODE=true`, the service swaps in the recording transport and fixed DNS answers, for both the worker and the connection test.
  - Test: "records in shadow mode and never calls the real transport".
  - The shadow record keeps only the origin and path, never the query string. Test: "drops the query string from the recorded URL".
  - In shadow mode the Flow `refresh-ai-summary` action gets no model provider, so it answers `ai_provider_unavailable`.
- **Credentials:**
  - A credential is sealed on save and is never returned.
  - The contract test checks that the save response does not contain the credential.
  - Test: "never writes a plaintext credential to the delivery log".

## Review

An independent review covered the whole diff against the seven invariants. It found no blocker. I fixed these findings:

- A transient DNS failure dead-lettered a delivery. It is now retried with backoff.
- A Flow run that crashed after its claim replayed as success forever. A claim is now `running` until it finishes. A replay of a fresh `running` row answers 503 with `retry-after: 30`, and a claim older than 5 minutes is reclaimed and run again.
- `refresh-ai-summary` could call the live model in shadow mode. It cannot now.
- The shadow record stored the full endpoint URL. It now drops the query string.
- Review erasure stopped integration rows only at finalize. It now stops them in the first erase step too.

## Known limits and deviations

- **Custom buyer attributes.** The base is Wave 0, so the Wave 1-C `profile_attribute` data does not exist here. Klaviyo uses the review's `review_attribute` rows instead.
- **`$secretRef` is not resolved at runtime.**
  - Config import keeps the pointer, and Studio-entered credentials are sealed.
  - I did not wire a general `env:` resolver. It would let a lead send any server environment variable to an endpoint they control, for example through Gorgias Basic auth.
  - Outbound webhooks and retail syndication have the same gap today.
- **Omitted `credential_ref` clears the credential.** In a config import, an omitted `credential_ref` clears the stored credential, because the config is declarative. Export writes `custody:integrations/<kind>`, so an export and re-import round trip keeps it.
- **Flow can pay out at publish time.** `issue-review-incentive` can be wired by a merchant to the existing `review-published` Flow trigger. This is the same reach as the existing manual "issue incentive" button: the reward amount stays rating-blind, but a merchant chooses when it runs.
- **Question tickets carry no asker email.** The address is sealed only for Klaviyo rows.
- **Loyalty awards are not reversed on erasure.** Erasure marks the issuance erased and skips a queued award. An award already delivered is not revoked at the provider.
- **One webhook shape for all loyalty providers.** It is a single signed webhook, not each vendor's native API.
- **Unverified vendor request shapes.** The Gorgias request shape and the Shopify Flow request format follow public documentation, but I did not test them against the live services.
- **The Studio reply link opens the reviews tab.** It does not yet open the review drawer from `?review=`.
- **Small races remain:**
  - A send already in flight when erasure or uninstall happens can still complete.
  - A question erased right after submission can briefly hold a sealed address in a queued row, until the next dispatch clears it.

## Not checked

- No live call to Klaviyo, Gorgias, Zendesk, any loyalty provider or Shopify Flow. All tests use injected transports.
- The Studio panel was tested in jsdom, not in a browser.
- `shopify app deploy` was not run for the Flow extension.
