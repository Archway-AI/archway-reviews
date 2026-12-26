# Check a bulk moderation decision

In **Needs review**, open **Review publications** or **Review rejections** in the current receipt. Choose **Check history** next to a confirmed review. Studio shows the revision, decision ID, actor role, action, time and rejection reason when applicable. A reversal appears below the original decision. Press Escape or choose **Done** to return to the same button.

This history answers what happened to one decision. A later decision can change the storefront again. Check **All reviews** or **Needs review** for the current state. An edit rejection leaves the previous published revision alone. Checking history cannot publish a review, reverse a decision, retry a command or send a message. Only a qualifying rejection has a separate undo control.

A receipt lasts in the open queue for that store. Leaving the queue, switching stores, dismissing the receipt, reloading or submitting a new batch can end access through the receipt. The normal review history remains separate. For a refused or unconfirmed item, see [recovery](merchant-recovery.md). If the response was lost, choose **Find receipt** beside an unconfirmed review. Studio checks the original batch and review without repeating the action. Closing a matching history moves only that item into the confirmed list and removes the original revision from retries. A reversed decision stays marked as such. Recovered decisions offer history only. A missing or mismatched result leaves the original receipt unchanged. Absence does not prove a decision failed.

## Data and rollout

On `GET /v1/admin/reviews/:reviewId/timeline`, either `decisionId` or `batchId` requires a store lead or moderator. Only UUID batch IDs such as those created by Studio support receipt recovery. The lookup uses the exact command key formed from the UUID and the original review ID, preserving both spellings and letter case. Studio also compares the revision, action, rejection reason and review identity with the outstanding request. Repeated, mixed or malformed filters are refused. The unfiltered route retains its existing behavior. Within the authenticated tenant and review, one query reads a human publish or reject decision and its directly linked reversal in log order. It reads at most two result rows. No join to review text, rating or author data is needed. The response retains command IDs for reconciliation. The filtered response sets actor IDs and evidence to null. The dialog displays role labels and omits raw commands.

Studio requests history only when opened. Closing aborts a pending request. A missing result, changed decision or revision, different review, mismatched batch or intent, unexpected evidence, or unrelated history leaves the decision unconfirmed in this dialog. Reopen to read it again. This does not change the original receipt.

Use the API with this filter before enabling the updated Studio. An older API can ignore query parameters and return a wider history. Roll back Studio first. No schema, worker or provider changes are required.

## Reproduce

Use the pinned repository toolchain and disposable PostgreSQL 18 for the API tests. The browser check expects the built Studio and locally provisioned Playwright Core and Chromium.

```sh
pnpm test --maxWorkers=1 test/api/w0d-bulk-moderation-and-reply-edit.test.ts test/service/w0d-bulk-moderation.test.ts
pnpm test:admin --maxWorkers=1 test/w0d-queue-bulk.test.tsx test/w0d-admin-client.test.ts
node scripts/check-studio-inbox.mjs
```

The API test injects the authenticated actor and checks opposite ratings, role and store boundaries, a replay after undo and an unrelated subsequent publication. The component tests check a full 50-item selection, canceled reads, mismatched responses, partial failures and lost undo responses. The browser script exercises keyboard access at 1440, 768, 390 and 320 pixels in light and dark modes. Its `historyMs` values measure focus and Enter through the visible decision for a rejection, that rejection after undo and a publication, in that order. These use in-memory data and exclude upstream latency, real host authentication and merchant acceptance.
