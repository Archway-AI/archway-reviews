# RECEIPT: Wave 1-D (SMS, QR codes, widget theme)

- Branch: `feat/parity-w1d-sms-qr-widget-builder`
- Base: `5719a72f40529dd2ef93ffb32a95c9efebbc972d`
- Feature HEAD: `3b75205bf391c5935ea39c4b2c9528d7e3741378`. This receipt and REPORT.md sit in one docs commit on top of it.
- Migration: `migrations/0036_w1d_sms_suppression_and_qr.sql` (number 0036, as reserved). QR codes need no table, so the file holds only the SMS schema.
- Not pushed and not merged.

## Commits

| SHA       | Commit                                                                      |
| --------- | --------------------------------------------------------------------------- |
| `06f6426` | test(security): run the runtime config check without TEST_DATABASE_URL      |
| `db22c7d` | feat(config): add widgets.theme and requestPolicy.sms to the reviews config |
| `7c0f91c` | feat(qr): printable review QR codes for packaging and in store              |
| `21de976` | feat(widgets): visual theme customizer synced to storefronts                |
| `3b75205` | feat(sms): TCPA-safe SMS review requests and reminders                      |

`06f6426` fixes a failure the base already had. That test read `TEST_DATABASE_URL`, which only CI sets. Locally the test setup starts its own Postgres, so the variable was undefined and the test failed.

## Verification bar, run at the feature HEAD tree

| Command                 | Result                                                  |
| ----------------------- | ------------------------------------------------------- |
| `pnpm typecheck`        | pass, no errors (root and admin)                        |
| `pnpm lint`             | pass. 2 warnings in untouched files, both from the base |
| `pnpm boundaries:check` | `boundaries ok`                                         |
| `pnpm build:admin`      | built. A chunk-size warning was already there at base   |
| `pnpm test`             | 177 files, 3542 passed, 33 skipped, 0 failed            |
| `pnpm test:admin`       | 41 files, 1213 passed, 0 failed                         |

Base for comparison: `pnpm test` gave 166 files, 3249 passed, 1 failed (the environment failure above).

Only the final tree was verified. The intermediate commits were not checked one by one.

## TCPA proof (tests that pass)

- Explicit SMS consent: `test/service/sms-requests.test.ts` "never texts without explicit SMS consent, even under existing_customer_optout". A consent withdrawal through `customers_marketing_consent/update` is covered in `test/service/requests-and-host.test.ts`.
- Quiet hours defer the text and never drop it: "defers a text due at 22:00 in the store zone until 09:00 in Honolulu, the last US zone". For +1 numbers the window must hold in the store zone and in every US zone. Windows start 18:00–21:00 and end 08:00–10:00. `test/domain/sms.test.ts` proves a shared send window of at least 2 hours across US zones in winter, in summer and on both DST change days.
- STOP: `test/runtime/sms-twilio-webhook.test.ts` "suppresses the sender of a STOP at once and blocks a later text", and "records delivery status by message id, and suppresses on error 21610". The webhook checks X-Twilio-Signature over APP_BASE_URL. A bad signature gets 403.
- Suppression keeps only a keyed HMAC-SHA256 of the E.164 number: "never texts a suppressed phone".
- At most once: "never resends after a crashed attempt left a dispatching row", and "texts one phone once per dedup window across orders".
- Rating-blind: `test/domain/sms.test.ts` "reads no rating, sentiment or review content". SMS copy goes through the same rating-gated-wording lint as email copy.
- Phone retention: the phone is stored encrypted, and only with consent. It is cleared when the flow ends, on cancel, by the retention sweep and on customer redact. Tests: "…then drops the phone", "never brings back a phone the flow cleared…", "drops the phone when the order is cancelled", "drops stale phones in the recipient retention sweep…", and `test/service/redaction-completeness.test.ts`.
- FORCE RLS: "forces row level security on both SMS tables and hides other tenants' rows from reviews_app". shop/redact empties both tables (redaction-completeness).
- Shared Twilio account: "never sends from a number bound to another tenant of the shared Twilio account", enforced by `TWILIO_SENDER_BINDINGS_JSON`.
- Shadow mode: "in Shadow Mode records a redacted text and never calls Twilio".

## QR proof

- The encoder was checked against an independent encoder, segno 1.6.6, run once outside the repo. Our matrices match segno module for module in all 38 cases across versions 1–10. That covers data, Reed-Solomon, interleaving, placement, and format and version info. Four cases (v1, v4, v7, v10) are pinned in `test/domain/qr-golden.test.ts`.
- segno pads a whole zero byte when the bit stream is already byte-aligned; ISO/IEC 18004 7.4.10 does not. That one line was patched to the ISO rule for the comparison.
- Mask choice differs from segno in 18 of 38 cases. Implementations read the N3 penalty rule differently at the symbol edge. Every mask is a valid encoding, and decoders read the mask from the format bits.
- No camera or decoder scan was done. No QR decoder exists on this machine.
- Redirect safety: `test/api/qr.test.ts` covers the open-redirect refusal and every bad-path class (`//evil.com`, `/\evil.com`, `https://evil.com`, `/a?b`, `/a#b`, encoded slashes). The redirect keeps only utm parameters. The admin routes need a signed-in person.

## Config-as-Code round trip

- `test/domain/widget-theme.test.ts` "round-trips profile -> config v1 -> profile", and the same test name in `test/domain/sms-settings.test.ts`. A profile with `widgets.theme` and `requestPolicy.sms` goes to a v1 document, validates, and comes back deep-equal.
- A profile without them keeps the same `profileSha256`, and its v1 document has no `theme` or `sms` keys. Existing configs are unchanged.
- "publishes matching JSON schemas for both documents": the camelCase profile schema and the snake_case config schema list the same keys. `schemas/reviews-config.v1.schema.json` equals `getReviewsConfigJsonSchema()` (test/domain/config-v1.test.ts).
- "publishes the quiet-hours range the parser enforces".
- No raw secret is in config. Twilio credentials and sender bindings come from env (`SMS_PROVIDER`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SENDER_BINDINGS_JSON`).

## Changed files (65, +9010 −191 from base)

Domain: `src/domain/{qr,qr-link,sms,sms-settings,widget-theme,config-v1,reviews-profile,email-template}.ts`.
Store: `src/store/{sms,requests,outbox}.ts`.
Service: `src/service/{sms-requests,sms-providers,sms-inbound,requests,public-reads,config-v1,review-core,host-bridge,order-webhook-payload}.ts`.
API and runtime: `src/api/{qr,app,public-read,webhooks}.ts`, `src/runtime/{config,server}.ts`.
Storefront: `extensions/theme-app-extension/blocks/{reviews,reviews-core}.liquid`, `packages/reviews-widgets/src/index.ts`.
Studio: `apps/admin/src/client.ts`, `apps/admin/src/studio/{routes,sample-data}.ts`, `apps/admin/src/studio/views/{CollectView,WidgetsView,profile-edit}.tsx`, `apps/admin/src/studio/views/widget-theme-labels.ts`.
Schema, SQL and config: `migrations/0036_w1d_sms_suppression_and_qr.sql`, `scripts/grant-app-role.sql`, `schemas/reviews-{config,profile}.v1.schema.json`, `shopify.app.toml`, `.env.example`, `DESIGN.md`.
Tests: 12 new test files and 8 updated ones. The exact list is in `git diff --stat 5719a72..3b75205`.
