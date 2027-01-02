# Recover an unconfirmed decision outside the loaded queue

In Studio, leave **Needs review** open after a bulk operation. The receipt lists decisions the server confirmed, refused or left unconfirmed. An absent row can mean that another moderator made a decision or that the page changed.

Before retrying, choose **Find receipt**. A matching [decision history](bulk-audit.md) shows what the server recorded, including any reversal. Closing that history updates just the matching receipt without a second write. If the result is still unconfirmed, use the following steps.

1. Choose **Check review** beside an unconfirmed review that left the loaded page. Studio requests just that review. It shows the pending text, screening flags and any hold from the previous app. Star ratings stay hidden.
2. If a photo or video awaits approval, choose **Review attachments in queue**. Studio highlights the review in the full queue so you can preview its attachments. The recovery dialog cannot publish it.
3. Compare the decision with the current review. **Escape** or **Cancel** leaves the review unchanged. If the review changed or no longer awaits a text decision, check **All reviews**. If the connection failed, close the dialog and try the check again.
4. Choose **Retry publishing this review** or **Retry rejecting this review** only when the original action is still appropriate. A rejection keeps its original reason. Only this review is submitted. Other unconfirmed rows and their selection stay available.

Studio keeps the receipt in the current store's open queue. Reloading, switching stores, leaving the queue, dismissing the receipt or submitting another batch can end this recovery path. It does not search all pages, create a saved operation, undo publication or send a private response.

## What limits a retry

Studio uses the existing moderation item read. The identifier and pending revision must match the original receipt. Text that is already published and awaiting media review cannot be resubmitted. A changed queue fetch, a late response after cancellation or an unverified store cannot enable the old dialog. The existing bulk decision endpoint checks the original command ID and expected revision again when the operator confirms. This guards the interval between reading and deciding.

A publication retry outside the loaded page sends `requireNoPendingMedia: true` for one item. The server rejects the option for other actions and batches. A completed command returns its existing decision before any new media check. For a new decision, the server checks pending media while holding the same tenant and review row lock as collection uploads and picture imports. If an attachment arrived first, `pending_media` leaves the review unchanged. Studio offers the full queue from the receipt. A successful guarded retry skips the media update. Ordinary moderation commands retain their previous behavior.

Each open starts one item read. Closing the dialog aborts the request and invalidates its response, so an interrupted check cannot block a later one. Recovery needs no bulk scan, new worker, database migration or Rust process.

## Reproduce the local checks

Use the repository's disposable PostgreSQL 18 test environment for the first command. Run in the repository's pinned toolchain with Playwright Core and its Chromium available on the Node module path. Set `REVIEWS_SCREENSHOTS` to an existing private directory to retain images.

```sh
pnpm test --maxWorkers=1 test/service/w0d-bulk-moderation.test.ts test/api/w0d-bulk-moderation-and-reply-edit.test.ts
pnpm test:admin --maxWorkers=1 test/w0d-queue-bulk.test.tsx test/w0d-admin-client.test.ts
node scripts/check-offpage-moderation.mjs
```

The concurrency test holds the review lock during a synthetic upload, observes the waiting retry in PostgreSQL, commits the attachment, and verifies that the refusal writes no decision. It then confirms normal moderation still works and a subsequent retry replays the original decision without exposing a later upload.

The browser check uses the real Studio shell, design system and queue with a synthetic in-memory client. It blocks requests other than loopback GETs. Each run simulates a lost publish response, drops the first row, opens and cancels with Escape, verifies focus returns, then opens again and confirms by keyboard. It checks the exact replay payload and the remaining receipt. At 50 rows, a second decision succeeds before the response disappears. The check records `receiptMs` from keyboard activation through visible publication history and verifies exactly one history read, no extra write, keyboard focus on the updated receipt and 48 remaining retries. Component tests also exercise reject, missing and changed items, media-only rows, mismatched reads, connection loss, late responses and cancellation.

On 2026-12-26 Chromium passed all 24 combinations of the standalone and embedded Studio shells, 1440, 390 and 320 CSS pixels, light and dark mode, and one or 50 selected rows. Each case made zero speculative lookups, one lookup per open and one single-item replay. Dark mode used each shell's own keyboard control. Two additional 320-pixel dark mode cases tested a photo in standalone Studio and a video in embedded Studio. Both opened the full queue and made zero publication retries.

| Shell      | Selected | Dialog opens |   p50 |   p95 |   p99 |
| ---------- | -------: | -----------: | ----: | ----: | ----: |
| Standalone |        1 |           12 | 20 ms | 29 ms | 29 ms |
| Standalone |       50 |           12 | 28 ms | 37 ms | 37 ms |
| Embedded   |        1 |           12 | 18 ms | 29 ms | 29 ms |
| Embedded   |       50 |           12 | 32 ms | 43 ms | 43 ms |

Times measure Playwright focus and Enter through the visible retry button. Each row pools two opens per viewport and theme using nearest-rank percentiles. Both tail estimates are the maximum of 12 observations. An earlier run before the attachment guard recorded maxima of 200 to 273 ms across the same groups. The shared machine and small samples make these timings unsuitable as release thresholds. Live host latency, concurrent production decisions and licensed competitor parity remain unverified.

## Separate unanswered reviews from private threads

In **All reviews**, **Published without a reply** shows published items with zero stored replies. The **Reply** menu also works with the other decided states and saved views.

| Selection    | API value for replied | Rule                                                                |
| ------------ | --------------------- | ------------------------------------------------------------------- |
| No reply yet | false                 | No reply exists.                                                    |
| Replied      | true                  | At least one reply exists.                                          |
| Site reply   | site                  | At least one is marked for the site, even if the latest is private. |
| Private only | private               | There is at least one reply and none is marked for the site.        |

An imported or withheld response can count as private. Check the delivery record separately. A hidden review can still have a reply marked for display. These controls never send or publish anything. List totals, the lead-only index and ratings exports, and the follow-up selection use the same SQL conditions. The index and rating downloads omit reply text.

Upgrade the API and Studio readers together before saving either new value. Older clients can reject an entire workspace containing a new value in a personal or shared view. For rollback, keep compatible readers until the owners have reviewed and edited affected views. Never silently widen their filters. Reproduce with the review-workspace and review-migration suites and the [Studio keyboard check](../../scripts/check-studio-inbox.mjs).
