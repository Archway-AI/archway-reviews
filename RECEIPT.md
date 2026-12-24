# RECEIPT: Wave 2-D, Enterprise Syndication, Sampling and Free Tier

## Result

All three deliverables are built, tested and committed on
`feat/parity-w2d-enterprise-syndication-sampling`. All six verification commands pass at the code
HEAD. Nothing was pushed or merged.

- Base SHA: `2393c68` (branch start).
- Code HEAD, the last code commit before this receipt: `7c246d1`. The receipt is the next commit
  on top; see `git log`.
- Migration: `migrations/0040_w2d_sampling_and_syndication_sftp.sql`, number `0040` exactly. It is
  the only migration.

Commits, oldest first:

1. `0145fce` feat(db): add migration 0040 for sampling, sftp_direct and the free tier
2. `aa7eac4` feat(billing): add the Free tier with a five-tier comparison
3. `db41cda` feat(ftc): show the free product disclosure on every surface
4. `b2c6cf7` feat(syndication): add the sftp_direct transport and reach analytics
5. `8dfd6c8` fix(syndication): keep the host key pinning check browser-safe
6. `1535855` feat(sampling): add product sampling and seeding campaigns
7. `7c246d1` fix(sampling): keep addresses until the invite and scrub every tenant

## Verification (run at `7c246d1`)

| Command                 | Result                                                            |
| ----------------------- | ----------------------------------------------------------------- |
| `pnpm typecheck`        | pass (root and admin projects)                                    |
| `pnpm lint`             | pass. oxlint printed warnings only; Prettier: all files formatted |
| `pnpm boundaries:check` | pass (`boundaries ok`)                                            |
| `pnpm build:admin`      | pass (`✓ built`; the chunk size warning also appears at base)     |
| `pnpm test`             | pass: 3386 passed, 33 skipped, 0 failed, no type errors (exit 0)  |
| `pnpm test:admin`       | pass: 41 files, 1204 tests                                        |

At base, `pnpm test` had 1 failure: `test/service/security-hardening.test.ts` read
`process.env.TEST_DATABASE_URL`. CI sets that variable, but local runs do not. The test now falls back to a loopback
URL. It only parses config and never connects. The fix is in commit 1.

An Opus reviewer read the branch independently. It found no blocker and two retention bugs. Commit 7
fixes both:

- The 90-day scrub could erase an address before a late shipment's invite was sent.
- Sampling retention ran only for active tenants.

## Proof: FTC sampling disclosure (16 CFR 465.5)

- **Stamp.** `src/service/sampling.ts` `submitSample` writes every sampling-link review with
  `incentive: { kind: "free_product", disclosed: true }`. It also writes
  `verification: { status: "verified_reviewer", method: "signed_link" }` and `source: "sampling"`.
- **No rating gate.**
  - Nothing in sampling reads the rating.
  - `validateCampaignInput` rejects unknown keys, so a field such as `minRating` cannot exist.
  - The average rating is display-only.
  - Tests: `test/service/w2d-sampling.test.ts` stores a 1-star and a 5-star review, both stamped the
    same way. `test/domain/w2d-sampling.test.ts` and `test/service/w2d-sampling.test.ts` reject a
    rating gate.
- **Neutral disclosure text.** `samplingDisclosureProblem` refuses rating-gated text, text that
  asks for positive or 5-star reviews, and text that does not say the product was free.
- **Coupons never overwrite the stamp.**
  - `issueForReview` returns `free_product_review`.
  - The coupon SQL refuses `free_product` reviews.
- **Visible text on every surface.** The text "Received free product in exchange for an honest
  review" is defined in `src/domain/incentive-disclosure.ts` (`incentiveDisclosureLabel`). It
  renders in all of these:
  - Public read API, widgets package and theme block.
  - JSON-LD `reviewBody` prefix and HTML badge.
  - Google v2.4 content prefix.
  - Meta and TikTok `incentive_disclosure`.
  - PowerReviews XML `<disclosure>`.
  - Walmart, Target, Shop App and Google Seller Ratings `disclosures.disclosureText`.
  - Bazaarvoice `<IncentiveDisclosure>`.
  - Shop App sync.
  - Checkout CRO quotes and the checkout UI extension.

  The four `checkout_cro_top_quote_*` SQL functions now return the `incentive` object (0040
  section 5). Signatures and grants are unchanged. Test: `test/domain/w2d-free-product-disclosure.test.ts`
  covers every renderer, plus a database-backed read of a 2-star and a 5-star review. Coupon and
  plain reviews render byte-identical output.

## Proof: SFTP SSRF guard and host key pinning

- **Transport.** `src/service/sftp-transport.ts` runs `execFile("/usr/bin/sftp", args)` with no
  shell. The arguments pin these options:
  - `-F /dev/null`, `BatchMode=yes`, `StrictHostKeyChecking=yes`
  - `UserKnownHostsFile=<temp file>`, `GlobalKnownHostsFile=/dev/null`
  - `HostKeyAlias`, `CheckHostIP=no`, `HostKeyAlgorithms=<pinned type>`
  - `IdentitiesOnly=yes`, `IdentityAgent=none`
  - `PasswordAuthentication=no`, `KbdInteractiveAuthentication=no`
  - `ProxyCommand=none`, `ProxyJump=none`, `ControlMaster=no`, `ForwardAgent=no`

  The child gets only `PATH`. `test/service/sftp-transport.test.ts` asserts the exact vector.

- **Pinning, no TOFU.**
  - The temporary known_hosts file holds only the operator's host key line.
  - At input, `validateSyndicationTargetInput` requires `sftpHostKeySha256`. The SHA-256 of the
    key blob must equal it (`host_key_fingerprint_mismatch`), and the blob's type must match the
    declared type.
  - No code path learns a key from the server.
- **SSRF.**
  - At input, the host is refused if it is localhost, `*.internal`, or an IP literal in a loopback,
    RFC1918, link-local (169.254.169.254), CGNAT, ULA, multicast or unspecified range.
  - At send time, every resolved IP goes through `selectPinnedIp`, and the client connects to that
    pinned IP.
  - Tests: `test/domain/w2d-sftp-target-input.test.ts` covers the input checks.
    `test/service/w2d-sftp-delivery.test.ts` shows that a private DNS answer gives
    `ssrf_rejected:private_ip` and the adapter is never called.
- **Key custody.**
  - The private key is sealed with AES-256-GCM in the existing credential columns, and the test
    asserts ciphertext ≠ plaintext.
  - It is never returned by the view or written to logs.
  - Errors carry fixed codes only.
  - It is written 0600 to a 0700 temp dir that is always removed.
- **Shadow mode.** `REVIEWS_SHADOW_MODE=true` replaces DNS and the SFTP adapter with
  `createShadowSftpTransport`. It records host, path, size and hash, never the key or body.
- **Analytics.** `GET /v1/admin/syndication/analytics?days=N` returns per-partner delivery counts,
  success rate, reviews syndicated, removal batches delivered, last successful sync and feed pull
  counts. Studio shows them in the Catalog Feeds tab.

## Proof: billing backwards compatibility

- `PLAN_TIERS` is `free, starter, growth, scale, enterprise`.
- Starter, Growth, Scale and Enterprise are unchanged: $49, $149, $499 and custom, with the same
  limits and capabilities. `DEFAULT_SUBSCRIPTION` stays starter/trial.
- `test/domain/w2d-free-tier.test.ts` snapshots the paid tiers. Every existing billing and
  entitlement test passes.
- Free is $0, 100 review-request orders a month, and the Google feed. Display, storage, rich
  snippets and photo reviews were never gated.
- Choosing Free never calls the host. It is refused with `cancel_paid_subscription_first` while a
  paid host subscription is live.
- `BillingPanel.tsx` shows the five-tier comparison.

## Migration 0040 and data rules

- `sampling_campaign` and `sampling_recipient` have ENABLE and FORCE row level security, with
  tenant policies.
- Emails are AES-256-GCM ciphertext (`sampling_pii` key) plus a keyed HMAC.
- Retention:
  - The address is scrubbed 90 days after the last recipient event, and shipping restarts that
    clock.
  - The row is deleted at 365 days.
  - Retention runs for every tenant.
- Redaction:
  - `shop/redact` (`processTenantRedaction`) deletes both tables.
  - `customers/redact` deletes roster rows by email HMAC under every stored key id.
- `scripts/grant-app-role.sql` now refuses to grant if `reviews_app` is SUPERUSER or BYPASSRLS.
- Migration 0040 also adds:
  - `free` in the plan tier check
  - the `sampling` review source
  - `sftp_direct` with its pinned-host-key columns and an all-or-none check

## What is left, and what I did not check

- **Password SFTP auth is refused.** OpenSSH under the mandated `BatchMode=yes` cannot take a
  password. Only private keys are accepted.
- **The SFTP credential is pasted into the admin API, not given as a `$secretRef`.**
  `sftp_direct` targets are admin-API-only. config-v1 omits them from export and refuses to apply
  them.
- **Real OpenSSH was not exercised end to end.** The adapter ran against `/usr/bin/sftp` on a
  closed local port, and every option parsed. No real SFTP server was used, so pinning and upload
  are proven only through argument tests and a fake adapter.
- **Shared product-group reviews show "Incentivized review", not the exact free-product text.**
  `fetch_shared_product_reviews` returns a boolean in a `returns table`, and changing that needs a
  drop and recreate.
- **Sampling has no plan gate.** The brief did not ask for one.
- **The Studio UI was not checked in a browser.** No browser is installed here. Admin tests and the
  build pass.
- **Nothing was pushed, merged or deployed.**

## Files changed (77, plus this receipt)

New:

- Domain:
  - `src/domain/sampling.ts`
  - `src/domain/sampling-link.ts`
  - `src/domain/email-address.ts`
  - `src/domain/sha256.ts`
- Store, service and API:
  - `src/store/sampling.ts`
  - `src/service/sampling.ts`
  - `src/service/sftp-transport.ts`
  - `src/api/sampling.ts`
- Studio: `apps/admin/src/studio/views/catalog/SamplingTab.tsx`
- Migration: `migrations/0040_w2d_sampling_and_syndication_sftp.sql`

Changed:

- API: `src/api/{app,mcp,retail-syndication,shopify-shell-bridge}.ts`
- Domain:
  - `src/domain/{billing,checkout-cro,config-v1,email,google-feed,incentive-disclosure,incentives,keyring}.ts`
  - `src/domain/{retail-syndication-delivery,retail-syndication-input,rich-snippets,syndication-feed}.ts`
- Runtime: `src/runtime/server.ts`
- Service:
  - `src/service/{config-limits,config-v1,google-feed,host-bridge,incentives,public-reads}.ts`
  - `src/service/{retail-syndication-delivery,review-core,shadow-fence,shop-app-sync}.ts`
  - `src/service/{syndication-feed,webhooks-and-billing,worker-runner}.ts`
- Store: `src/store/{config-v1,decided-reviews,incentives,public}.ts`
- Studio:
  - `apps/admin/src/{client.ts,studio/routes.ts,studio/sample-data.ts}`
  - `apps/admin/src/studio/views/{CatalogView.tsx,reviews/ReviewDrawer.tsx,settings/BillingPanel.tsx}`
- Storefront and checkout:
  - `extensions/checkout-ui-extension/src/CheckoutBlocks.ts`
  - `extensions/theme-app-extension/blocks/reviews.liquid`
  - `packages/reviews-widgets/src/index.ts`
- Script: `scripts/grant-app-role.sql`

Tests:

- New:
  - `test/domain/w2d-{free-product-disclosure,free-tier,sampling,sftp-target-input,sha256}.test.ts`
  - `test/service/{sftp-transport,w2d-sampling,w2d-sftp-delivery}.test.ts`
  - `test/api/w2d-sampling-{mcp,routes}.test.ts`
  - `test/support/sftp-host-key.ts`
  - `apps/admin/test/{billing-free-tier,w2d-sampling-tab,w2d-sftp-target-form}.test.tsx`
- Updated:
  - `test/api/r7-admin-client-contract.test.ts`
  - `test/domain/retail-syndication-delivery.test.ts`
  - `test/domain/webhooks-and-billing.test.ts`
  - `test/service/security-hardening.test.ts`
  - `apps/admin/test/{admin-client-routes,r3-syndication-client,sample-data}.test.ts`
  - `apps/admin/test/{r2-catalog-settings,r4-catalog-editors}.test.tsx`
