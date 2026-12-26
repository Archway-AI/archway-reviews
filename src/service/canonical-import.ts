import { detectLanguage } from "../domain/locales.ts";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  MAX_CANONICAL_ERRORS,
  parseCanonicalNdjson,
  parseCanonicalReviewInput,
  parseCanonicalTimestamp,
  shouldApplyCanonicalUpdate,
  validateCanonicalMigrationRecord,
  type CanonicalImportError,
  type CanonicalImportSummary,
  type CanonicalRawInputItem,
  type NormalizedCanonicalReview,
} from "../domain/canonical-migration.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { okendoProductId } from "../domain/import-key.ts";
import type { Keyring } from "../domain/keyring.ts";
import { newestProductNames, type NamedProduct } from "../domain/product-name.ts";
import type { HeldBackAs, PublicationState } from "../domain/publication.ts";
import { runScreening, screeningTransition } from "../domain/screening.ts";
import { applyStoreRatingSummaryDelta, refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import {
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  type Db,
} from "../store/db.ts";
import { saveProductNames } from "../store/product-names.ts";
import { AWAITING } from "../store/reads.ts";
import { holdBack } from "../store/reviews.ts";
import {
  activePolicy,
  assertTenantActive,
  readTenantStateWithGeneration,
} from "../store/tenants.ts";
import { batchTombstoneHits, lockImportTombstones } from "../store/tombstones.ts";

export interface CanonicalImportServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
}

export interface CanonicalImportService {
  importCanonicalItems(
    tenantId: string,
    input: { readonly items: readonly CanonicalRawInputItem[]; readonly dryRun?: boolean },
  ): Promise<CanonicalImportSummary>;
  importCanonicalNdjson(
    tenantId: string,
    input: {
      readonly ndjson: string;
      readonly dryRun?: boolean;
      readonly maxRecords?: number;
    },
  ): Promise<CanonicalImportSummary>;
}

interface ExistingReviewState {
  readonly id: string;
  readonly importKey: string | null;
  state: PublicationState;
  subjectKind: "product" | "store";
  productId: string | null;
  currentRevision: number;
  publishedRevision: number | null;
  publishedRating: number | null;
  verifiedBuyer: boolean;
  verifiedAtIso: string | null;
  publishedAtIso: string | null;
  sourceUpdatedAtMicros: bigint | null;
  updatedAtMicros: bigint;
  latestTitle: string | null;
  latestBody: string | null;
  latestRating: number | null;
  heldBackAs: HeldBackAs | null;
  /** It is in the queue: pending, or published with an edit nobody has rejected. */
  awaiting: boolean;
  /** The last decision was a person's, and the review is still in the state it left. */
  decidedHere: boolean;
}

interface ExistingReviewRow {
  readonly id: string;
  readonly importKey: string | null;
  readonly refSourceId: string | null;
  readonly state: PublicationState;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly currentRevision: number;
  readonly publishedRevision: number | null;
  readonly publishedRating: number | null;
  readonly verifiedBuyer: boolean;
  readonly verifiedAtIso: string | null;
  readonly publishedAtIso: string | null;
  readonly sourceUpdatedAtIso: string | null;
  readonly updatedAtIso: string;
  readonly latestTitle: string | null;
  readonly latestBody: string | null;
  readonly latestRating: number | null;
  readonly heldBackAs: HeldBackAs | null;
  readonly awaiting: boolean;
  readonly decidedHere: boolean;
}

function dateToUtcMicros(date: Date): { readonly isoMicros: string; readonly epochMicros: bigint } {
  const parsed = parseCanonicalTimestamp(date.toISOString());
  if (!parsed) throw new Error("Invalid clock Date");
  return { isoMicros: parsed.isoMicros, epochMicros: parsed.epochMicros };
}

function mustParsePgIso(iso: string): bigint {
  const parsed = parseCanonicalTimestamp(iso);
  if (!parsed) throw new Error(`Invalid PostgreSQL UTC timestamp: ${iso}`);
  return parsed.epochMicros;
}

function rowToState(row: ExistingReviewRow): ExistingReviewState {
  return {
    id: row.id,
    importKey: row.importKey,
    state: row.state,
    subjectKind: row.subjectKind,
    productId: row.productId,
    currentRevision: row.currentRevision,
    publishedRevision: row.publishedRevision,
    publishedRating: row.publishedRating,
    verifiedBuyer: row.verifiedBuyer,
    verifiedAtIso: row.verifiedAtIso,
    publishedAtIso: row.publishedAtIso,
    sourceUpdatedAtMicros:
      row.sourceUpdatedAtIso !== null ? mustParsePgIso(row.sourceUpdatedAtIso) : null,
    updatedAtMicros: mustParsePgIso(row.updatedAtIso),
    latestTitle: row.latestTitle,
    latestBody: row.latestBody,
    latestRating: row.latestRating,
    heldBackAs: row.heldBackAs,
    awaiting: row.awaiting,
    decidedHere: row.decidedHere,
  };
}

function namedProducts(item: NormalizedCanonicalReview): NamedProduct[] {
  const { productId, productName: name } = item;
  if (productId === null || name === null) return [];
  const namedAt = item.sourceUpdatedAt?.date ?? item.sourceCreatedAt?.date ?? new Date(0);
  return [{ productId, name, namedAt }];
}

function accumulateSummaryDelta(
  deltas: {
    countDelta: number;
    verifiedDelta: number;
    ratingDelta: number;
    verifiedRatingDelta: number;
    histDelta: [number, number, number, number, number];
    changed: boolean;
    needsFullRefresh: boolean;
  },
  prev: { readonly published: boolean; readonly rating: number | null; readonly verified: boolean },
  next: { readonly published: boolean; readonly rating: number | null; readonly verified: boolean },
): void {
  if (
    prev.published === next.published &&
    prev.rating === next.rating &&
    prev.verified === next.verified
  ) {
    return;
  }
  deltas.changed = true;
  if (
    (prev.published && (prev.rating === null || prev.rating < 1 || prev.rating > 5)) ||
    (next.published && (next.rating === null || next.rating < 1 || next.rating > 5))
  ) {
    deltas.needsFullRefresh = true;
    return;
  }
  const prevCount = prev.published ? 1 : 0;
  const nextCount = next.published ? 1 : 0;
  const prevVer = prev.published && prev.verified ? 1 : 0;
  const nextVer = next.published && next.verified ? 1 : 0;
  const prevRating = prev.published ? prev.rating! : 0;
  const nextRating = next.published ? next.rating! : 0;
  const prevVerRating = prev.published && prev.verified ? prev.rating! : 0;
  const nextVerRating = next.published && next.verified ? next.rating! : 0;

  deltas.countDelta += nextCount - prevCount;
  deltas.verifiedDelta += nextVer - prevVer;
  deltas.ratingDelta += nextRating - prevRating;
  deltas.verifiedRatingDelta += nextVerRating - prevVerRating;
  if (prev.published && prev.rating !== null) {
    deltas.histDelta[prev.rating - 1] = (deltas.histDelta[prev.rating - 1] ?? 0) - 1;
  }
  if (next.published && next.rating !== null) {
    deltas.histDelta[next.rating - 1] = (deltas.histDelta[next.rating - 1] ?? 0) + 1;
  }
}

/** The reviews a batch names, by import key or by the old app's ID. */
const MATCHED = `with matched as (
  select r.id
  from review r
  where r.tenant_id = $1
    and r.import_key = any($2::text[])
  union
  select ref.review_id as id
  from review_external_ref ref
  where ref.tenant_id = $1
    and ref.source = 'import_okendo'
    and ref.source_id = any($3::text[])
)`;

async function loadExistingReviews(
  db: Db,
  tenantId: string,
  importKeys: readonly string[],
  externalIds: readonly string[],
  lock: boolean,
): Promise<{
  readonly byImportKey: Map<string, ExistingReviewState>;
  readonly byExternalId: Map<string, ExistingReviewState>;
}> {
  const byImportKey = new Map<string, ExistingReviewState>();
  const byExternalId = new Map<string, ExistingReviewState>();
  if (importKeys.length === 0 && externalIds.length === 0) {
    return { byImportKey, byExternalId };
  }

  // On its own, ahead of the read: a query sees no decision that was saved while it waited for a lock.
  if (lock) {
    await db.query(
      `${MATCHED}
       select r.id from matched m join review r on r.tenant_id = $1 and r.id = m.id
       order by r.id for update of r`,
      [tenantId, importKeys, externalIds],
    );
  }

  const { rows } = await db.query<ExistingReviewRow>(
    `${MATCHED}
     select
       r.id,
       r.import_key as "importKey",
       ref.source_id as "refSourceId",
       r.state::text as state,
       r.subject_kind::text as "subjectKind",
       r.product_id as "productId",
       r.current_revision as "currentRevision",
       r.published_revision as "publishedRevision",
       r.published_rating as "publishedRating",
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       case when r.verified_at is not null
         then to_char(r.verified_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         else null end as "verifiedAtIso",
       case when r.published_at is not null
         then to_char(r.published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         else null end as "publishedAtIso",
       case when r.source_updated_at is not null
         then to_char(r.source_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
         else null end as "sourceUpdatedAtIso",
       to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "updatedAtIso",
       rev.title as "latestTitle",
       rev.body as "latestBody",
       rev.rating as "latestRating",
       r.held_back_as as "heldBackAs",
       ${AWAITING} as awaiting,
       r.state in ('published', 'rejected', 'unpublished') and exists (
         select 1 from (
           select d.actor_kind, d.state_after from decision d
           where d.tenant_id = r.tenant_id and d.review_id = r.id
           order by d.seq desc limit 1
         ) last where last.actor_kind = 'person' and last.state_after = r.state
       ) as "decidedHere"
     from matched m
     join review r
       on r.tenant_id = $1 and r.id = m.id
     left join review_external_ref ref
       on ref.tenant_id = r.tenant_id and ref.review_id = r.id and ref.source = 'import_okendo'
     left join review_revision rev
       on rev.tenant_id = r.tenant_id and rev.review_id = r.id and rev.n = r.current_revision`,
    [tenantId, importKeys, externalIds],
  );

  const byId = new Map<string, ExistingReviewState>();
  for (const row of rows) {
    let state = byId.get(row.id);
    if (!state) {
      state = rowToState(row);
      byId.set(row.id, state);
    }
    if (row.importKey !== null) byImportKey.set(row.importKey, state);
    if (row.refSourceId !== null) byExternalId.set(row.refSourceId, state);
  }
  return { byImportKey, byExternalId };
}

/**
 * Canonical `archway.migration.v1` NDJSON review backfill service.
 * Strictly zero external side effects: writes NO `outbox` rows (0 Shopify metafield writes),
 * NO reward emails/coupons, and NO outbound webhooks or Shopify Flow dispatches.
 */
export function createCanonicalImportService(
  deps: CanonicalImportServiceDeps,
): CanonicalImportService {
  const { pool, clock, keyring } = deps;

  async function importCanonicalItems(
    tenantId: string,
    input: { readonly items: readonly CanonicalRawInputItem[]; readonly dryRun?: boolean },
  ): Promise<CanonicalImportSummary> {
    const dryRun = input.dryRun === true;
    const now = clock.now();
    const nowUtc = dateToUtcMicros(now);

    let rejected = 0;
    const errors: CanonicalImportError[] = [];
    const pushError = (error: CanonicalImportError): void => {
      rejected += 1;
      if (errors.length < MAX_CANONICAL_ERRORS) errors.push(error);
    };

    const validated: NormalizedCanonicalReview[] = [];
    for (const item of input.items) {
      if (!item.ok) {
        pushError(item.error);
        continue;
      }
      const schemaRes = validateCanonicalMigrationRecord(item.value);
      if (!schemaRes.ok) {
        pushError({
          index: item.index,
          ...(item.line !== undefined ? { line: item.line } : {}),
          code: "schema_validation_failed",
          field: schemaRes.error.field,
          message: schemaRes.error.message,
        });
        continue;
      }
      if (schemaRes.value.entity_type !== "review") {
        pushError({
          index: item.index,
          ...(item.line !== undefined ? { line: item.line } : {}),
          code: "unsupported_entity_type",
          field: "entity_type",
          message: `Unsupported entity_type "${schemaRes.value.entity_type}"; archway-reviews only ingests "review"`,
        });
        continue;
      }
      const reviewRes = parseCanonicalReviewInput(schemaRes.value);
      if (!reviewRes.ok) {
        pushError({
          index: item.index,
          ...(item.line !== undefined ? { line: item.line } : {}),
          code: "invalid_review_content",
          field: reviewRes.error.field,
          message: reviewRes.error.message,
        });
        continue;
      }
      validated.push(reviewRes.value);
    }

    const importKeys = [...new Set(validated.map((r) => r.importKey))];
    const externalIds = [...new Set(validated.map((r) => r.externalId))];
    const refs = externalIds.map((sourceId) => ({ source: "import_okendo", sourceId }));

    const runInTx = async (db: Db): Promise<CanonicalImportSummary> => {
      if (dryRun) {
        const tenantState = await readTenantStateWithGeneration(db, tenantId);
        if (!tenantState) throw new ReviewError("not_found");
        if (tenantState.state !== "active") {
          throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
        }
      } else {
        await assertTenantActive(db, tenantId);
        if (validated.length > 0) {
          await db.query(
            `select pg_advisory_xact_lock(hashtextextended($1::text || ':import', 0))`,
            [tenantId],
          );
          await lockImportTombstones(db, tenantId);
        }
      }

      if (validated.length === 0) {
        return {
          accepted: 0,
          created: 0,
          updated: 0,
          skippedStale: 0,
          skippedDecided: 0,
          rejected,
          errors,
        };
      }

      // Ahead of the loop's stale check: a record sent again still names its product.
      if (!dryRun) {
        await saveProductNames(db, tenantId, newestProductNames(validated.flatMap(namedProducts)));
      }

      const tombstones = await batchTombstoneHits(db, tenantId, { importKeys, refs });
      const { byImportKey, byExternalId } = await loadExistingReviews(
        db,
        tenantId,
        importKeys,
        externalIds,
        !dryRun,
      );

      let policyCache: Awaited<ReturnType<typeof activePolicy>> | null = null;
      const getPolicy = async () => {
        policyCache ??= await activePolicy(db, tenantId);
        return policyCache;
      };

      const summaryDelta = {
        countDelta: 0,
        verifiedDelta: 0,
        ratingDelta: 0,
        verifiedRatingDelta: 0,
        histDelta: [0, 0, 0, 0, 0] as [number, number, number, number, number],
        changed: false,
        needsFullRefresh: false,
      };

      let created = 0;
      let updated = 0;
      let skippedStale = 0;
      let skippedDecided = 0;

      for (const item of validated) {
        const tombstoned =
          tombstones.importKeys.has(item.importKey) ||
          tombstones.refs.has(`${item.reviewSource}\0${item.externalId}`);
        if (tombstoned) {
          skippedStale += 1;
          continue;
        }

        const existing = byImportKey.get(item.importKey) ?? byExternalId.get(item.externalId);
        const effectiveCreatedIso =
          item.sourceCreatedAt?.isoMicros ?? item.sourceUpdatedAt?.isoMicros ?? nowUtc.isoMicros;
        const effectiveUpdatedIso =
          item.sourceUpdatedAt?.isoMicros ?? item.sourceCreatedAt?.isoMicros ?? nowUtc.isoMicros;
        const effectiveUpdatedMicros =
          item.sourceUpdatedAt?.epochMicros ??
          item.sourceCreatedAt?.epochMicros ??
          nowUtc.epochMicros;

        // The deadline counts from the revision's date. A waiting review starts to wait now.
        const waits = item.targetState === "pending";

        if (!existing) {
          const reviewId = randomUUID();
          const isPublished = item.targetState === "published";
          const publishedRevision = isPublished ? 1 : null;
          const publishedRating = isPublished ? (item.content?.rating ?? null) : null;
          const publishedAtIso = isPublished ? effectiveCreatedIso : null;
          const verifiedAtIso = item.verifiedBuyer ? effectiveCreatedIso : null;
          const sourceDeletedAtIso = item.isDeleted ? effectiveUpdatedIso : null;

          if (!dryRun) {
            const hashedEmail = item.authorEmail
              ? emailHmac(keyring, tenantId, item.authorEmail)
              : null;

            await db.query(
              `insert into review (
                 id, tenant_id, subject_kind, product_id, variant_id, author_customer_id,
                 author_display_name, author_email_hmac, author_email_key_id, order_id, line_item_id,
                 language, source, collection_method, app_verification_status, verification_method,
                 verified_at, incentive, affiliation, state, current_revision, published_revision,
                 published_rating, submitted_at, published_at, import_key, created_at, updated_at,
                 source_updated_at, source_deleted_at, held_back_as
               )
               values (
                 $1, $2, $3::subject_kind, $4, null, null,
                 $5, $6, $7, null, null,
                 $21, $8::review_source, 'unsolicited'::collection_method,
                 $9::verification_status, $10::verification_method,
                 $11::timestamptz, '{"kind": "none", "disclosed": false}'::jsonb, 'none'::affiliation_kind,
                 $12::publication_state, 1, $13::int,
                 $14::smallint, $15::timestamptz, $16::timestamptz, $17, $15::timestamptz, $18::timestamptz,
                 $19::timestamptz, $20::timestamptz, $22
               )`,
              [
                reviewId,
                tenantId,
                item.subjectKind,
                item.productId,
                item.authorDisplayName,
                hashedEmail?.hmac ?? null,
                hashedEmail?.keyId ?? null,
                item.reviewSource,
                item.verifiedBuyer ? "verified_buyer" : "unverified",
                item.verifiedBuyer ? "order_match" : "none",
                verifiedAtIso,
                item.targetState,
                publishedRevision,
                publishedRating,
                effectiveCreatedIso,
                publishedAtIso,
                item.importKey,
                effectiveUpdatedIso,
                item.sourceUpdatedAt?.isoMicros ?? null,
                sourceDeletedAtIso,
                item.content === null
                  ? null
                  : detectLanguage(`${item.content.title ?? ""}\n${item.content.body}`),
                item.heldBackAs,
              ],
            );

            if (item.content !== null && item.bodySha256 !== null) {
              await db.query(
                `insert into review_revision (
                   tenant_id, review_id, n, title, body, rating, body_hash, submitted_at, erased_at
                 )
                 values ($1, $2, 1, $3, $4, $5, $6, $7::timestamptz, null)`,
                [
                  tenantId,
                  reviewId,
                  item.content.title,
                  item.content.body,
                  item.content.rating,
                  item.bodySha256,
                  waits ? nowUtc.isoMicros : effectiveCreatedIso,
                ],
              );
            } else {
              // Sparse soft-deleted tombstone (`is_deleted: true` with cleared body/rating).
              await db.query(
                `insert into review_revision (
                   tenant_id, review_id, n, title, body, rating, body_hash, submitted_at, erased_at
                 )
                 values ($1, $2, 1, null, null, null, null, $3::timestamptz, $4::timestamptz)`,
                [tenantId, reviewId, effectiveCreatedIso, effectiveUpdatedIso],
              );
            }

            await db.query(
              `insert into review_external_ref (tenant_id, review_id, source, source_id)
               values ($1, $2, $3, $4)
               on conflict do nothing`,
              [tenantId, reviewId, item.reviewSource, item.externalId],
            );

            if (item.subjectKind === "product") {
              await db.query(
                `insert into feed_entry (review_id, tenant_id, updated_at)
                 values ($1, $2, $3::timestamptz)
                 on conflict (review_id) do nothing`,
                [reviewId, tenantId, effectiveUpdatedIso],
              );
            }

            if (item.targetState === "pending" && item.content !== null) {
              const policy = await getPolicy();
              const findings = runScreening(
                {
                  title: item.content.title,
                  body: item.content.body,
                  authorName: item.authorDisplayName,
                },
                policy.config.checks,
                { duplicate: false },
              );
              const scCreated = screeningTransition("none", "create");
              const scDone = screeningTransition(
                scCreated.ok ? scCreated.to : "none",
                findings.length > 0 ? "finish_flagged" : "finish_clean",
              );
              if (scDone.ok && scDone.to !== "not_run" && scDone.to !== "not_applicable") {
                await db.query(
                  `insert into screening_result (tenant_id, review_id, revision_n, state, at)
                   values ($1, $2, 1, $3::screening_state, $4::timestamptz)
                   on conflict do nothing`,
                  [tenantId, reviewId, scDone.to, effectiveUpdatedIso],
                );
                if (findings.length > 0) {
                  await db.query(
                    `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
                     select $1, $2, 1, f.check_kind::flag_check, f.span, $5::timestamptz
                     from unnest($3::text[], $4::text[]) as f(check_kind, span)`,
                    [
                      tenantId,
                      reviewId,
                      findings.map((f) => f.check),
                      findings.map((f) => f.span),
                      effectiveUpdatedIso,
                    ],
                  );
                }
              }
            } else {
              await db.query(
                `insert into screening_result (tenant_id, review_id, revision_n, state, at)
                 values ($1, $2, 1, 'not_applicable'::screening_state, $3::timestamptz)
                 on conflict do nothing`,
                [tenantId, reviewId, effectiveUpdatedIso],
              );
            }

            if (isPublished) {
              await db.query(
                `insert into decision (
                   tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
                   actor_kind, actor_id, actor_role, rule, policy_version,
                   state_before, state_after, reverts_decision_id, command_id, at
                 )
                 values (
                   $1, $2, 1, 'review'::decision_scope, 'publish'::decision_action, null, null,
                   'import'::decision_actor_kind, null, null, null, null,
                   'received'::publication_state, 'published'::publication_state, null,
                   $3, $4::timestamptz
                 )
                 on conflict (tenant_id, command_id) do nothing`,
                [tenantId, reviewId, `canonical-ndjson:${reviewId}:r1`, effectiveCreatedIso],
              );
            }

            accumulateSummaryDelta(
              summaryDelta,
              { published: false, rating: null, verified: false },
              { published: isPublished, rating: publishedRating, verified: item.verifiedBuyer },
            );
          }

          const insertedState: ExistingReviewState = {
            id: reviewId,
            importKey: item.importKey,
            state: item.targetState,
            subjectKind: item.subjectKind,
            productId: item.productId,
            currentRevision: 1,
            publishedRevision,
            publishedRating,
            verifiedBuyer: item.verifiedBuyer,
            verifiedAtIso,
            publishedAtIso,
            sourceUpdatedAtMicros: item.sourceUpdatedAt?.epochMicros ?? null,
            updatedAtMicros: effectiveUpdatedMicros,
            latestTitle: item.content?.title ?? null,
            latestBody: item.content?.body ?? null,
            latestRating: item.content?.rating ?? null,
            heldBackAs: item.heldBackAs,
            awaiting: waits,
            decidedHere: false,
          };
          byImportKey.set(item.importKey, insertedState);
          byExternalId.set(item.externalId, insertedState);
          created += 1;
          continue;
        }

        // Existing review found: enforce monotonic `source_updated_at` watermark guard.
        const incomingMicros = item.sourceUpdatedAt?.epochMicros ?? null;
        const keepMark = async () => {
          const mark = item.isDeleted ? "hidden" : item.heldBackAs;
          const offline = existing.state !== "published" && existing.state !== "erased";
          if (mark === null || existing.heldBackAs !== null || !offline) return;
          if (!dryRun) await holdBack(db, tenantId, existing.id, mark);
          existing.heldBackAs = mark;
        };
        if (!shouldApplyCanonicalUpdate(existing, incomingMicros)) {
          // Older than a change here, but newer than what the source said last. The review stays as
          // it is, and still the source held it back.
          const isNews =
            incomingMicros !== null &&
            (existing.sourceUpdatedAtMicros === null ||
              incomingMicros > existing.sourceUpdatedAtMicros);
          if (isNews) await keepMark();
          skippedStale += 1;
          continue;
        }

        // A person's decision here outweighs what the source says. What a person took offline stays
        // so, even if the source deletes it and brings it back. The mark is for an undo here.
        if (existing.decidedHere && existing.state !== "published") {
          await keepMark();
          skippedDecided += 1;
          continue;
        }
        // To what a person published, only a deletion there applies. And a record without a status
        // does not say that the source released a review it had held back. If the source had deleted
        // that review, it returns to the queue.
        const staysHeld =
          !existing.decidedHere &&
          !item.isDeleted &&
          !item.hasStatus &&
          existing.heldBackAs !== null;
        const returnsToQueue = staysHeld && existing.state === "unpublished";
        const keepsState =
          !item.isDeleted && (existing.decidedHere || staysHeld) && !returnsToQueue;
        const goesLive = item.targetState === "published" && !keepsState && !returnsToQueue;
        const nextState = returnsToQueue
          ? "pending"
          : keepsState
            ? existing.state
            : item.targetState;

        const prevPublished = existing.state === "published";
        const prevRating = existing.publishedRating;
        const prevVerified = existing.verifiedBuyer;

        const contentChanged =
          item.content !== null &&
          (item.content.title !== existing.latestTitle ||
            item.content.body !== existing.latestBody ||
            item.content.rating !== existing.latestRating);

        const nextSubjectKind =
          item.isDeleted && item.productId === null ? existing.subjectKind : item.subjectKind;
        // A review in the old form `shopify-<digits>` keeps it. Moved alone, it would leave the AI
        // summary, groups and questions of its product behind, and the summary would outlive its
        // erasure. scripts/fix-okendo-product-ids.sql moves them together.
        const keepsProduct =
          (item.isDeleted && item.productId === null) ||
          okendoProductId(existing.productId ?? "") === item.productId;
        const nextProductId = keepsProduct ? existing.productId : item.productId;
        // Revisions never change, so a review that goes back to waiting gets a new one.
        const newRevision =
          contentChanged ||
          (nextState === "pending" && existing.state !== "pending" && item.content !== null);
        // A changed text is new to the person who decided, so it waits beside the published one.
        const textWaits = !goesLive && !item.isDeleted;
        const nextRevision = existing.currentRevision + (newRevision ? 1 : 0);
        const nextPublished = nextState === "published";
        const nextAwaiting = textWaits && (newRevision || existing.awaiting);
        const keepsMark = nextAwaiting || item.isDeleted;
        const nextHeldBackAs = keepsMark ? (item.heldBackAs ?? existing.heldBackAs) : null;
        const effectiveRating = item.content?.rating ?? existing.latestRating;
        const nextPublishedRevision = goesLive ? nextRevision : existing.publishedRevision;
        const nextPublishedRating = goesLive
          ? effectiveRating
          : nextPublished
            ? existing.publishedRating
            : null;
        const nextPublishedAtIso = goesLive
          ? (existing.publishedAtIso ?? effectiveCreatedIso)
          : existing.publishedAtIso;
        const nextVerifiedAtIso = item.verifiedBuyer
          ? (existing.verifiedAtIso ?? effectiveCreatedIso)
          : null;
        const nextSourceDeletedAtIso = item.isDeleted ? effectiveUpdatedIso : null;

        if (!dryRun) {
          const hashedEmail = item.authorEmail
            ? emailHmac(keyring, tenantId, item.authorEmail)
            : null;

          if (newRevision && item.content !== null && item.bodySha256 !== null) {
            await db.query(
              `insert into review_revision (
                 tenant_id, review_id, n, title, body, rating, body_hash, submitted_at, erased_at
               )
               values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, null)`,
              [
                tenantId,
                existing.id,
                nextRevision,
                item.content.title,
                item.content.body,
                item.content.rating,
                item.bodySha256,
                textWaits ? nowUtc.isoMicros : effectiveUpdatedIso,
              ],
            );
          }

          await db.query(
            `update review
             set subject_kind = $3::subject_kind,
                 product_id = $4,
                 author_display_name = $5,
                 author_email_hmac = coalesce($6, author_email_hmac),
                 author_email_key_id = coalesce($7, author_email_key_id),
                 app_verification_status = $8::verification_status,
                 verification_method = $9::verification_method,
                 verified_at = $10::timestamptz,
                 state = $11::publication_state,
                 current_revision = $12,
                 published_revision = $13::int,
                 published_rating = $14::smallint,
                 edited_at = case when $15::boolean then $17::timestamptz else edited_at end,
                 published_at = $16::timestamptz,
                 updated_at = $17::timestamptz,
                 source_updated_at = $18::timestamptz,
                 source_deleted_at = $19::timestamptz,
                 held_back_as = $20
             where tenant_id = $1 and id = $2`,
            [
              tenantId,
              existing.id,
              nextSubjectKind,
              nextProductId,
              item.authorDisplayName,
              hashedEmail?.hmac ?? null,
              hashedEmail?.keyId ?? null,
              item.verifiedBuyer ? "verified_buyer" : "unverified",
              item.verifiedBuyer ? "order_match" : "none",
              nextVerifiedAtIso,
              nextState,
              nextRevision,
              nextPublishedRevision,
              nextPublishedRating,
              contentChanged,
              nextPublishedAtIso,
              effectiveUpdatedIso,
              item.sourceUpdatedAt!.isoMicros,
              nextSourceDeletedAtIso,
              nextHeldBackAs,
            ],
          );

          await db.query(
            `insert into review_external_ref (tenant_id, review_id, source, source_id)
             values ($1, $2, $3, $4)
             on conflict do nothing`,
            [tenantId, existing.id, item.reviewSource, item.externalId],
          );

          if (nextSubjectKind === "product") {
            await db.query(
              `insert into feed_entry (review_id, tenant_id, updated_at)
               values ($1, $2, $3::timestamptz)
               on conflict (review_id) do nothing`,
              [existing.id, tenantId, effectiveUpdatedIso],
            );
          }

          if (newRevision) {
            if (textWaits && item.content !== null) {
              const policy = await getPolicy();
              const findings = runScreening(
                {
                  title: item.content.title,
                  body: item.content.body,
                  authorName: item.authorDisplayName,
                },
                policy.config.checks,
                { duplicate: false },
              );
              const scCreated = screeningTransition("none", "create");
              const scDone = screeningTransition(
                scCreated.ok ? scCreated.to : "none",
                findings.length > 0 ? "finish_flagged" : "finish_clean",
              );
              if (scDone.ok && scDone.to !== "not_run" && scDone.to !== "not_applicable") {
                await db.query(
                  `insert into screening_result (tenant_id, review_id, revision_n, state, at)
                   values ($1, $2, $3, $4::screening_state, $5::timestamptz)
                   on conflict do nothing`,
                  [tenantId, existing.id, nextRevision, scDone.to, effectiveUpdatedIso],
                );
                if (findings.length > 0) {
                  await db.query(
                    `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
                     select $1, $2, $3, f.check_kind::flag_check, f.span, $6::timestamptz
                     from unnest($4::text[], $5::text[]) as f(check_kind, span)`,
                    [
                      tenantId,
                      existing.id,
                      nextRevision,
                      findings.map((f) => f.check),
                      findings.map((f) => f.span),
                      effectiveUpdatedIso,
                    ],
                  );
                }
              }
            } else {
              await db.query(
                `insert into screening_result (tenant_id, review_id, revision_n, state, at)
                 values ($1, $2, $3, 'not_applicable'::screening_state, $4::timestamptz)
                 on conflict do nothing`,
                [tenantId, existing.id, nextRevision, effectiveUpdatedIso],
              );
            }
          }

          if (goesLive && (!prevPublished || contentChanged)) {
            await db.query(
              `insert into decision (
                 tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
                 actor_kind, actor_id, actor_role, rule, policy_version,
                 state_before, state_after, reverts_decision_id, command_id, at
               )
               values (
                 $1, $2, $3, 'review'::decision_scope, 'publish'::decision_action, null, null,
                 'import'::decision_actor_kind, null, null, null, null,
                 $4::publication_state, 'published'::publication_state, null,
                 $5, $6::timestamptz
               )
               on conflict (tenant_id, command_id) do nothing`,
              [
                tenantId,
                existing.id,
                nextRevision,
                existing.state,
                `canonical-ndjson:${existing.id}:r${nextRevision}:${incomingMicros!.toString()}`,
                effectiveUpdatedIso,
              ],
            );
          }

          accumulateSummaryDelta(
            summaryDelta,
            { published: prevPublished, rating: prevRating, verified: prevVerified },
            {
              published: nextPublished,
              rating: nextPublishedRating,
              verified: item.verifiedBuyer,
            },
          );
        }

        existing.state = nextState;
        existing.heldBackAs = nextHeldBackAs;
        existing.awaiting = nextAwaiting;
        existing.decidedHere = existing.decidedHere && !item.isDeleted;
        existing.subjectKind = nextSubjectKind;
        existing.productId = nextProductId;
        existing.currentRevision = nextRevision;
        existing.publishedRevision = nextPublishedRevision;
        existing.publishedRating = nextPublishedRating;
        existing.verifiedBuyer = item.verifiedBuyer;
        existing.verifiedAtIso = nextVerifiedAtIso;
        existing.publishedAtIso = nextPublishedAtIso;
        existing.sourceUpdatedAtMicros = incomingMicros;
        existing.updatedAtMicros = effectiveUpdatedMicros;
        if (contentChanged && item.content !== null) {
          existing.latestTitle = item.content.title;
          existing.latestBody = item.content.body;
          existing.latestRating = item.content.rating;
        }
        byImportKey.set(item.importKey, existing);
        byExternalId.set(item.externalId, existing);
        updated += 1;
      }

      if (!dryRun && summaryDelta.changed) {
        if (summaryDelta.needsFullRefresh) {
          await refreshStoreRatingSummary(db, tenantId, now);
        } else {
          const applied = await applyStoreRatingSummaryDelta(db, {
            tenantId,
            countDelta: summaryDelta.countDelta,
            verifiedDelta: summaryDelta.verifiedDelta,
            ratingDelta: summaryDelta.ratingDelta,
            verifiedRatingDelta: summaryDelta.verifiedRatingDelta,
            histDelta: summaryDelta.histDelta,
            now,
          });
          if (!applied) {
            await refreshStoreRatingSummary(db, tenantId, now);
          }
        }
      }

      return {
        accepted: created + updated + skippedStale + skippedDecided,
        created,
        updated,
        skippedStale,
        skippedDecided,
        rejected,
        errors,
      };
    };

    return dryRun
      ? withRepeatableReadTenantTransaction(pool, tenantId, runInTx)
      : withTenantTransaction(pool, tenantId, runInTx);
  }

  return {
    importCanonicalItems,
    async importCanonicalNdjson(tenantId, input) {
      const parsed = parseCanonicalNdjson(
        input.ndjson,
        input.maxRecords !== undefined ? { maxRecords: input.maxRecords } : {},
      );
      if (!parsed.ok) {
        throw new ReviewError("invalid_command", {
          reason: parsed.code,
          maxRecords: parsed.maxRecords,
        });
      }
      return importCanonicalItems(tenantId, {
        items: parsed.items,
        ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
      });
    },
  };
}
