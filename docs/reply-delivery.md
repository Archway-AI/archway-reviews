# Checking a reply after an interrupted send

Open the review in Studio. Check the saved status and the delivery system before composing another email. A public reply and a message to the buyer are separate actions. Neither operation changes the moderation decision.

| History                   | Operator action                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email status unconfirmed  | Keep the reply private. Refresh the status. If it persists, reconcile the original attempt with the operator responsible for delivery. The notice can remain even when withdrawal removed the body. |
| Queued for email          | The provider queued the request. Do not send it again.                                                                                                                                              |
| Accepted by email service | The configured sender accepted the message. Delivery, inbox placement and reading remain unknown. A capture or shadow adapter has no buyer receipt.                                                 |
| Email status unavailable  | This record predates saved outcomes. Check the prior system before acting.                                                                                                                          |

Studio can explicitly show an accepted, queued or historic email on a published review without calling the sender again. A definitive refusal withdraws the reply. An uncertain outcome or failed status write never authorizes publication. Studio uses one UUID per draft while retrying. API and MCP clients must supply the same command ID on each retry. Starting a new draft or omitting that ID starts a separate operation. No automated provider reconciliation is enabled.

## Operator rollout

1. Pause reply writes, including MCP and Show on site. Drain in-flight calls from older writers. Retain the existing privacy, installation and moderation gates.
2. Apply migration `0060_reply_email_status.sql` with the migration role. Its index build takes a write lock on the command table. Check duration and lock waits on a representative staging copy first. The application can update the outcome column only. Keep the tenant policy and never backfill old results from `emailed`.
3. Replace all writers, then Studio. Confirm the application role, read back the history and try the pending publication check with an isolated capture destination before reopening writes.
4. For rollback, fence writes again and drain calls. Keep the column and attempt identities. A reader rollback is safe while writes remain paused. An old writer can bypass the status guard. Do not enable it while any unresolved attempt exists.

The sender locks the tenant and live review before recording a dispatch or saving its result. No database lock spans the provider call. Final erasure removes commands and sender entries. A later result must never reconstruct an erased entry. Erasure cannot recall a request already in transit.

## Repeat locally

Use a disposable PostgreSQL 18 cluster and the test adapters. The timing run submits 106 accepted emails to capture, reads the first page and replays each UUID. It keeps the last 101 samples per operation. Node CPU and peak RSS cover the process, including warmups. No external provider latency is included.

```sh
unset TEST_DATABASE_URL
REVIEWS_RECEIPT_BENCH=1 REVIEWS_REPLY_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/service/replies-and-mcp.test.ts test/api/r7-admin-client-contract.test.ts
pnpm test:admin --maxWorkers=1 test/reply-emailed-once.test.tsx test/r4-reviews-drafts.test.tsx
```
