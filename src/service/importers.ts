import { createHash } from "node:crypto";
import type pg from "pg";
import { bodyHash, parseReviewContent } from "../domain/content.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  deriveImportKey,
  importKeyWindow,
  parseJudgemeCsv,
  parseOkendoCsv,
  parsePowerReviewsCsv,
  parsePowerReviewsXml,
  parseTrustpilotCsv,
  parseYotpoCsv,
  type ImportRowChunkStream,
  type ImportSource,
  type NormalizedImportRow,
} from "../domain/import-key.ts";
import {
  streamJunipCsv,
  streamKlaviyoCsv,
  streamLooxCsv,
  streamReviewsIoCsv,
} from "../domain/importers-expanded.ts";
import type { Keyring } from "../domain/keyring.ts";
import { publicationTransition } from "../domain/publication.ts";
import { runScreening, screeningTransition } from "../domain/screening.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import { withTenantTransaction } from "../store/db.ts";
import { insertDecision } from "../store/decisions.ts";
import { enqueue } from "../store/outbox.ts";
import {
  duplicateExists,
  insertFeedEntry,
  insertReview,
  insertRevision,
  insertScreening,
  setReviewState,
} from "../store/reviews.ts";
import { activePolicy } from "../store/tenants.ts";
import type { ReviewCore } from "./review-core.ts";

export interface ImportReport {
  readonly batchId: string;
  readonly source: ImportSource;
  readonly counts: {
    readonly total: number;
    readonly created: number;
    readonly publishedOnImport: number;
    readonly queuedForModeration: number;
    readonly merged: number;
    readonly remoderationOpened: number;
    readonly tombstoneSkipped: number;
    readonly unmapped: number;
    readonly conflicts: number;
  };
  readonly unmapped: readonly { readonly rowIndex: number; readonly reason: string }[];
  readonly conflicts: readonly { readonly rowIndex: number; readonly reason: string }[];
  readonly rejectedMediaUrls: readonly string[];
}

export interface ImportServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly core: ReviewCore;
  /** Maps vendor productId / handle / sku to the host's canonical product ID, or null if unmatched. */
  readonly resolveProductId: (lookup: {
    readonly productId: string | null;
    readonly handle: string | null;
    readonly sku: string | null;
  }) => string | null;
  /** Re-verifies buyer purchase against host orders (EU Annex I 23b, DESIGN-reviews.md §7.2). */
  readonly verifyOrderMatch?: (lookup: {
    readonly tenantId: string;
    readonly email: string;
    readonly productId: string;
  }) => Promise<boolean>;
  /** Optional retained key IDs for post-rotation tombstone & dedup window lookups. */
  readonly retainedKeyIds?: (tenantId: string) => readonly string[];
}

export interface ImportService {
  importJudgemeCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importOkendoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importTrustpilotCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importPowerReviewsCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importPowerReviewsXml(tenantId: string, xmlText: string): Promise<ImportReport>;
  importYotpoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importLooxCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importJunipCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importKlaviyoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importReviewsIoCsv(tenantId: string, csvText: string): Promise<ImportReport>;
  importNormalizedRows(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly rows: readonly NormalizedImportRow[];
    },
  ): Promise<ImportReport>;
  /**
   * Same pipeline as `importNormalizedRows`, consumed chunk by chunk, so a streaming parser or an
   * out-of-process worker can feed very large exports without buffering every row.
   */
  importNormalizedStream(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly chunks: ImportRowChunkStream;
    },
  ): Promise<ImportReport>;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function createImportService(deps: ImportServiceDeps): ImportService {
  const { pool, clock, keyring, core, resolveProductId, verifyOrderMatch } = deps;

  async function runImport(
    tenantId: string,
    input: {
      readonly source: ImportSource;
      readonly fileHash: string;
      readonly chunks: ImportRowChunkStream;
    },
  ): Promise<ImportReport> {
    const now = clock.now();
    // 1. Guard duplicate completed or running batch for exact same file_hash (§7.2).
    const existingBatch = await pool.query<{ status: string }>(
      `select status from import_batch
       where tenant_id = $1 and file_hash = $2 and status in ('completed', 'running')
       limit 1`,
      [tenantId, input.fileHash],
    );
    if (existingBatch.rows[0]) {
      throw new ReviewError("command_conflict", {
        reason: `import_batch_already_${existingBatch.rows[0].status}`,
      });
    }

    const batchInsert = await pool.query<{ id: string }>(
      `insert into import_batch (tenant_id, source, file_hash, status, created_at)
       values ($1, $2, $3, 'running', $4)
       returning id`,
      [tenantId, input.source, input.fileHash, now],
    );
    const batchId = batchInsert.rows[0]!.id;

    let created = 0;
    let publishedOnImport = 0;
    let queuedForModeration = 0;
    let merged = 0;
    let remoderationOpened = 0;
    let tombstoneSkipped = 0;
    const unmapped: { rowIndex: number; reason: string }[] = [];
    const conflicts: { rowIndex: number; reason: string }[] = [];
    const rejectedMediaUrls: string[] = [];

    const retainedKeys = deps.retainedKeyIds?.(tenantId) ?? [keyring.currentKeyId(tenantId)];

    let total = 0;
    try {
      for await (const chunk of input.chunks) {
        for (const row of chunk) {
          const i = total++;
          const parsedContent = parseReviewContent({
            title: row.title,
            body: row.body,
            rating: row.rating,
          });
          if (!parsedContent.ok) {
            unmapped.push({ rowIndex: i, reason: "invalid_content" });
            continue;
          }

          // SSRF validation on all media URLs (bad URLs reported & stripped, review still imports, §5.6).
          for (const mediaUrl of row.imageUrls) {
            const check = validateHttpsMediaUrl(mediaUrl);
            if (!check.ok) {
              rejectedMediaUrls.push(mediaUrl);
            }
          }

          let resolvedProductId: string | null = null;
          if (row.subjectKind === "product") {
            resolvedProductId = resolveProductId({
              productId: row.productId,
              handle: row.productHandle,
              sku: row.sku,
            });
            if (!resolvedProductId) {
              unmapped.push({ rowIndex: i, reason: "product_unmatched" });
              continue;
            }
          }

          const actorSeed = row.authorEmail?.trim() || row.authorName?.trim() || `anon-${i}`;
          const productMatchKey = row.subjectKind === "product" ? resolvedProductId! : "store";
          const keyInput = {
            emailOrName: actorSeed,
            productMatchKey,
            submittedAt: row.submittedAt,
            body: parsedContent.value.body,
          };
          const { importKey } = deriveImportKey(keyring, tenantId, keyInput);
          const keyCandidates = importKeyWindow(keyring, tenantId, keyInput, retainedKeys);

          // Mandatory erasure tombstone probe across BOTH vendor ref AND +/-1 day import key window!
          let tombstoned = false;
          for (const candidateKey of keyCandidates) {
            const hit = await core.tombstoneHits(tenantId, {
              importKey: candidateKey,
              ...(row.sourceId ? { refs: [{ source: row.source, sourceId: row.sourceId }] } : {}),
            });
            if (hit.importKey || hit.refs.length > 0) {
              tombstoned = true;
              break;
            }
          }
          if (tombstoned) {
            tombstoneSkipped++;
            continue;
          }

          // Re-verify purchase against host orders instead of trusting vendor claim (§7.2).
          const verifiedOrder =
            row.subjectKind === "product" && row.authorEmail && verifyOrderMatch
              ? await verifyOrderMatch({
                  tenantId,
                  email: row.authorEmail.trim().toLowerCase(),
                  productId: resolvedProductId!,
                })
              : false;

          await withTenantTransaction(pool, tenantId, async (db) => {
            // Serialize the match-then-insert below per tenant: two concurrent imports of the same
            // review on neighbouring UTC days derive different keys, so no unique index catches them.
            await db.query(
              `select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`,
              [tenantId],
            );
            // Match existing review first by (source, sourceId), then by +/- 1 UTC day import_key window.
            let matchedReview: { id: string; state: string; productId: string | null } | undefined;
            if (row.sourceId) {
              const byRef = await db.query<{ id: string; state: string; productId: string | null }>(
                `select r.id, r.state::text, r.product_id as "productId"
               from review_external_ref ref
               join review r on r.tenant_id = ref.tenant_id and r.id = ref.review_id
               where ref.tenant_id = $1 and ref.source = $2 and ref.source_id = $3
               limit 1`,
                [tenantId, row.source, row.sourceId],
              );
              matchedReview = byRef.rows[0];
            }
            if (!matchedReview) {
              const byKey = await db.query<{ id: string; state: string; productId: string | null }>(
                `select id, state::text, product_id as "productId" from review
               where tenant_id = $1 and import_key = any($2::text[])
               limit 1`,
                [tenantId, keyCandidates],
              );
              matchedReview = byKey.rows[0];
            }

            if (matchedReview) {
              // Fill gaps only: attach any new external ref, attach missing reply, never overwrite existing fields/decisions!
              if (row.sourceId) {
                await db.query(
                  `insert into review_external_ref (tenant_id, review_id, source, source_id)
                 values ($1, $2, $3, $4)
                 on conflict do nothing`,
                  [tenantId, matchedReview.id, row.source, row.sourceId],
                );
              }
              if (row.replyBody) {
                const hasReply = await db.query(
                  "select 1 from reply where tenant_id = $1 and review_id = $2 limit 1",
                  [tenantId, matchedReview.id],
                );
                if ((hasReply.rowCount ?? 0) === 0) {
                  await db.query(
                    `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
                   values ($1, $2, $3, false, $4, 'import', $5)`,
                    [
                      tenantId,
                      matchedReview.id,
                      row.replyIsPublic,
                      row.replyBody,
                      row.replyDate ?? now,
                    ],
                  );
                  // A public reply on a live review changes what shoppers see (§2.5).
                  if (row.replyIsPublic && matchedReview.state === "published") {
                    await enqueue(db, {
                      tenantId,
                      reviewId: matchedReview.id,
                      productId: matchedReview.productId,
                      cause: "publish_revision",
                      decisionId: null,
                      now,
                    });
                  }
                }
              }
              // Source status drift -> open a remoderation_item without changing the in-app decision (§7.2).
              const effectiveMatchesPublished = matchedReview.state === "published";
              const sourceIsPublished = row.sourceStatus === "published";
              if (effectiveMatchesPublished !== sourceIsPublished) {
                await db.query(
                  `insert into remoderation_item
                   (tenant_id, review_id, import_batch_id, source_status_before, source_status_after, created_at)
                 values ($1, $2, $3, $4, $5, $6)`,
                  [tenantId, matchedReview.id, batchId, matchedReview.state, row.sourceStatus, now],
                );
                remoderationOpened++;
              }
              merged++;
              return;
            }

            // Create new review!
            const hashedEmail = row.authorEmail
              ? emailHmac(keyring, tenantId, row.authorEmail)
              : undefined;
            const received = publicationTransition("none", "submit", "import");
            if (!received.ok) throw new Error("import transition must be legal");

            const reviewId = await insertReview(db, {
              tenantId,
              subjectKind: row.subjectKind,
              productId: resolvedProductId,
              variantId: null,
              authorCustomerId: null,
              authorDisplayName: row.authorName,
              authorEmailHmac: hashedEmail?.hmac ?? null,
              authorEmailKeyId: hashedEmail?.keyId ?? null,
              orderId: null,
              lineItemId: null,
              language: null,
              source: row.source,
              collectionMethod: "unsolicited",
              verificationStatus: verifiedOrder ? "verified_buyer" : "unverified",
              verificationMethod: verifiedOrder ? "order_match" : "none",
              verifiedAt: verifiedOrder ? now : null,
              incentive: { kind: "none", disclosed: false },
              affiliation: "none",
              state: received.to,
              now: row.submittedAt.getTime() > 0 ? row.submittedAt : now,
            });
            await db.query("update review set import_key = $2 where id = $1", [
              reviewId,
              importKey,
            ]);
            if (row.sourceId) {
              await db.query(
                `insert into review_external_ref (tenant_id, review_id, source, source_id)
               values ($1, $2, $3, $4)
               on conflict do nothing`,
                [tenantId, reviewId, row.source, row.sourceId],
              );
            }

            const hash = bodyHash(parsedContent.value.body);
            await insertRevision(db, {
              tenantId,
              reviewId,
              n: 1,
              content: parsedContent.value,
              hash,
              now: row.submittedAt.getTime() > 0 ? row.submittedAt : now,
            });
            if (row.subjectKind === "product") {
              await insertFeedEntry(db, { tenantId, reviewId, now });
            }

            if (row.replyBody) {
              await db.query(
                `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
               values ($1, $2, $3, false, $4, 'import', $5)`,
                [tenantId, reviewId, row.replyIsPublic, row.replyBody, row.replyDate ?? now],
              );
            }

            const reviewStub = {
              id: reviewId,
              tenantId,
              subjectKind: row.subjectKind,
              productId: resolvedProductId,
              state: "received" as const,
              currentRevision: 1,
              publishedRevision: null,
              submittedAt: row.submittedAt.getTime() > 0 ? row.submittedAt : now,
            };

            if (row.sourceStatus === "published") {
              // Source-published rows go straight to published with actor = 'import' & screening = 'not_applicable' (§2.3).
              const pubStep = publicationTransition("received", "import_published", "import");
              if (!pubStep.ok) throw new Error("import_published must be legal");
              await db.query(
                `insert into screening_result (tenant_id, review_id, revision_n, state, at)
               values ($1, $2, 1, 'not_applicable', $3)`,
                [tenantId, reviewId, now],
              );
              await setReviewState(db, {
                review: reviewStub,
                state: pubStep.to,
                publishedRevision: 1,
                publishedAt: true,
                now,
              });
              const decision = await insertDecision(db, tenantId, {
                reviewId,
                revisionN: 1,
                scope: "review",
                action: "publish",
                reason: null,
                evidence: null,
                actor: { kind: "import", id: null, role: null, rule: null, policyVersion: null },
                stateBefore: "received",
                stateAfter: pubStep.to,
                revertsDecisionId: null,
                commandId: `import:${batchId}:${reviewId}`,
                at: now,
              });
              // Same public-change jobs as an in-app publish: metafields, rating, CDN, storefront.
              await enqueue(db, {
                tenantId,
                reviewId,
                productId: resolvedProductId,
                cause: "publish",
                decisionId: decision.id,
                now,
              });
              publishedOnImport++;
            } else {
              // Hidden/archived/pending/rejected source rows land in blind moderation queue (D6)!
              const policy = await activePolicy(db, tenantId);
              const dup = await duplicateExists(db, {
                tenantId,
                productId: resolvedProductId,
                hash,
                excludeReviewId: reviewId,
              });
              const findings = runScreening(
                {
                  title: parsedContent.value.title,
                  body: parsedContent.value.body,
                  authorName: row.authorName,
                },
                policy.config.checks,
                { duplicate: dup },
              );
              const scCreated = screeningTransition("none", "create");
              const scDone = screeningTransition(
                scCreated.ok ? scCreated.to : "none",
                findings.length > 0 ? "finish_flagged" : "finish_clean",
              );
              if (scDone.ok && scDone.to !== "not_run" && scDone.to !== "not_applicable") {
                await insertScreening(db, {
                  tenantId,
                  reviewId,
                  n: 1,
                  state: scDone.to,
                  findings,
                  now,
                });
              }
              const pendStep = publicationTransition("received", "finish_screening", "system");
              if (!pendStep.ok) throw new Error("finish_screening must be legal");
              await setReviewState(db, {
                review: reviewStub,
                state: pendStep.to,
                publishedRevision: null,
                publishedAt: false,
                now,
              });
              queuedForModeration++;
            }
            created++;
          });
        }
      }

      const counts = {
        total,
        created,
        publishedOnImport,
        queuedForModeration,
        merged,
        remoderationOpened,
        tombstoneSkipped,
        unmapped: unmapped.length,
        conflicts: conflicts.length,
      };

      await withTenantTransaction(pool, tenantId, async (db) => {
        await refreshStoreRatingSummary(db, tenantId, clock.now());
        await db.query(
          `update import_batch
           set status = 'completed', counts = $2::jsonb, unmapped = $3::jsonb, finished_at = $4
           where id = $1`,
          [batchId, JSON.stringify(counts), JSON.stringify(unmapped), clock.now()],
        );
      });

      return {
        batchId,
        source: input.source,
        counts,
        unmapped,
        conflicts,
        rejectedMediaUrls,
      };
    } catch (error) {
      await pool.query(
        `update import_batch set status = 'failed', finished_at = $2 where id = $1`,
        [batchId, clock.now()],
      );
      throw error;
    }
  }

  return {
    importJudgemeCsv: (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_judgeme",
        fileHash: sha256Hex(`judgeme:${csvText}`),
        chunks: [parseJudgemeCsv(csvText)],
      }),
    importOkendoCsv: (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_okendo",
        fileHash: sha256Hex(`okendo:${csvText}`),
        chunks: [parseOkendoCsv(csvText)],
      }),
    importTrustpilotCsv: (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_trustpilot",
        fileHash: sha256Hex(`trustpilot:${csvText}`),
        chunks: [parseTrustpilotCsv(csvText)],
      }),
    importPowerReviewsCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_powerreviews",
        fileHash: sha256Hex(`powerreviews:${csvText}`),
        chunks: [parsePowerReviewsCsv(csvText)],
      }),
    importPowerReviewsXml: async (tenantId, xmlText) =>
      runImport(tenantId, {
        source: "import_powerreviews",
        fileHash: sha256Hex(`powerreviews-xml:${xmlText}`),
        chunks: [parsePowerReviewsXml(xmlText)],
      }),
    importYotpoCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_yotpo",
        fileHash: sha256Hex(`yotpo:${csvText}`),
        chunks: [parseYotpoCsv(csvText)],
      }),
    // The expanded importers stream bounded chunks of parsed rows into the same pipeline.
    importLooxCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_loox",
        fileHash: sha256Hex(`loox:${csvText}`),
        chunks: streamLooxCsv(csvText),
      }),
    importJunipCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_junip",
        fileHash: sha256Hex(`junip:${csvText}`),
        chunks: streamJunipCsv(csvText),
      }),
    importKlaviyoCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_klaviyo",
        fileHash: sha256Hex(`klaviyo:${csvText}`),
        chunks: streamKlaviyoCsv(csvText),
      }),
    importReviewsIoCsv: async (tenantId, csvText) =>
      runImport(tenantId, {
        source: "import_reviewsio",
        fileHash: sha256Hex(`reviewsio:${csvText}`),
        chunks: streamReviewsIoCsv(csvText),
      }),
    importNormalizedRows: (tenantId, input) =>
      runImport(tenantId, {
        source: input.source,
        fileHash: input.fileHash,
        chunks: [input.rows],
      }),
    importNormalizedStream: (tenantId, input) => runImport(tenantId, input),
  };
}
