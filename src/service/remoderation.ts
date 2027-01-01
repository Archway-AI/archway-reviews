// Re-moderation of reviews an overlapping export changed. The importer opens one item per review
// whose status, rating, text, merchant reply or disclosure differs from what is live here, and
// applies none of it. Items never change: a later export supersedes an item with a new one. A lead
// resolves each open item: keep what is live, accept the export's version, or hold the review
// offline. Listings never show a star rating (16 CFR 465): only whether it changed.
import { createHash } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { bodyHash } from "../domain/content.ts";
import { importedReplyShown, type ImportReplyPermission } from "../domain/csv-vendors.ts";
import type { Clock } from "../domain/deadline.ts";
import type { DecisionRecord } from "../domain/decision.ts";
import { ReviewError } from "../domain/errors.ts";
import { feedTransition } from "../domain/feed.ts";
import { importOutcome } from "../domain/import-status.ts";
import {
  heldBackAs,
  placementConflicts,
  placementOf,
  publicationTransition,
  type HeldBackAs,
} from "../domain/publication.ts";
import { runScreening, screeningTransition } from "../domain/screening.ts";
import { isUuid } from "../domain/uuid.ts";
import { refreshStoreRatingSummary } from "../store/checkout-cro.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { restrictedReplies } from "../store/import-reply-restrictions.ts";
import { insertDecision, revisionWasRejected } from "../store/decisions.ts";
import { enqueue, type OutboxCause } from "../store/outbox.ts";
import {
  feedState,
  holdBack,
  insertRevision,
  insertScreening,
  lockReview,
  setFeedState,
  setReviewState,
  type ReviewRow,
} from "../store/reviews.ts";
import { activePolicy, assertTenantActive } from "../store/tenants.ts";
import type { ReviewLifecycleEvent, ReviewPublishedLifecycleEvent } from "./review-core.ts";

export const REMODERATION_RESOLUTIONS = [
  "keep_existing",
  "accept_incoming",
  "hold_offline",
] as const;
export type RemoderationResolution = (typeof REMODERATION_RESOLUTIONS)[number];

export function isRemoderationResolution(value: unknown): value is RemoderationResolution {
  return (REMODERATION_RESOLUTIONS as readonly unknown[]).includes(value);
}

export const REMODERATION_LIMITS = {
  defaultLimit: 20,
  maxLimit: 100,
  maxOffset: 10_000,
  maxBulk: 100,
} as const;

export type ConflictKind = "status" | "rating" | "content" | "reply" | "multiple";
export type Affiliation = "none" | "employee" | "affiliated";

/** One open item as a moderator sees it. It carries no star rating, only whether it changed. */
export interface RemoderationItemView {
  readonly id: string;
  readonly reviewId: string;
  readonly importBatchId: string;
  readonly conflictKind: ConflictKind;
  readonly sourceStatusBefore: string;
  readonly sourceStatusAfter: string;
  readonly createdAt: Date;
  /** The review revision the item was opened against. Null on items older than migration 0075. */
  readonly expectedReviewRevision: number | null;
  /** The review's revision now. A resolution pins this one, the revision the person looks at. */
  readonly currentReviewRevision: number;
  /**
   * True when the review has an undecided buyer edit waiting in the moderation queue (`current` >
   * `published` and not rejected). Accepting incoming text or rating changes is refused until that
   * edit receives an explicit moderation decision.
   */
  readonly pendingEditAwaitingModeration?: boolean;
  /** The review as it is live: text from its approved revision, the one the export was compared with. */
  readonly review: {
    readonly state: string;
    readonly subjectKind: "product" | "store";
    readonly productId: string | null;
    readonly authorName: string | null;
    readonly title: string | null;
    readonly body: string | null;
    readonly reply: { readonly body: string; readonly shownOnSite: boolean } | null;
    readonly incentiveDisclosed: boolean;
    readonly affiliation: Affiliation;
  };
  /** The export's version. Text and reply are present only when they changed. */
  readonly incoming: {
    readonly textChanged: boolean;
    readonly title: string | null;
    readonly body: string | null;
    readonly reply: {
      readonly body: string;
      /** True only when accepting would show it on the storefront. */
      readonly public: boolean | null;
      readonly permission: ImportReplyPermission | null;
      readonly postedAt: Date | null;
    } | null;
    /** Set only when the export adds or changes a disclosure. */
    readonly disclosure: {
      readonly incentiveDisclosed: boolean | null;
      readonly incentiveKind: string | null;
      readonly affiliation: Affiliation | null;
    } | null;
  };
  /** The export's star rating differs from the live one. The ratings themselves are never sent. */
  readonly incomingRatingChanged: boolean;
}

export interface RemoderationResult {
  readonly id: string;
  readonly reviewId: string;
  readonly resolution: RemoderationResolution;
  /** The review's state as stored when the resolution committed. */
  readonly reviewState: string;
  /** The review's revision when the resolution committed. */
  readonly currentReviewRevision: number;
  /**
   * A person wrote, edited or emailed the reply the export's reply would replace. It stays as it
   * is, and the export's reply is stored beside it, not shown on the storefront.
   */
  readonly replyPreserved?: true;
}

export interface RemoderationService {
  listOpen(
    tenantId: string,
    options?: { readonly limit?: number; readonly offset?: number },
  ): Promise<readonly RemoderationItemView[]>;
  countOpen?(tenantId: string): Promise<number>;
  /**
   * `expectedReviewRevision` is the revision the person looked at. When the review has moved on,
   * the resolution is refused with `stale_revision`.
   */
  resolve(
    tenantId: string,
    itemId: string,
    resolution: RemoderationResolution,
    actor: Actor,
    options?: { readonly expectedReviewRevision?: number },
  ): Promise<RemoderationResult>;
  /** Resolves up to 100 items in one transaction: all of them, or none. */
  bulkResolve(
    tenantId: string,
    itemIds: readonly string[],
    resolution: RemoderationResolution,
    actor: Actor,
    options?: { readonly expectedReviewRevisions?: Readonly<Record<string, number>> },
  ): Promise<readonly RemoderationResult[]>;
}

export interface RemoderationServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  /** Post-commit, for each review a resolution published. The same event a moderator's publish sends. */
  readonly onReviewEvent?: (event: ReviewLifecycleEvent) => void | Promise<void>;
  /**
   * In the resolution's transaction, for each review it published, before the commit: what it
   * writes commits with the publish decision or not at all. A throw rolls the resolution back.
   */
  readonly onReviewPublishedInTx?: (db: Db, event: ReviewPublishedLifecycleEvent) => Promise<void>;
}

interface ItemRow {
  readonly id: string;
  readonly reviewId: string;
  readonly resolvedAt: Date | null;
  readonly supersededAt: Date | null;
  readonly expectedReviewRevision: number | null;
  readonly sourceStatusAfter: string;
  readonly incomingRating: number | null;
  readonly incomingTitle: string | null;
  readonly incomingBody: string | null;
  readonly incomingReplyBody: string | null;
  readonly incomingReplyPermission: ImportReplyPermission | null;
  readonly incomingReplyPublic: boolean | null;
  readonly incomingReplyPostedAt: Date | null;
  readonly targetReplyId: string | null;
  readonly targetReplyEditedAt: Date | null;
  readonly incomingIncentiveDisclosed: boolean | null;
  readonly incomingIncentiveKind: string | null;
  readonly incomingAffiliation: Affiliation | null;
}

type Person = Extract<Actor, { kind: "person" }>;

/** An item a person can still resolve: open, current, on a review that is not erased. */
const OPEN_ITEM = `m.resolved_at is null and m.superseded_at is null and r.state <> 'erased'
  and r.scrubbed_at is null`;
type Published = Omit<ReviewPublishedLifecycleEvent, "kind">;

function checkedPage(options: { readonly limit?: number; readonly offset?: number }) {
  const limit = options.limit ?? REMODERATION_LIMITS.defaultLimit;
  const offset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > REMODERATION_LIMITS.maxLimit ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > REMODERATION_LIMITS.maxOffset
  )
    throw new ReviewError("invalid_command");
  return { limit, offset };
}

async function lockedReview(db: Db, tenantId: string, reviewId: string): Promise<ReviewRow> {
  const review = await lockReview(db, tenantId, reviewId);
  if (!review) throw new ReviewError("not_found");
  return review;
}

/**
 * A person's publish decision of the current revision, the way a moderator's publish writes one.
 * The caller has checked that the revision was never rejected.
 */
async function publish(
  db: Db,
  review: ReviewRow,
  actor: Person,
  commandId: string,
  now: Date,
): Promise<DecisionRecord> {
  const event = review.state === "published" ? "publish_revision" : "publish";
  const step = publicationTransition(review.state, event, "person");
  if (!step.ok) throw new ReviewError(step.error);
  // Pending media keeps waiting for a decision by media ID: accepting an export approves none.
  await setReviewState(db, {
    review,
    state: step.to,
    publishedRevision: review.currentRevision,
    publishedAt: event === "publish",
    now,
  });
  const decision = await insertDecision(db, review.tenantId, {
    reviewId: review.id,
    revisionN: review.currentRevision,
    scope: event === "publish_revision" ? "revision" : "review",
    action: "publish",
    reason: null,
    evidence: null,
    actor: { kind: "person", id: actor.id, role: actor.role, rule: null, policyVersion: null },
    stateBefore: review.state,
    stateAfter: step.to,
    revertsDecisionId: null,
    commandId,
    at: now,
  });
  await refresh(db, review, event, decision.id, now);
  return decision;
}

/**
 * Takes a review off the storefront and marks it held back, so only a person's decision can put
 * it back and the deadline sweep never does. A source hold is not a moderation decision under
 * 16 CFR 465.7, so it writes no decision. The resolved item records who held it and when.
 */
async function holdOffline(db: Db, review: ReviewRow, mark: HeldBackAs, now: Date): Promise<void> {
  if (review.state !== "published") {
    await holdBack(db, review.tenantId, review.id, mark);
    return;
  }
  await setReviewState(db, {
    review,
    state: "unpublished",
    publishedRevision: review.publishedRevision,
    publishedAt: false,
    now,
  });
  await db.query(`update review set held_back_as = $3 where tenant_id = $1 and id = $2`, [
    review.tenantId,
    review.id,
    mark,
  ]);
  if (review.subjectKind === "product") {
    const current = await feedState(db, review.id);
    const next = current && feedTransition(current, "remove_withdrawn");
    if (next?.ok && next.to !== current)
      await setFeedState(db, { reviewId: review.id, state: next.to, now });
  }
  await refresh(db, review, "unpublish", null, now);
}

/** Storefront, metafield, CDN and rating jobs for the change, and the store's rating summary. */
async function refresh(
  db: Db,
  review: ReviewRow,
  cause: OutboxCause,
  decisionId: string | null,
  now: Date,
): Promise<void> {
  await enqueue(db, {
    tenantId: review.tenantId,
    reviewId: review.id,
    productId: review.productId,
    cause,
    decisionId,
    now,
  });
  if (cause !== "publish_revision" || decisionId !== null)
    await refreshStoreRatingSummary(db, review.tenantId, now);
}

/**
 * Stores the export's text and rating as the review's next revision, screened like any edit. The
 * item holds only what differs from the review's approved revision, the published one when there
 * is one, so everything else comes from that revision and never from a buyer's edit that waits for
 * moderation or was rejected. `fresh` writes a revision even when nothing changed, so a review that
 * goes back to waiting gets a new screening and a deadline that counts from now. A fresh revision
 * never carries the text a moderator rejected, so the deadline cannot publish it. Says whether it
 * wrote.
 */
async function acceptRevision(
  db: Db,
  review: ReviewRow,
  item: ItemRow,
  now: Date,
  fresh: boolean,
  currentRejected: boolean,
  hasPendingEdit: boolean,
): Promise<boolean> {
  const base = review.publishedRevision ?? review.currentRevision;
  const { rows } = await db.query<{
    n: number;
    title: string | null;
    body: string;
    rating: number;
    authorName: string | null;
  }>(
    `select v.n, v.title, v.body, v.rating, r.author_display_name as "authorName"
     from review r join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
       and v.n = any($3::int[])
     where r.tenant_id = $1 and r.id = $2`,
    [review.tenantId, review.id, [base, review.currentRevision]],
  );
  const approved = rows.find((row) => row.n === base);
  if (!approved) throw new ReviewError("illegal_transition");
  const rejected = currentRejected
    ? rows.find((row) => row.n === review.currentRevision)
    : undefined;
  // `incoming_body` is set exactly when the text changed, so its title, even an empty one, counts.
  let title = item.incomingBody === null ? approved.title : item.incomingTitle;
  let body = item.incomingBody ?? approved.body;
  if (fresh && rejected && title === rejected.title && body === rejected.body) {
    title = approved.title;
    body = approved.body;
  }
  const rating = item.incomingRating ?? approved.rating;
  if (!fresh && title === approved.title && body === approved.body && rating === approved.rating)
    return false;
  // A pending buyer edit cannot be silently displaced by advancing `current_revision` and
  // `published_revision` past it. Reply-only and disclosure-only changes return false above.
  if (hasPendingEdit)
    throw new ReviewError("command_conflict", { reason: "pending_edit_requires_decision" });
  const n = review.currentRevision + 1;
  await insertRevision(db, {
    tenantId: review.tenantId,
    reviewId: review.id,
    n,
    content: { title, body, rating },
    hash: bodyHash(body),
    now,
  });
  const policy = await activePolicy(db, review.tenantId);
  const findings = runScreening(
    { title, body, authorName: approved.authorName },
    policy.config.checks,
    { duplicate: false },
  );
  const created = screeningTransition("none", "create");
  const finished = screeningTransition(
    created.ok ? created.to : "none",
    findings.length > 0 ? "finish_flagged" : "finish_clean",
  );
  if (!finished.ok || finished.to === "not_run" || finished.to === "not_applicable")
    throw new Error("screening machine refused a run that must be legal");
  await insertScreening(db, {
    tenantId: review.tenantId,
    reviewId: review.id,
    n,
    state: finished.to,
    findings,
    now,
  });
  return true;
}

interface ReplyOnReview {
  readonly reviewId: string;
  readonly productId: string | null;
  readonly variantId: string | null;
  readonly body: string;
}

/** The reviews whose reply text here a saved private or email-only restriction covers. */
async function restrictedOn(
  db: Db,
  tenantId: string,
  replies: readonly ReplyOnReview[],
): Promise<ReadonlySet<string>> {
  const digests = replies.map(({ body }) =>
    createHash("sha256").update(body, "utf8").digest("hex"),
  );
  const blocked = await restrictedReplies(
    db,
    tenantId,
    replies.map((reply, i) => ({
      id: reply.reviewId,
      source: "",
      sourceId: null,
      productId: reply.productId,
      variantId: reply.variantId,
      digest: digests[i]!,
    })),
  );
  return new Set(
    replies
      .filter((reply, i) => blocked.get(reply.reviewId)?.has(digests[i]!) === true)
      .map((reply) => reply.reviewId),
  );
}

/** A saved private or email-only restriction covers this reply text on this review. */
async function replyRestricted(db: Db, review: ReviewRow, body: string): Promise<boolean> {
  const { rows } = await db.query<{ variantId: string | null }>(
    `select variant_id as "variantId" from review where tenant_id = $1 and id = $2`,
    [review.tenantId, review.id],
  );
  const reply = {
    reviewId: review.id,
    productId: review.productId,
    variantId: rows[0]?.variantId ?? null,
    body,
  };
  return (await restrictedOn(db, review.tenantId, [reply])).has(review.id);
}

/** The import wrote this reply and no person edited or emailed it, so an export may replace it. */
const importOwned = (reply: string) =>
  `(${reply}.author_id = 'import' and not ${reply}.emailed and ${reply}.edited_at is null)`;

type ReplyOutcome = "none" | "replaced" | "added" | "preserved";

/**
 * Applies the export's reply. It replaces the reply the item was opened against only when that
 * reply is still the import's own: written by the import, never emailed and never edited. A reply
 * a person wrote, edited or emailed stays exactly as it is, and the export's reply is stored
 * beside it, hidden from the storefront. The storefront shows the export's reply only under the
 * import's own rule, rechecked now against saved restrictions, and only where the replaced reply
 * was shown. Unspecified visibility is private.
 */
async function acceptReply(
  db: Db,
  review: ReviewRow,
  item: ItemRow,
  now: Date,
): Promise<ReplyOutcome> {
  const body = item.incomingReplyBody;
  if (body === null) return "none";
  const shown =
    item.incomingReplyPublic === true &&
    importedReplyShown({
      permission: item.incomingReplyPermission ?? "unspecified",
      held: false,
      restricted: await replyRestricted(db, review, body),
    });
  const { rows } =
    item.targetReplyId === null
      ? { rows: [] }
      : await db.query<{ importOwned: boolean }>(
          `select ${importOwned("reply")} as "importOwned"
           from reply where tenant_id = $1 and review_id = $2 and id = $3 for update`,
          [review.tenantId, review.id, item.targetReplyId],
        );
  const target = rows[0];
  if (target?.importOwned && item.targetReplyEditedAt === null) {
    // Hiding a reply marks no edit, so a hidden reply may be a person's choice. Accepting can
    // hide the reply, never show one that is hidden.
    await db.query(
      `update reply set body = $4, shown_on_site = shown_on_site and $5
       where tenant_id = $1 and review_id = $2 and id = $3`,
      [review.tenantId, review.id, item.targetReplyId, body, shown],
    );
    await db.query(`update review set updated_at = $3 where tenant_id = $1 and id = $2`, [
      review.tenantId,
      review.id,
      now,
    ]);
    return "replaced";
  }
  const preserved = target !== undefined;
  await db.query(
    `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
     values ($1, $2, $3, false, $4, 'import', $5)`,
    [review.tenantId, review.id, shown && !preserved, body, item.incomingReplyPostedAt ?? now],
  );
  if (!preserved) {
    await db.query(`update review set updated_at = $3 where tenant_id = $1 and id = $2`, [
      review.tenantId,
      review.id,
      now,
    ]);
  }
  return preserved ? "preserved" : "added";
}

/**
 * Applies a disclosure the export adds or retypes: an incentive the review did not disclose, a
 * different kind of incentive, or an employee or affiliated reviewer. An existing disclosure is
 * never removed here. An offer of this store's own program is stronger evidence than the export:
 * its kind and data stay, and only its disclosure is added.
 */
const DISCLOSED = `coalesce((incentive ->> 'disclosed')::boolean, false)`;

async function acceptDisclosure(
  db: Db,
  review: ReviewRow,
  item: ItemRow,
  actor: Person,
  now: Date,
): Promise<boolean> {
  let changed = false;
  if (item.incomingIncentiveDisclosed === true && item.incomingIncentiveKind !== null) {
    const incentive = await db.query(
      // The same rule as `DISCLOSED_INCENTIVE` in the incentives store: keep an offer's data.
      `update review set incentive = case
           when incentive ? 'offerRef' or (not ${DISCLOSED} and incentive ->> 'kind' in ('product', 'free_product'))
             then incentive || jsonb_build_object('disclosed', true)
           else coalesce(incentive, '{}'::jsonb) || jsonb_build_object('kind', $3::text, 'disclosed', true)
         end,
         updated_at = $4
       where tenant_id = $1 and id = $2
         and not (${DISCLOSED} and (incentive ? 'offerRef' or incentive ->> 'kind' = $3))`,
      [review.tenantId, review.id, item.incomingIncentiveKind, now],
    );
    changed = (incentive.rowCount ?? 0) > 0;
  }
  if (item.incomingAffiliation !== null && item.incomingAffiliation !== "none") {
    const commandHash = createHash("sha256").update(`remoderation:${item.id}`).digest("hex");
    const affiliation = await db.query(
      `with previous as (
         select affiliation from review where tenant_id = $1 and id = $2
       ), updated as (
         update review set affiliation = $3::affiliation_kind, updated_at = $4
         where tenant_id = $1 and id = $2 and affiliation <> $3::affiliation_kind
         returning id
       )
       insert into review_affiliation_change
         (tenant_id, review_id, affiliation_before, affiliation_after, reason, actor_id,
          actor_role, command_id_hash, at)
       select $1, updated.id, previous.affiliation, $3::affiliation_kind,
         'Accepted from an overlapping export', $5, $6, $7, $4
       from updated, previous`,
      [
        review.tenantId,
        review.id,
        item.incomingAffiliation,
        now,
        actor.id,
        actor.role,
        commandHash,
      ],
    );
    changed ||= (affiliation.rowCount ?? 0) > 0;
  }
  return changed;
}

/**
 * Takes a published review back to timed moderation, the way the export's `pending` asks: off
 * the storefront and not held back, so the deadline sweep decides it unless a person does first.
 * The caller has written a fresh revision, so the deadline counts from now. A review that is
 * already offline stays as it is: accepting never starts the clock on a review held back.
 */
async function backToPending(db: Db, review: ReviewRow, now: Date): Promise<void> {
  await setReviewState(db, {
    review,
    state: "pending",
    publishedRevision: null,
    publishedAt: false,
    now,
  });
  await db.query(`update review set held_back_as = null where tenant_id = $1 and id = $2`, [
    review.tenantId,
    review.id,
  ]);
  if (review.subjectKind === "product") {
    const current = await feedState(db, review.id);
    const next = current && feedTransition(current, "remove_withdrawn");
    if (next?.ok && next.to !== current)
      await setFeedState(db, { reviewId: review.id, state: next.to, now });
  }
  await refresh(db, review, "unpublish", null, now);
}

async function publishedEvent(
  db: Db,
  review: ReviewRow,
  decision: DecisionRecord,
): Promise<Published> {
  const { rows } = await db.query<{
    customerId: string | null;
    verifiedBuyer: boolean;
    incentiveDisclosed: boolean;
    hasMedia: boolean;
  }>(
    `select r.author_customer_id as "customerId",
       (r.app_verification_status = 'verified_buyer') as "verifiedBuyer",
       coalesce((r.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
       exists (select 1 from review_media m where m.tenant_id = r.tenant_id
               and m.review_id = r.id and m.status = 'published') as "hasMedia"
     from review r where r.tenant_id = $1 and r.id = $2`,
    [review.tenantId, review.id],
  );
  const detail = rows[0];
  return {
    tenantId: review.tenantId,
    reviewId: review.id,
    decisionId: decision.id,
    productId: review.productId,
    customerId: detail?.customerId ?? null,
    verifiedBuyer: detail?.verifiedBuyer ?? false,
    incentiveDisclosed: detail?.incentiveDisclosed ?? false,
    hasMedia: detail?.hasMedia ?? false,
  };
}

async function resolveInTx(
  db: Db,
  tenantId: string,
  itemId: string,
  resolution: RemoderationResolution,
  actor: Person,
  now: Date,
  expectedRevision: number | undefined,
  onPublishedInTx: RemoderationServiceDeps["onReviewPublishedInTx"],
): Promise<{ result: RemoderationResult; published: Published | null }> {
  if (!isUuid(itemId)) throw new ReviewError("not_found");
  // The review first, as the importer locks it, then the item.
  const owner = await db.query<{ reviewId: string }>(
    `select review_id as "reviewId" from remoderation_item where tenant_id = $1 and id = $2`,
    [tenantId, itemId],
  );
  const reviewId = owner.rows[0]?.reviewId;
  if (!reviewId) throw new ReviewError("not_found");
  let review = await lockedReview(db, tenantId, reviewId);
  const { rows } = await db.query<ItemRow>(
    `select id, review_id as "reviewId", resolved_at as "resolvedAt",
       superseded_at as "supersededAt", expected_review_revision as "expectedReviewRevision",
       source_status_after as "sourceStatusAfter", incoming_rating as "incomingRating",
       incoming_title as "incomingTitle", incoming_body as "incomingBody",
       incoming_reply_body as "incomingReplyBody",
       incoming_reply_permission as "incomingReplyPermission",
       incoming_reply_public as "incomingReplyPublic",
       incoming_reply_posted_at as "incomingReplyPostedAt",
       target_reply_id as "targetReplyId", target_reply_edited_at as "targetReplyEditedAt",
       incoming_incentive_disclosed as "incomingIncentiveDisclosed",
       incoming_incentive_kind as "incomingIncentiveKind",
       incoming_affiliation as "incomingAffiliation"
     from remoderation_item where tenant_id = $1 and id = $2 for update`,
    [tenantId, itemId],
  );
  const item = rows[0];
  if (!item) throw new ReviewError("not_found");
  if (item.resolvedAt !== null)
    throw new ReviewError("command_conflict", { reason: "remoderation_item_resolved" });
  if (item.supersededAt !== null)
    throw new ReviewError("command_conflict", { reason: "remoderation_superseded" });
  if (resolution !== "keep_existing" && review.state === "erased")
    throw new ReviewError("illegal_transition");
  // Every export status lands in one of three places. See `importOutcome`.
  const target = importOutcome(item.sourceStatusAfter);
  const moves = placementConflicts(placementOf(review.state, review.heldBackAs), target);
  // The revision the person looked at binds every resolution. The one the item was opened
  // against also binds accepting the export's version, which would overwrite a newer edit.
  // Keeping or holding offline is safe against any revision, so a stale item can still be closed.
  const pins = [
    expectedRevision,
    resolution === "accept_incoming" ? item.expectedReviewRevision : null,
  ];
  if (pins.some((pin) => pin !== undefined && pin !== null && pin !== review.currentRevision))
    throw new ReviewError("stale_revision");
  // An item opened before revisions were kept pins nothing. Accepting one that overwrites the
  // review's text, rating or place needs the revision the person looked at.
  const overwrites = item.incomingBody !== null || item.incomingRating !== null || moves;
  if (
    resolution === "accept_incoming" &&
    item.expectedReviewRevision === null &&
    expectedRevision === undefined &&
    overwrites
  )
    throw new ReviewError("stale_revision", { reason: "expected_review_revision_required" });

  let published: Published | null = null;
  let reply: ReplyOutcome = "none";
  const mark = heldBackAs(item.sourceStatusAfter) ?? "hidden";
  if (resolution === "hold_offline") {
    await holdOffline(db, review, mark, now);
  } else if (resolution === "accept_incoming") {
    if (
      moves &&
      target === "published" &&
      (review.state === "rejected" || review.state === "unpublished")
    )
      // Only a person's decision in moderation can publish it again.
      throw new ReviewError("illegal_transition", { reason: "review_decided_offline" });
    // A reply or a disclosure never decides the review: only new text or a new place publishes.
    const rejected = await revisionWasRejected(db, review.id, review.currentRevision);
    const hasPendingEdit =
      review.publishedRevision !== null &&
      review.currentRevision > review.publishedRevision &&
      !rejected;
    // Only a live review goes back to waiting. It gets a fresh revision, so its deadline restarts.
    const requeue = moves && target === "pending" && review.state === "published";
    const wrote = await acceptRevision(db, review, item, now, requeue, rejected, hasPendingEdit);
    reply = await acceptReply(db, review, item, now);
    const disclosed = await acceptDisclosure(db, review, item, actor, now);
    review = await lockedReview(db, tenantId, reviewId);
    if (target === "published" && (wrote || moves)) {
      // A revision this resolution wrote is the export's text the person accepted. Any other is
      // published only when it was never rejected.
      if (!wrote && rejected)
        throw new ReviewError("illegal_transition", { reason: "revision_rejected" });
      const decision = await publish(db, review, actor, `remoderation:${item.id}`, now);
      if (decision.stateBefore !== "published") {
        published = await publishedEvent(db, review, decision);
        await onPublishedInTx?.(db, { kind: "review.published", ...published });
      }
    } else if (requeue) {
      await backToPending(db, review, now);
    } else if (moves && target === "held") {
      await holdOffline(db, review, mark, now);
    } else if ((reply !== "none" || disclosed) && review.state === "published") {
      await refresh(db, review, "publish_revision", null, now);
    }
  }
  await db.query(
    `update remoderation_item set resolved_at = $3, resolution = $4, resolved_by = $5
     where tenant_id = $1 and id = $2`,
    [tenantId, itemId, now, resolution, actor.id],
  );
  const stored = await db.query<{ state: string; currentRevision: number }>(
    `select state::text, current_revision as "currentRevision" from review
     where tenant_id = $1 and id = $2`,
    [tenantId, reviewId],
  );
  return {
    result: {
      id: itemId,
      reviewId,
      resolution,
      reviewState: stored.rows[0]?.state ?? review.state,
      currentReviewRevision: stored.rows[0]?.currentRevision ?? review.currentRevision,
      ...(reply === "preserved" ? { replyPreserved: true as const } : {}),
    },
    published,
  };
}

function checkedRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new ReviewError("invalid_command", { field: "expectedReviewRevision" });
  return value as number;
}

export function createRemoderationService(deps: RemoderationServiceDeps): RemoderationService {
  const { pool, clock } = deps;

  async function announce(events: readonly (Published | null)[]): Promise<void> {
    if (!deps.onReviewEvent) return;
    for (const event of events) {
      if (!event) continue;
      await Promise.resolve(deps.onReviewEvent({ kind: "review.published", ...event })).catch(
        () => {},
      );
    }
  }

  async function resolveMany(
    tenantId: string,
    itemIds: readonly string[],
    resolution: RemoderationResolution,
    actor: Actor,
    expected: ReadonlyMap<string, number>,
  ): Promise<readonly RemoderationResult[]> {
    requireLead(actor);
    if (!isRemoderationResolution(resolution)) throw new ReviewError("invalid_command");
    const now = clock.now();
    const outcomes = await withTenantTransaction(pool, tenantId, async (db) => {
      await assertTenantActive(db, tenantId);
      // Lock reviews in id order, so two bulk resolutions cannot wait on each other.
      const { rows } = await db.query<{ id: string; reviewId: string }>(
        `select id, review_id as "reviewId" from remoderation_item
         where tenant_id = $1 and id = any($2::uuid[])`,
        [tenantId, itemIds.filter(isUuid)],
      );
      const reviewOf = new Map(rows.map((row) => [row.id, row.reviewId]));
      const ordered = itemIds.toSorted((a, b) =>
        (reviewOf.get(a) ?? a).localeCompare(reviewOf.get(b) ?? b),
      );
      const done = new Map<string, Awaited<ReturnType<typeof resolveInTx>>>();
      for (const itemId of ordered)
        done.set(
          itemId,
          await resolveInTx(
            db,
            tenantId,
            itemId,
            resolution,
            actor,
            now,
            expected.get(itemId),
            deps.onReviewPublishedInTx,
          ),
        );
      return itemIds.map((itemId) => done.get(itemId)!);
    });
    await announce(outcomes.map((o) => o.published));
    return outcomes.map((o) => o.result);
  }

  return {
    async listOpen(tenantId, options = {}) {
      const { limit, offset } = checkedPage(options);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { rows } = await db.query<{
          id: string;
          reviewId: string;
          importBatchId: string;
          conflictKind: ConflictKind;
          sourceStatusBefore: string;
          sourceStatusAfter: string;
          createdAt: Date;
          state: string;
          subjectKind: "product" | "store";
          productId: string | null;
          variantId: string | null;
          authorName: string | null;
          title: string | null;
          body: string | null;
          replyBody: string | null;
          replyShown: boolean | null;
          incomingTitle: string | null;
          incomingBody: string | null;
          incomingReplyBody: string | null;
          incomingReplyPermission: ImportReplyPermission | null;
          incomingReplyPublic: boolean | null;
          incomingReplyPostedAt: Date | null;
          targetReplyShows: boolean;
          incomingRatingChanged: boolean;
          expectedReviewRevision: number | null;
          currentReviewRevision: number;
          pendingEditAwaitingModeration: boolean;
          incentiveDisclosed: boolean;
          affiliation: Affiliation;
          incomingIncentiveDisclosed: boolean | null;
          incomingIncentiveKind: string | null;
          incomingAffiliation: Affiliation | null;
        }>(
          // The ratings are compared here and never selected.
          `select m.id, m.review_id as "reviewId", m.import_batch_id as "importBatchId",
             m.conflict_kind as "conflictKind", m.source_status_before as "sourceStatusBefore",
             m.source_status_after as "sourceStatusAfter", m.created_at as "createdAt",
             r.state::text as state, r.subject_kind::text as "subjectKind",
             r.product_id as "productId", r.variant_id as "variantId",
             r.author_display_name as "authorName", v.title, v.body,
             p.body as "replyBody", p.shown_on_site as "replyShown",
             m.incoming_title as "incomingTitle", m.incoming_body as "incomingBody",
             m.incoming_reply_body as "incomingReplyBody",
             m.incoming_reply_permission as "incomingReplyPermission",
             m.incoming_reply_public as "incomingReplyPublic",
             m.incoming_reply_posted_at as "incomingReplyPostedAt",
             (m.target_reply_id is null or t.id is null
               or (${importOwned("t")} and m.target_reply_edited_at is null and t.shown_on_site))
               as "targetReplyShows",
             m.expected_review_revision as "expectedReviewRevision",
             r.current_revision as "currentReviewRevision",
             (r.published_revision is not null
               and r.current_revision > r.published_revision
               and not exists (
                 select 1 from decision d
                 where d.tenant_id = r.tenant_id and d.review_id = r.id
                   and d.revision_n = r.current_revision and d.action = 'reject'
               )) as "pendingEditAwaitingModeration",
             coalesce((r.incentive->>'disclosed')::boolean, false) as "incentiveDisclosed",
             r.affiliation::text as affiliation,
             m.incoming_incentive_disclosed as "incomingIncentiveDisclosed",
             m.incoming_incentive_kind as "incomingIncentiveKind",
             m.incoming_affiliation as "incomingAffiliation",
             (m.incoming_rating is not null and m.incoming_rating is distinct from v.rating)
               as "incomingRatingChanged"
           from remoderation_item m
           join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
           left join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
             and v.n = coalesce(r.published_revision, r.current_revision)
           left join lateral (
             select body, shown_on_site from reply
             where tenant_id = r.tenant_id and review_id = r.id
             order by posted_at desc, id desc limit 1
           ) p on true
           left join reply t on t.tenant_id = m.tenant_id and t.review_id = m.review_id
             and t.id = m.target_reply_id
           where m.tenant_id = $1 and ${OPEN_ITEM}
           order by m.created_at desc, m.id
           limit $2 offset $3`,
          [tenantId, limit, offset],
        );
        // The storefront rule `acceptReply` applies: the import's own, rechecked against saved
        // restrictions, and never over a reply that is hidden or a person wrote, edited or emailed.
        const showable = rows.filter(
          (row) =>
            row.incomingReplyBody !== null &&
            row.incomingReplyPublic === true &&
            row.targetReplyShows &&
            importedReplyShown({
              permission: row.incomingReplyPermission ?? "unspecified",
              held: false,
              restricted: false,
            }),
        );
        const restricted = await restrictedOn(
          db,
          tenantId,
          showable.map((row) => ({ ...row, body: row.incomingReplyBody! })),
        );
        const shown = new Set(
          showable.filter((row) => !restricted.has(row.reviewId)).map((row) => row.id),
        );
        return rows.map((row): RemoderationItemView => ({
          id: row.id,
          reviewId: row.reviewId,
          importBatchId: row.importBatchId,
          conflictKind: row.conflictKind,
          sourceStatusBefore: row.sourceStatusBefore,
          sourceStatusAfter: row.sourceStatusAfter,
          createdAt: row.createdAt,
          expectedReviewRevision: row.expectedReviewRevision,
          currentReviewRevision: row.currentReviewRevision,
          pendingEditAwaitingModeration: row.pendingEditAwaitingModeration,
          review: {
            state: row.state,
            subjectKind: row.subjectKind,
            productId: row.productId,
            authorName: row.authorName,
            title: row.title,
            body: row.body,
            reply:
              row.replyBody === null
                ? null
                : { body: row.replyBody, shownOnSite: row.replyShown === true },
            incentiveDisclosed: row.incentiveDisclosed,
            affiliation: row.affiliation,
          },
          incoming: {
            textChanged: row.incomingBody !== null,
            title: row.incomingTitle,
            body: row.incomingBody,
            reply:
              row.incomingReplyBody === null
                ? null
                : {
                    body: row.incomingReplyBody,
                    public: row.incomingReplyPublic === null ? null : shown.has(row.id),
                    permission: row.incomingReplyPermission,
                    postedAt: row.incomingReplyPostedAt,
                  },
            disclosure:
              row.incomingIncentiveDisclosed === null && row.incomingAffiliation === null
                ? null
                : {
                    incentiveDisclosed: row.incomingIncentiveDisclosed,
                    incentiveKind: row.incomingIncentiveKind,
                    affiliation: row.incomingAffiliation,
                  },
          },
          incomingRatingChanged: row.incomingRatingChanged,
        }));
      });
    },

    async countOpen(tenantId) {
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const { rows } = await db.query<{ n: number }>(
          `select count(*)::int as n
           from remoderation_item m
           join review r on r.tenant_id = m.tenant_id and r.id = m.review_id
           where m.tenant_id = $1 and ${OPEN_ITEM}`,
          [tenantId],
        );
        return rows[0]?.n ?? 0;
      });
    },

    async resolve(tenantId, itemId, resolution, actor, options = {}) {
      const expected = new Map<string, number>();
      if (options.expectedReviewRevision !== undefined)
        expected.set(itemId, checkedRevision(options.expectedReviewRevision));
      const [result] = await resolveMany(tenantId, [itemId], resolution, actor, expected);
      return result!;
    },

    async bulkResolve(tenantId, itemIds, resolution, actor, options = {}) {
      if (
        !Array.isArray(itemIds) ||
        itemIds.length === 0 ||
        itemIds.length > REMODERATION_LIMITS.maxBulk ||
        new Set(itemIds).size !== itemIds.length ||
        !itemIds.every((id) => typeof id === "string" && isUuid(id))
      )
        throw new ReviewError("invalid_command");
      const revisions = options.expectedReviewRevisions ?? {};
      if (typeof revisions !== "object" || revisions === null || Array.isArray(revisions))
        throw new ReviewError("invalid_command", { field: "expectedReviewRevisions" });
      const expected = new Map<string, number>();
      for (const [id, revision] of Object.entries(revisions)) {
        if (!itemIds.includes(id))
          throw new ReviewError("invalid_command", { field: "expectedReviewRevisions" });
        expected.set(id, checkedRevision(revision));
      }
      return resolveMany(tenantId, itemIds, resolution, actor, expected);
    },
  };
}
