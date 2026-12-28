import { confirmImportPurchases } from "../store/import-evidence.ts";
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
import {
  runScreening,
  screeningTransition,
  type FlagCheck,
  type ScreeningState,
} from "../domain/screening.ts";
import { applyStoreRatingSummaryDelta, refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import {
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  type Db,
} from "../store/db.ts";
import { saveProductNames } from "../store/product-names.ts";
import { TEXT_AWAITING } from "../store/reads.ts";
import { holdBackMany } from "../store/reviews.ts";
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
  readonly refSourceIds: readonly string[] | null;
  readonly shared: boolean;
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
const MATCHED = `with matches as (
  select r.id, null::text as source_id
  from review r
  where r.tenant_id = $1
    and r.import_key = any($2::text[])
  union all
  select ref.review_id as id, ref.source_id
  from review_external_ref ref
  where ref.tenant_id = $1
    and ref.source = 'import_okendo'
    and ref.source_id = any($3::text[])
), matched as (
  select id, array_agg(source_id) filter (where source_id is not null) as ref_ids
  from matches group by id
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
  readonly shared: Set<string>;
}> {
  const byImportKey = new Map<string, ExistingReviewState>();
  const byExternalId = new Map<string, ExistingReviewState>();
  const shared = new Set<string>();
  if (importKeys.length === 0 && externalIds.length === 0) {
    return { byImportKey, byExternalId, shared };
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
       m.ref_ids as "refSourceIds",
       (r.source <> 'import_okendo' or exists (
         select 1 from review_external_ref ref
         where ref.tenant_id = r.tenant_id and ref.review_id = r.id
           and (ref.source <> 'import_okendo' or ref.source_id is distinct from m.ref_ids[1])
       )) as shared,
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
       ${TEXT_AWAITING} as awaiting,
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
     left join review_revision rev
       on rev.tenant_id = r.tenant_id and rev.review_id = r.id and rev.n = r.current_revision`,
    [tenantId, importKeys, externalIds],
  );

  // Each review body crosses the connection once, even for thousands of aliases.
  for (const row of rows) {
    const state = rowToState(row);
    if (row.importKey !== null) byImportKey.set(row.importKey, state);
    if (row.shared) shared.add(row.id);
    for (const id of row.refSourceIds ?? []) {
      byExternalId.set(id, state);
      // CSV rows have opaque keys. Canonical keys name the original Okendo ID.
      if (row.importKey?.startsWith("okendo:") && row.importKey !== `okendo:${id}`)
        shared.add(row.id);
    }
  }
  return { byImportKey, byExternalId, shared };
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

    const validated: (NormalizedCanonicalReview & { index: number; line: number | undefined })[] =
      [];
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
      validated.push({ ...reviewRes.value, index: item.index, line: item.line });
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

      const tombstones = await batchTombstoneHits(db, tenantId, { importKeys, refs });
      const { byImportKey, byExternalId, shared } = await loadExistingReviews(
        db,
        tenantId,
        importKeys,
        externalIds,
        !dryRun,
      );

      // Erasures take precedence over conflicts. Exclude disputed records before
      // collecting product names or checking purchases.
      const heldBackOnly = new Map<string, HeldBackAs>();
      let skippedStale = 0;
      const eligible = validated.filter((item) => {
        const keyed = byImportKey.get(item.importKey);
        const linked = byExternalId.get(item.externalId);
        if (
          keyed?.state === "erased" ||
          linked?.state === "erased" ||
          tombstones.importKeys.has(item.importKey) ||
          tombstones.refs.has(`${item.reviewSource}\0${item.externalId}`)
        ) {
          skippedStale++;
          return false;
        }
        const existing = keyed ?? linked;
        const split = keyed && linked && keyed.id !== linked.id;
        if (!existing || (!split && !shared.has(existing.id))) return true;
        const restriction = item.isDeleted ? "hidden" : item.heldBackAs;
        if (
          restriction === null &&
          !split &&
          !shouldApplyCanonicalUpdate(existing, item.sourceUpdatedAt?.epochMicros ?? null)
        ) {
          skippedStale++;
          return false;
        }
        // A historical or undated withdrawal still needs review. Pause automatic
        // publication on every waiting text, including edits beside a live revision.
        if (!dryRun && restriction !== null) {
          for (const candidate of [keyed, linked]) {
            if (
              candidate &&
              (candidate.state !== "published" || candidate.awaiting) &&
              candidate.heldBackAs === null &&
              !heldBackOnly.has(candidate.id)
            ) {
              heldBackOnly.set(candidate.id, restriction);
            }
          }
        }
        pushError({
          index: item.index,
          ...(item.line === undefined ? {} : { line: item.line }),
          code: "shared_source_review",
          field: "external_id",
          message: "Reconcile conflicting source identities before applying this record.",
        });
        return false;
      });
      if (!dryRun) {
        await saveProductNames(db, tenantId, newestProductNames(eligible.flatMap(namedProducts)));
      }
      const purchases = await confirmImportPurchases(
        db,
        tenantId,
        keyring,
        eligible
          .filter((item) => item.verifiedBuyer && !item.isDeleted)
          .map((item) => ({
            item,
            productId: item.productId,
            email: item.authorEmail,
            writtenAt: item.sourceCreatedAt?.isoMicros ?? null,
          })),
        now,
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
      let skippedDecided = 0;

      interface CreatedReviewRow {
        readonly language: string | null;
        readonly id: string;
        subjectKind: "product" | "store";
        productId: string | null;
        authorDisplayName: string | null;
        authorEmailHmac: string | null;
        authorEmailKeyId: string | null;
        readonly source: "import_okendo";
        verificationStatus: "verified_buyer" | "unverified";
        verificationMethod: "order_match" | "none";
        verifiedAtIso: string | null;
        state: PublicationState;
        currentRevision: number;
        publishedRevision: number | null;
        publishedRating: number | null;
        readonly submittedAtIso: string;
        editedAtIso: string | null;
        publishedAtIso: string | null;
        readonly importKey: string;
        readonly createdAtIso: string;
        updatedAtIso: string;
        sourceUpdatedAtIso: string | null;
        sourceDeletedAtIso: string | null;
        heldBackAs: HeldBackAs | null;
      }

      interface UpdatedReviewRow {
        readonly id: string;
        subjectKind: "product" | "store";
        productId: string | null;
        authorDisplayName: string | null;
        authorEmailHmac: string | null;
        authorEmailKeyId: string | null;
        verificationStatus: "verified_buyer" | "unverified";
        verificationMethod: "order_match" | "none";
        verifiedAtIso: string | null;
        state: PublicationState;
        currentRevision: number;
        publishedRevision: number | null;
        publishedRating: number | null;
        editedAtIso: string | null;
        publishedAtIso: string | null;
        updatedAtIso: string;
        sourceUpdatedAtIso: string;
        sourceDeletedAtIso: string | null;
        heldBackAs: HeldBackAs | null;
      }

      interface RevisionInsertRow {
        readonly reviewId: string;
        readonly n: number;
        readonly title: string | null;
        readonly body: string | null;
        readonly rating: number | null;
        readonly bodyHash: string | null;
        readonly submittedAtIso: string;
        readonly erasedAtIso: string | null;
      }

      interface ExternalRefInsertRow {
        readonly reviewId: string;
        readonly source: string;
        readonly sourceId: string;
      }

      interface ScreeningResultInsertRow {
        readonly reviewId: string;
        readonly revisionN: number;
        readonly state: Exclude<ScreeningState, "not_run">;
        readonly atIso: string;
      }

      interface ScreeningFlagInsertRow {
        readonly reviewId: string;
        readonly revisionN: number;
        readonly checkKind: FlagCheck;
        readonly span: string | null;
        readonly createdAtIso: string;
      }

      interface DecisionInsertRow {
        readonly reviewId: string;
        readonly revisionN: number;
        readonly stateBefore: PublicationState;
        readonly commandId: string;
        readonly atIso: string;
      }

      const createdReviews = new Map<string, CreatedReviewRow>();
      const updatedReviews = new Map<string, UpdatedReviewRow>();
      const revisions: RevisionInsertRow[] = [];
      const externalRefs: ExternalRefInsertRow[] = [];
      const externalRefSeen = new Set<string>();
      const feedEntries = new Map<string, string>();
      const screeningResults: ScreeningResultInsertRow[] = [];
      const screeningFlags: ScreeningFlagInsertRow[] = [];
      const decisions: DecisionInsertRow[] = [];

      const queueExternalRef = (reviewId: string, source: string, sourceId: string): void => {
        const key = `${source}\0${sourceId}`;
        if (externalRefSeen.has(key)) return;
        externalRefSeen.add(key);
        externalRefs.push({ reviewId, source, sourceId });
      };

      for (const item of eligible) {
        const confirmed = purchases.has(item);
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
          const verifiedAtIso = confirmed ? nowUtc.isoMicros : null;
          const sourceDeletedAtIso = item.isDeleted ? effectiveUpdatedIso : null;

          if (!dryRun) {
            const hashedEmail = item.authorEmail
              ? emailHmac(keyring, tenantId, item.authorEmail)
              : null;

            createdReviews.set(reviewId, {
              language:
                item.content === null
                  ? null
                  : detectLanguage(`${item.content.title ?? ""}\n${item.content.body}`),
              id: reviewId,
              subjectKind: item.subjectKind,
              productId: item.productId,
              authorDisplayName: item.authorDisplayName,
              authorEmailHmac: hashedEmail?.hmac ?? null,
              authorEmailKeyId: hashedEmail?.keyId ?? null,
              source: item.reviewSource,
              verificationStatus: confirmed ? "verified_buyer" : "unverified",
              verificationMethod: confirmed ? "order_match" : "none",
              verifiedAtIso,
              state: item.targetState,
              currentRevision: 1,
              publishedRevision,
              publishedRating,
              submittedAtIso: effectiveCreatedIso,
              editedAtIso: null,
              publishedAtIso,
              importKey: item.importKey,
              createdAtIso: effectiveCreatedIso,
              updatedAtIso: effectiveUpdatedIso,
              sourceUpdatedAtIso: item.sourceUpdatedAt?.isoMicros ?? null,
              sourceDeletedAtIso,
              heldBackAs: item.heldBackAs,
            });

            if (item.content !== null && item.bodySha256 !== null) {
              revisions.push({
                reviewId,
                n: 1,
                title: item.content.title,
                body: item.content.body,
                rating: item.content.rating,
                bodyHash: item.bodySha256,
                submittedAtIso: waits ? nowUtc.isoMicros : effectiveCreatedIso,
                erasedAtIso: null,
              });
            } else {
              // Sparse soft-deleted tombstone (`is_deleted: true` with cleared body/rating).
              revisions.push({
                reviewId,
                n: 1,
                title: null,
                body: null,
                rating: null,
                bodyHash: null,
                submittedAtIso: effectiveCreatedIso,
                erasedAtIso: effectiveUpdatedIso,
              });
            }

            queueExternalRef(reviewId, item.reviewSource, item.externalId);

            if (item.subjectKind === "product" && !feedEntries.has(reviewId)) {
              feedEntries.set(reviewId, effectiveUpdatedIso);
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
                screeningResults.push({
                  reviewId,
                  revisionN: 1,
                  state: scDone.to,
                  atIso: effectiveUpdatedIso,
                });
                for (const finding of findings) {
                  screeningFlags.push({
                    reviewId,
                    revisionN: 1,
                    checkKind: finding.check,
                    span: finding.span,
                    createdAtIso: effectiveUpdatedIso,
                  });
                }
              }
            } else {
              screeningResults.push({
                reviewId,
                revisionN: 1,
                state: "not_applicable",
                atIso: effectiveUpdatedIso,
              });
            }

            if (isPublished) {
              decisions.push({
                reviewId,
                revisionN: 1,
                stateBefore: "received",
                commandId: `canonical-ndjson:${reviewId}:r1`,
                atIso: effectiveCreatedIso,
              });
            }

            accumulateSummaryDelta(
              summaryDelta,
              { published: false, rating: null, verified: false },
              { published: isPublished, rating: publishedRating, verified: confirmed },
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
            verifiedBuyer: confirmed,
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
        const keepMark = () => {
          const mark = item.isDeleted ? "hidden" : item.heldBackAs;
          const offline = existing.state !== "published" && existing.state !== "erased";
          if (mark === null || existing.heldBackAs !== null || !offline) return;
          if (!dryRun) {
            const createdRow = createdReviews.get(existing.id);
            if (createdRow) {
              if (
                createdRow.heldBackAs === null &&
                (createdRow.state === "pending" ||
                  createdRow.state === "rejected" ||
                  createdRow.state === "unpublished")
              ) {
                createdRow.heldBackAs = mark;
              }
            } else {
              const updatedRow = updatedReviews.get(existing.id);
              if (updatedRow) {
                if (
                  updatedRow.heldBackAs === null &&
                  (updatedRow.state === "pending" ||
                    updatedRow.state === "rejected" ||
                    updatedRow.state === "unpublished")
                ) {
                  updatedRow.heldBackAs = mark;
                }
              } else if (!heldBackOnly.has(existing.id)) {
                heldBackOnly.set(existing.id, mark);
              }
            }
          }
          existing.heldBackAs = mark;
        };
        if (!shouldApplyCanonicalUpdate(existing, incomingMicros)) {
          // Older than a change here, but newer than what the source said last. The review stays as
          // it is, and still the source held it back.
          const isNews =
            incomingMicros !== null &&
            (existing.sourceUpdatedAtMicros === null ||
              incomingMicros > existing.sourceUpdatedAtMicros);
          if (isNews) keepMark();
          skippedStale += 1;
          continue;
        }

        // A person's decision here outweighs what the source says. What a person took offline stays
        // so, even if the source deletes it and brings it back. The mark is for an undo here.
        if (existing.decidedHere && existing.state !== "published") {
          keepMark();
          skippedDecided += 1;
          continue;
        }
        // To what a person published, only a deletion there applies. A review the source once held
        // back stays off the store until a person publishes it here, even if the source approves it
        // later. If the source had deleted that review, it returns to the queue.
        const staysHeld = !existing.decidedHere && !item.isDeleted && existing.heldBackAs !== null;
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
        const nextVerifiedAtIso = confirmed ? nowUtc.isoMicros : null;
        const nextSourceDeletedAtIso = item.isDeleted ? effectiveUpdatedIso : null;

        if (!dryRun) {
          const hashedEmail = item.authorEmail
            ? emailHmac(keyring, tenantId, item.authorEmail)
            : null;

          if (newRevision && item.content !== null && item.bodySha256 !== null) {
            revisions.push({
              reviewId: existing.id,
              n: nextRevision,
              title: item.content.title,
              body: item.content.body,
              rating: item.content.rating,
              bodyHash: item.bodySha256,
              submittedAtIso: textWaits ? nowUtc.isoMicros : effectiveUpdatedIso,
              erasedAtIso: null,
            });
          }

          const createdRow = createdReviews.get(existing.id);
          if (createdRow) {
            createdRow.subjectKind = nextSubjectKind;
            createdRow.productId = nextProductId;
            createdRow.authorDisplayName = item.authorDisplayName;
            if (hashedEmail?.hmac !== undefined) createdRow.authorEmailHmac = hashedEmail.hmac;
            if (hashedEmail?.keyId !== undefined) createdRow.authorEmailKeyId = hashedEmail.keyId;
            createdRow.verificationStatus = confirmed ? "verified_buyer" : "unverified";
            createdRow.verificationMethod = confirmed ? "order_match" : "none";
            createdRow.verifiedAtIso = nextVerifiedAtIso;
            createdRow.state = nextState;
            createdRow.currentRevision = nextRevision;
            createdRow.publishedRevision = nextPublishedRevision;
            createdRow.publishedRating = nextPublishedRating;
            if (contentChanged) createdRow.editedAtIso = effectiveUpdatedIso;
            createdRow.publishedAtIso = nextPublishedAtIso;
            createdRow.updatedAtIso = effectiveUpdatedIso;
            createdRow.sourceUpdatedAtIso = item.sourceUpdatedAt!.isoMicros;
            createdRow.sourceDeletedAtIso = nextSourceDeletedAtIso;
            createdRow.heldBackAs = nextHeldBackAs;
          } else {
            const prevUpdated = updatedReviews.get(existing.id);
            updatedReviews.set(existing.id, {
              id: existing.id,
              subjectKind: nextSubjectKind,
              productId: nextProductId,
              authorDisplayName: item.authorDisplayName,
              authorEmailHmac: hashedEmail?.hmac ?? prevUpdated?.authorEmailHmac ?? null,
              authorEmailKeyId: hashedEmail?.keyId ?? prevUpdated?.authorEmailKeyId ?? null,
              verificationStatus: confirmed ? "verified_buyer" : "unverified",
              verificationMethod: confirmed ? "order_match" : "none",
              verifiedAtIso: nextVerifiedAtIso,
              state: nextState,
              currentRevision: nextRevision,
              publishedRevision: nextPublishedRevision,
              publishedRating: nextPublishedRating,
              editedAtIso: contentChanged
                ? effectiveUpdatedIso
                : (prevUpdated?.editedAtIso ?? null),
              publishedAtIso: nextPublishedAtIso,
              updatedAtIso: effectiveUpdatedIso,
              sourceUpdatedAtIso: item.sourceUpdatedAt!.isoMicros,
              sourceDeletedAtIso: nextSourceDeletedAtIso,
              heldBackAs: nextHeldBackAs,
            });
            heldBackOnly.delete(existing.id);
          }

          queueExternalRef(existing.id, item.reviewSource, item.externalId);

          if (nextSubjectKind === "product" && !feedEntries.has(existing.id)) {
            feedEntries.set(existing.id, effectiveUpdatedIso);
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
                screeningResults.push({
                  reviewId: existing.id,
                  revisionN: nextRevision,
                  state: scDone.to,
                  atIso: effectiveUpdatedIso,
                });
                for (const finding of findings) {
                  screeningFlags.push({
                    reviewId: existing.id,
                    revisionN: nextRevision,
                    checkKind: finding.check,
                    span: finding.span,
                    createdAtIso: effectiveUpdatedIso,
                  });
                }
              }
            } else {
              screeningResults.push({
                reviewId: existing.id,
                revisionN: nextRevision,
                state: "not_applicable",
                atIso: effectiveUpdatedIso,
              });
            }
          }

          if (goesLive && (!prevPublished || contentChanged)) {
            decisions.push({
              reviewId: existing.id,
              revisionN: nextRevision,
              stateBefore: existing.state,
              commandId: `canonical-ndjson:${existing.id}:r${nextRevision}:${incomingMicros!.toString()}`,
              atIso: effectiveUpdatedIso,
            });
          }

          accumulateSummaryDelta(
            summaryDelta,
            { published: prevPublished, rating: prevRating, verified: prevVerified },
            {
              published: nextPublished,
              rating: nextPublishedRating,
              verified: confirmed,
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
        existing.verifiedBuyer = confirmed;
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

      if (!dryRun) {
        if (createdReviews.size > 0) {
          const rows = [...createdReviews.values()];
          await db.query(
            `insert into review (
               id, tenant_id, subject_kind, product_id, variant_id, author_customer_id,
               author_display_name, author_email_hmac, author_email_key_id, order_id, line_item_id,
               language, source, collection_method, app_verification_status, verification_method,
               verified_at, incentive, affiliation, state, current_revision, published_revision,
               published_rating, submitted_at, edited_at, published_at, import_key, created_at,
               updated_at, source_updated_at, source_deleted_at, held_back_as
             )
             select
               u.id, $1::uuid, u.subject_kind::subject_kind, u.product_id, null, null,
               u.author_display_name, u.author_email_hmac, u.author_email_key_id, null, null,
               u.language, u.source::review_source, 'unsolicited'::collection_method,
               u.verification_status::verification_status, u.verification_method::verification_method,
               u.verified_at, '{"kind": "none", "disclosed": false}'::jsonb, 'none'::affiliation_kind,
               u.state::publication_state, u.current_revision, u.published_revision,
               u.published_rating, u.submitted_at, u.edited_at, u.published_at, u.import_key,
               u.created_at, u.updated_at, u.source_updated_at, u.source_deleted_at, u.held_back_as
             from unnest(
               $2::uuid[],
               $3::text[],
               $4::text[],
               $5::text[],
               $6::text[],
               $7::text[],
               $8::text[],
               $9::text[],
               $10::text[],
               $11::timestamptz[],
               $12::text[],
               $13::int[],
               $14::int[],
               $15::smallint[],
               $16::timestamptz[],
               $17::timestamptz[],
               $18::timestamptz[],
               $19::text[],
               $20::timestamptz[],
               $21::timestamptz[],
               $22::timestamptz[],
               $23::timestamptz[],
               $24::text[], $25::text[]
             ) as u(
               id, subject_kind, product_id, author_display_name, author_email_hmac,
               author_email_key_id, source, verification_status, verification_method, verified_at,
               state, current_revision, published_revision, published_rating, submitted_at,
               edited_at, published_at, import_key, created_at, updated_at, source_updated_at,
               source_deleted_at, held_back_as, language
             )`,
            [
              tenantId,
              rows.map((r) => r.id),
              rows.map((r) => r.subjectKind),
              rows.map((r) => r.productId),
              rows.map((r) => r.authorDisplayName),
              rows.map((r) => r.authorEmailHmac),
              rows.map((r) => r.authorEmailKeyId),
              rows.map((r) => r.source),
              rows.map((r) => r.verificationStatus),
              rows.map((r) => r.verificationMethod),
              rows.map((r) => r.verifiedAtIso),
              rows.map((r) => r.state),
              rows.map((r) => r.currentRevision),
              rows.map((r) => r.publishedRevision),
              rows.map((r) => r.publishedRating),
              rows.map((r) => r.submittedAtIso),
              rows.map((r) => r.editedAtIso),
              rows.map((r) => r.publishedAtIso),
              rows.map((r) => r.importKey),
              rows.map((r) => r.createdAtIso),
              rows.map((r) => r.updatedAtIso),
              rows.map((r) => r.sourceUpdatedAtIso),
              rows.map((r) => r.sourceDeletedAtIso),
              rows.map((r) => r.heldBackAs),
              rows.map((r) => r.language),
            ],
          );
        }

        if (updatedReviews.size > 0) {
          const rows = [...updatedReviews.values()].toSorted((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          await db.query(
            `update review r
             set subject_kind = u.subject_kind::subject_kind,
                 product_id = u.product_id,
                 author_display_name = u.author_display_name,
                 author_email_hmac = coalesce(u.author_email_hmac, r.author_email_hmac),
                 author_email_key_id = coalesce(u.author_email_key_id, r.author_email_key_id),
                 app_verification_status = u.verification_status::verification_status,
                 verification_method = u.verification_method::verification_method,
                 verified_at = u.verified_at,
                 state = u.state::publication_state,
                 current_revision = u.current_revision,
                 published_revision = u.published_revision,
                 published_rating = u.published_rating,
                 edited_at = coalesce(u.edited_at, r.edited_at),
                 published_at = u.published_at,
                 updated_at = u.updated_at,
                 source_updated_at = u.source_updated_at,
                 source_deleted_at = u.source_deleted_at,
                 held_back_as = u.held_back_as
             from unnest(
               $2::uuid[],
               $3::text[],
               $4::text[],
               $5::text[],
               $6::text[],
               $7::text[],
               $8::text[],
               $9::text[],
               $10::timestamptz[],
               $11::text[],
               $12::int[],
               $13::int[],
               $14::smallint[],
               $15::timestamptz[],
               $16::timestamptz[],
               $17::timestamptz[],
               $18::timestamptz[],
               $19::timestamptz[],
               $20::text[]
             ) as u(
               id, subject_kind, product_id, author_display_name, author_email_hmac,
               author_email_key_id, verification_status, verification_method, verified_at, state,
               current_revision, published_revision, published_rating, edited_at, published_at,
               updated_at, source_updated_at, source_deleted_at, held_back_as
             )
             where r.tenant_id = $1 and r.id = u.id`,
            [
              tenantId,
              rows.map((r) => r.id),
              rows.map((r) => r.subjectKind),
              rows.map((r) => r.productId),
              rows.map((r) => r.authorDisplayName),
              rows.map((r) => r.authorEmailHmac),
              rows.map((r) => r.authorEmailKeyId),
              rows.map((r) => r.verificationStatus),
              rows.map((r) => r.verificationMethod),
              rows.map((r) => r.verifiedAtIso),
              rows.map((r) => r.state),
              rows.map((r) => r.currentRevision),
              rows.map((r) => r.publishedRevision),
              rows.map((r) => r.publishedRating),
              rows.map((r) => r.editedAtIso),
              rows.map((r) => r.publishedAtIso),
              rows.map((r) => r.updatedAtIso),
              rows.map((r) => r.sourceUpdatedAtIso),
              rows.map((r) => r.sourceDeletedAtIso),
              rows.map((r) => r.heldBackAs),
            ],
          );
        }

        if (heldBackOnly.size > 0) {
          await holdBackMany(
            db,
            tenantId,
            [...heldBackOnly.entries()].map(([reviewId, as]) => ({ reviewId, as })),
            { includeWaitingEdits: true },
          );
        }

        if (revisions.length > 0) {
          await db.query(
            `insert into review_revision (
               tenant_id, review_id, n, title, body, rating, body_hash, submitted_at, erased_at
             )
             select
               $1::uuid, u.review_id, u.n, u.title, u.body, u.rating, u.body_hash, u.submitted_at,
               u.erased_at
             from unnest(
               $2::uuid[],
               $3::int[],
               $4::text[],
               $5::text[],
               $6::smallint[],
               $7::text[],
               $8::timestamptz[],
               $9::timestamptz[]
             ) as u(review_id, n, title, body, rating, body_hash, submitted_at, erased_at)`,
            [
              tenantId,
              revisions.map((r) => r.reviewId),
              revisions.map((r) => r.n),
              revisions.map((r) => r.title),
              revisions.map((r) => r.body),
              revisions.map((r) => r.rating),
              revisions.map((r) => r.bodyHash),
              revisions.map((r) => r.submittedAtIso),
              revisions.map((r) => r.erasedAtIso),
            ],
          );
        }

        if (externalRefs.length > 0) {
          await db.query(
            `insert into review_external_ref (tenant_id, review_id, source, source_id)
             select $1::uuid, u.review_id, u.source, u.source_id
             from unnest($2::uuid[], $3::text[], $4::text[]) as u(review_id, source, source_id)
             on conflict do nothing`,
            [
              tenantId,
              externalRefs.map((r) => r.reviewId),
              externalRefs.map((r) => r.source),
              externalRefs.map((r) => r.sourceId),
            ],
          );
        }

        if (feedEntries.size > 0) {
          const entries = [...feedEntries.entries()];
          await db.query(
            `insert into feed_entry (review_id, tenant_id, updated_at)
             select u.review_id, $1::uuid, u.updated_at
             from unnest($2::uuid[], $3::timestamptz[]) as u(review_id, updated_at)
             on conflict (review_id) do nothing`,
            [tenantId, entries.map(([reviewId]) => reviewId), entries.map(([, atIso]) => atIso)],
          );
        }

        if (screeningResults.length > 0) {
          await db.query(
            `insert into screening_result (tenant_id, review_id, revision_n, state, at)
             select $1::uuid, u.review_id, u.revision_n, u.state::screening_state, u.at
             from unnest($2::uuid[], $3::int[], $4::text[], $5::timestamptz[])
               as u(review_id, revision_n, state, at)
             on conflict do nothing`,
            [
              tenantId,
              screeningResults.map((r) => r.reviewId),
              screeningResults.map((r) => r.revisionN),
              screeningResults.map((r) => r.state),
              screeningResults.map((r) => r.atIso),
            ],
          );
        }

        if (screeningFlags.length > 0) {
          await db.query(
            `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
             select $1::uuid, u.review_id, u.revision_n, u.check_kind::flag_check, u.span, u.created_at
             from unnest($2::uuid[], $3::int[], $4::text[], $5::text[], $6::timestamptz[])
               with ordinality as u(review_id, revision_n, check_kind, span, created_at, ord)
             order by u.ord`,
            [
              tenantId,
              screeningFlags.map((f) => f.reviewId),
              screeningFlags.map((f) => f.revisionN),
              screeningFlags.map((f) => f.checkKind),
              screeningFlags.map((f) => f.span),
              screeningFlags.map((f) => f.createdAtIso),
            ],
          );
        }

        if (decisions.length > 0) {
          await db.query(
            `insert into decision (
               tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
               actor_kind, actor_id, actor_role, rule, policy_version,
               state_before, state_after, reverts_decision_id, command_id, at
             )
             select
               $1::uuid, u.review_id, u.revision_n, 'review'::decision_scope,
               'publish'::decision_action, null, null, 'import'::decision_actor_kind,
               null, null, null, null, u.state_before::publication_state,
               'published'::publication_state, null, u.command_id, u.at
             from unnest($2::uuid[], $3::int[], $4::text[], $5::text[], $6::timestamptz[])
               with ordinality as u(review_id, revision_n, state_before, command_id, at, ord)
             order by u.ord
             on conflict (tenant_id, command_id) do nothing`,
            [
              tenantId,
              decisions.map((d) => d.reviewId),
              decisions.map((d) => d.revisionN),
              decisions.map((d) => d.stateBefore),
              decisions.map((d) => d.commandId),
              decisions.map((d) => d.atIso),
            ],
          );
        }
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
