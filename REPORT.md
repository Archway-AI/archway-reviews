# REPORT: Wave 1 integration and gate fixes (`parity/wave1-integrated`)

## Result

The branch is built and every gate fix in the brief is in. All seven §7 checks pass with 0 test failures. `RECEIPT.md` has the exact commands and counts. Nothing is pushed or merged. `main` is untouched.

- Backend: 212 test files, 4,096 tests passed, 33 skipped (skipped before this work too), 0 failed.
- Studio: 49 files, 1,332 tests passed, 0 failed.
- Storefront script: 24,775 gzip bytes against the 25,000 limit. The dist copy and the theme asset are byte-identical.

## What I did

### Merges

I merged five branches onto `parity/wave0-integrated`, all with `--no-ff`, in the brief's order:

1. `fix/decided-reviews-500-perf` (0033);
2. W1-B (0034);
3. W1-C (0035);
4. W1-D (0036);
5. W1-A.

The real W1-D branch is `feat/parity-w1d-sms-qr-widget-builder`. The brief calls it `feat/parity-w1d-sms-qr-builder`.

Merge decisions:

- The W1-D widget theme reaches the storefront in one place: `config.theme` on the public page. I removed W1-D's separate `widgetTheme()` read and its cache.
- The Liquid blocks keep the wave0 nil-safety, the `request.design_mode` handling and the W1-D theme tokens. The W1-D CSS is scoped under `.archway-reviews-section`.
- The Studio proxy allows PATCH only for one answer, one reply or one custom question.

### Gate fixes

Each item has tests, and the lane agents checked that most of the new tests fail without their fix.

- **Hotfix:** the perf test allows a 250 ms median and runs EXPLAIN as `reviews_app` with `app.tenant_id` set. Without `set_config`, 17 tests fail, so the check is real.
- **§2 W1-A:**
  - `safeUrl` allows https and same-origin paths only. `blob:` exists only in the showcase build.
  - All six blocks: default-true settings use `!= false`; `media-only` is emitted only when true; design mode keeps the block visible; `font_family` is sanitized; carousel `per_view` max is 4.
  - Q&A form: guards against a double submit, omits a blank name or email, requires at least 8 characters, dates questions from `submittedAt`.
  - The default heading is "Customer reviews". The showcase uses one column at 420px and below.
  - There is a new `floating-tab.liquid` block.
- **§3 M1 to M11:** the widget client now uses the real wire names and shapes. M8 adds custom questions to the hosted form. M10 adds `customAnswers` on the on-site submit, a signed upload token and the media route. M11 adds CORS for the new POST routes. The lookahead keeps `/v1/admin/*` from ever getting ACAO `*`.
- **§4 W1-B:**
  - Votes and reports lock the tenant first.
  - The 100-id cap applies before dedupe.
  - The revision join is deferred when there is no search.
  - The feed uses `storeCacheTag`.
  - Write limiters answer 503 with `Retry-After` and use the app clock.
  - The feed returns `summary` and `config`.
- **§5 W1-C:**
  - Answer submission needs an active tenant and a pending or published review.
  - One attribute rule now serves custom answers, the admin PUT and the Studio editor. It allows hyphenated keys and multi-choice values.
- **§6 W1-D:**
  - Twilio events are bound to the tenant's own numbers, else 403.
  - The SMS paths lock the tenant lifecycle; an inactive tenant gets no reminder and its phone is cleared.
  - Dispatch locks the order row.
  - Unknown `sms` and `theme` keys are refused before renaming.
  - QR refuses dot segments and a bad `p`.
  - `phone_hmac` has a hex check.
  - Copy checks strip format characters.
  - `--ar-*` names use an exact allowlist.
- **End-to-end test:** `test/runtime/w1-client-e2e.test.ts` drives the real widget client against the real server over HTTP.

## Decisions for you

1. **Bundle headroom is small.** It is 225 bytes under the limit. Any new storefront feature will likely go over. The cheapest cut is the client-side JSON-LD on `<archway-reviews jsonld>`, worth about 635 gzip bytes or more. The theme block never uses it, because Liquid prints the JSON-LD. Headless storefronts might use it, so I kept it. The other option is to load the write-review and Q&A code as a separate file.
2. **On-site submit without `customAnswers` skips the answer check.** Older widgets and API callers keep working when a merchant adds a required question. But a caller can leave out a required answer. The hosted form always sends answers, so it enforces them.
3. **The upload token key** is derived from the `collection_link` key with its own label. A token of one kind cannot pass as the other. A dedicated keyring purpose would be cleaner. That needs a change to `keyring.ts`.
4. **Collection-link uploads for an inactive tenant** now get 409. Before, they were accepted. The shared upload code now locks the tenant first.
5. **A hosted-form submit refused for bad answers** still uses one of that link's 3 daily submits. Bad content already behaves this way.
6. **Stray file outside the lane.** The SMS agent created an empty file at `/srv/archway/homes/claude-archway-io/node_modules/.never-used`. That is outside this lane's folder, so I cannot delete it. Please delete it, and that `node_modules` folder too if it was not there before.

## What I did not check

- No Liquid engine is installed. The six blocks are not rendered. The tests pin the Liquid source text only.
- No real browser is available. I did not check the showcase at 390px in a browser. The test checks the CSS that sets the layout, using happy-dom.
- The widgets do not apply `config.theme` from the API on the client. The Liquid blocks apply the theme on the server.
- I did not measure the cost of the new feed summary query on a large shop.
- I did not test video upload, or a 413, on the new on-site media route. It reuses the collection-link upload code, which has those tests.
- I did not queue a widget metafield refresh when custom answers change. The brief marked it optional.

## Known gaps left as they are

- The custom-question `remove` has no tenant-active check. That was outside the brief.
- `apps/admin/src/studio/sample-data.ts` keeps its own copy of the custom-question key pattern.
- An SMS can still go out when the tenant becomes inactive after the send is claimed and before the provider replies. A transaction cannot stay open across that call. After the call, the tenant gets no reminder and no suppression row, and its phone is cleared.
- If a merchant turns on both the app embed's floating tab and the new floating-tab block, two tabs show. The block's comment warns about this.
- The "Reviews" link text in `reviews.liquid` is English only.
