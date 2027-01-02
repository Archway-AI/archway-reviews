# Add files to a submitted review

Reopen the original hosted invitation and choose the reviewed product. Check **Add files without changing my review**, select files and press **Add files**. The form shows a separate result for each upload. It leaves the saved rating, text, answers, author and review revision alone. Switching products keeps each open draft separate. Closing the page discards unsent changes and selected files.

The option requires a committed submission receipt from that invitation and a pending or published signed-link review on the same order line and variant. A new invitation, a legacy submission without a receipt, a removed product, or an expired or revoked link cannot use this action. A status check for an uncertain submission never uploads anything. Reopen the link after confirming the review before choosing files again.

## Processing and recovery

The hosted handler accepts one file per POST to `/v1/collect/{token}/media?productId={product}` with the opaque `x-review-binding` from the reopened page. The binding depends on the receipt, review ID and revision. A stale page cannot attach to a replacement review. Treat the whole URL and binding as private. The hosted action returns only `{"attached":true}` on success. The original upload path used just after submission still accepts a review ID. For reviews with a stored submission receipt both paths use the same duplicate check and both require approval by media ID. This protects a change that arrives while a moderator has the text open.

Uploads run one at a time in the page. Existing size, kind, entitlement, image sanitization, rate and total review limits apply. The service checks authorization before reading the body and checks again under the review lock after storage. A new attachment starts pending, including on a published review. The existing publication decision remains in place. Review the media separately. An eligible reward requiring media can enter the existing coupon workflow. The form does not promise issuance or send a message.

If confirmation is lost, reopen the same valid link and reselect the file. For reviews with a receipt, identical sanitized bytes for the same review and kind reuse the existing pending or published attachment while quota remains. A matching rejected attachment cannot be restored by this action. A full review refuses new upload requests before reading their bodies, including retries. Two simultaneous attempts may stage two blobs. Only the winner inserts a media row. The loser uses the existing blob discard and recovery path. Never resubmit the review to retry a file.

## Rollout and proof

Pause collection and moderation while the migration owner applies [0058](../../migrations/0058_later_media_approval.sql). Deploy every review decision writer before reopening uploads. Review-level publication or reversal cannot approve these later attachments. After the text is published, approve or reject individual pending attachments from the queue by media ID. Do not roll back to a moderation writer that ignores the flag. Keep [the collection receipt table](../../migrations/0051_collection_command.sql), existing grants and all later migrations. Roll the handler, service and runtime together. An older handler cannot accept these files. On rollback preserve attachments, receipts, pending moderation work, incentive jobs and storage recovery records.

Use disposable PostgreSQL 18 and the repository's Node and pnpm versions. The browser verifier uses a loopback server, the real handler and a synthetic collection service.

```sh
REVIEWS_LATE_MEDIA_BENCH=1 pnpm test --maxWorkers=1 --silent=false test/api/media-upload-hardening.test.ts test/service/w0a-auto-coupons.test.ts test/api/w2a-hosted-form-i18n.test.ts
node scripts/verify-request-form.mjs --later-only
```

The benchmark records 100 sequential application-role image preflights per synthetic commerce host after warm-up. It includes SQL calls and transaction setup, Node CPU and process memory. It excludes file transfer, storage, processing and browser time. The race test uses in-memory storage hooks. Coupon checks use captured messages. Live stores, real delivery, translations by native speakers and assistive technology still require separate validation.
