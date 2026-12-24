# REPORT: Wave 1-D lane

## Result

All three deliverables are built and committed on `feat/parity-w1d-sms-qr-widget-builder`. The feature HEAD is `3b75205`. All six checks in the verification bar pass. Nothing is pushed or merged. RECEIPT.md has the commands, counts and proofs.

- SMS review requests and reminders follow TCPA and FTC 16 CFR 465. There are four providers: capture, Twilio, Campaigns and shadow sink. Migration 0036 adds the SMS tables.
- QR codes: a zero-dependency SVG encoder, admin endpoints, a public short link, and a QR codes tab in Studio.
- Widget theme: a visual customizer in Studio. The theme reaches the public API, the Shopify metafield, the theme app blocks and the reviews-widgets package.

## What I checked

- The full bar: typecheck, lint, boundaries, admin build, `pnpm test` (3542 passed) and `pnpm test:admin` (1213 passed).
- An independent review read the SMS, QR and theme code. It found 13 issues. I fixed 10, each with a test, and accepted 3 (listed below).
- I checked the QR encoder against segno 1.6.6, an outside encoder. Every matrix matches module for module at the same mask.

## What failed along the way

- One base test failed because it needed `TEST_DATABASE_URL`. It is fixed in its own commit.
- Our first QR comparison looked like a mismatch. The cause was a segno padding quirk, not our encoder.
- A Liquid edit turned the JSON-LD `<` escape into a no-op. It is restored.

## Known limits (accepted, not fixed)

- After a theme change, headless storefronts can show the old theme for up to about 6 minutes: a 60 s in-memory cache plus a 300 s CDN cache. Removing that lag would mean adding the theme to the one-statement SQL function from migration 0026.
- A retryable Twilio failure (429 or 5xx) is not retried. Sends are at most once on purpose.
- `host.storefrontBaseUrl` can be any https origin. It is a merchant-approved config value, and QR redirects go only there.
- For +1 numbers outside the seven US zones (Puerto Rico, Guam and other territories), and for non-US numbers, only the store zone is checked.
- If a store zone is far from the US (for example Europe/London) with a long quiet window, texts to US numbers may never find a time. They exit as `quiet_hours` and are not sent. Nothing warns the merchant at save time.
- Product QR codes land on the product page only when the merchant gives its path. The codebase has no stored product handle. Without a path, the code lands on the storefront home page.
- The Campaigns SMS endpoint path and payload are assumed from the Campaigns mail provider. No real contract was checked.

## What I did not check

- No real Twilio or Campaigns call. All provider tests use mocked transport.
- No scan with a phone camera, and no QR decoder run. None exists on this machine.
- No Liquid render on a real Shopify store, and no Studio view in a browser.
- Studio has no screen for SMS settings yet. SMS is configured through Plan and Apply of the profile, or through config as code.

## Leftovers outside the repo

- Throwaway scripts sit in `/tmp/w1d-qrcheck`, `/tmp/w1d-segno-pkg` and `/tmp/w1d-split`.
- A sub-agent left a scratch file at `~/.tmp/claude-22104/debug-bindings.test.ts`. It is safe to delete.
