# Recover an unconfirmed decision outside the loaded queue

In Studio, leave **Needs review** open after a bulk operation. The receipt lists decisions the server confirmed, refused or left unconfirmed. An absent row can mean that another moderator made a decision or that the page changed.

1. Choose **Check review** beside an unconfirmed review that left the loaded page. Studio requests just that review. It shows the pending text, screening flags and any hold from the previous app. Star ratings stay hidden.
2. Compare the decision with the current review. **Escape** or **Cancel** leaves the review unchanged. If the review changed or no longer awaits a text decision, check **All reviews**. If the connection failed, close the dialog and try the check again.
3. Choose **Retry publishing this review** or **Retry rejecting this review** only when the original action is still appropriate. A rejection keeps its original reason. Only this review is submitted. Other unconfirmed rows and their selection stay available.

Studio keeps the receipt in the current store's open queue. Reloading, switching stores, leaving the queue, dismissing the receipt or submitting another batch can end this recovery path. It does not search all pages, create a saved operation, undo publication or send a private response.

## What limits a retry

Studio uses the existing moderation item read. The identifier and pending revision must match the original receipt. Text that is already published and awaiting media review cannot be resubmitted. A changed queue fetch, a late response after cancellation or an unverified store cannot enable the old dialog. The existing bulk decision endpoint checks the original command ID and expected revision again when the operator confirms. This guards the interval between reading and deciding.

The check runs on demand. While a read is in flight the receipt cannot start a second lookup. Recovery needs no bulk scan, new worker, database migration or Rust process.

## Reproduce the local checks

Run in the repository's pinned toolchain with Playwright Core and its Chromium available on the Node module path. Set `REVIEWS_SCREENSHOTS` to an existing private directory to retain images.

```sh
pnpm test:admin --maxWorkers=1 test/w0d-queue-bulk.test.tsx
node scripts/check-offpage-moderation.mjs
```

The browser check uses the real Studio shell, design system and queue with a synthetic in-memory client. It blocks requests other than loopback GETs. Each run simulates a lost publish response, drops the first row, opens and cancels with Escape, verifies focus returns, then opens again and confirms by keyboard. It checks the exact replay payload and the remaining receipt. Component tests also exercise reject, missing and changed items, media-only rows, mismatched reads, connection loss, late responses and cancellation.

On 2026-12-26 Chromium passed all 24 combinations of the standalone and embedded Studio shells, 1440, 390 and 320 CSS pixels, light and dark mode, and one or 50 selected rows. Each case made zero speculative lookups, one lookup per open and one single-item replay. Dark mode used each shell's own keyboard control.

| Shell      | Selected | Dialog opens |   p50 |    p95 |    p99 |
| ---------- | -------: | -----------: | ----: | -----: | -----: |
| Standalone |        1 |           12 | 45 ms | 241 ms | 241 ms |
| Standalone |       50 |           12 | 75 ms | 273 ms | 273 ms |
| Embedded   |        1 |           12 | 54 ms | 217 ms | 217 ms |
| Embedded   |       50 |           12 | 93 ms | 200 ms | 200 ms |

Times measure Playwright focus and Enter through the visible retry button. Each row pools two opens per viewport and theme using nearest-rank percentiles. Both tail estimates are the maximum of 12 observations. An earlier standalone run on the same feature gave p50 values of 28 and 53 ms, with maxima of 52 and 136 ms. The shared machine and small samples make these timings unsuitable as release thresholds. Live host latency, concurrent production decisions and licensed competitor parity remain unverified.
