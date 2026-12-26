import type { CampaignCounts, CampaignStatus, RecipientStatus } from "../domain/sampling.ts";
import type { Db } from "./db.ts";

type Q = Pick<Db, "query">;

export interface CampaignRow {
  readonly id: string;
  readonly name: string;
  readonly productIds: string[];
  readonly disclosureText: string;
  readonly inviteDelayDays: number;
  readonly status: CampaignStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly activatedAt: Date | null;
  readonly completedAt: Date | null;
  readonly cancelledAt: Date | null;
}

const CAMPAIGN_COLUMNS = `
  id, name, product_ids as "productIds", disclosure_text as "disclosureText",
  invite_delay_days as "inviteDelayDays", status, created_at as "createdAt",
  updated_at as "updatedAt", activated_at as "activatedAt", completed_at as "completedAt",
  cancelled_at as "cancelledAt"`;

/** A roster row as the admin sees it. It never carries the address or its ciphertext. */
export interface RecipientView {
  readonly id: string;
  readonly campaignId: string;
  readonly productId: string;
  readonly orderReference: string | null;
  readonly shipmentReference: string | null;
  readonly status: RecipientStatus;
  readonly enrolledAt: Date;
  readonly shippedAt: Date | null;
  readonly inviteDueAt: Date | null;
  readonly invitedAt: Date | null;
  readonly submittedAt: Date | null;
  readonly optedOutAt: Date | null;
  readonly reviewId: string | null;
  readonly inviteAttempts: number;
  readonly lastInviteError: string | null;
  readonly emailScrubbed: boolean;
}

const RECIPIENT_VIEW_COLUMNS = `
  id, campaign_id as "campaignId", product_id as "productId",
  order_reference as "orderReference", shipment_reference as "shipmentReference", status,
  enrolled_at as "enrolledAt", shipped_at as "shippedAt", invite_due_at as "inviteDueAt",
  invited_at as "invitedAt", submitted_at as "submittedAt", opted_out_at as "optedOutAt",
  review_id as "reviewId", invite_attempts as "inviteAttempts",
  last_invite_error as "lastInviteError", email_scrubbed_at is not null as "emailScrubbed"`;

export async function insertCampaign(
  db: Q,
  tenantId: string,
  input: {
    readonly id: string;
    readonly name: string;
    readonly productIds: readonly string[];
    readonly disclosureText: string;
    readonly inviteDelayDays: number;
    readonly now: Date;
  },
): Promise<CampaignRow> {
  const { rows } = await db.query<CampaignRow>(
    `insert into sampling_campaign
       (id, tenant_id, name, product_ids, disclosure_text, invite_delay_days, status,
        created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, 'draft', $7, $7)
     returning ${CAMPAIGN_COLUMNS}`,
    [
      input.id,
      tenantId,
      input.name,
      [...input.productIds],
      input.disclosureText,
      input.inviteDelayDays,
      input.now,
    ],
  );
  return rows[0]!;
}

export async function getCampaign(
  db: Q,
  tenantId: string,
  campaignId: string,
  lock = false,
): Promise<CampaignRow | null> {
  const { rows } = await db.query<CampaignRow>(
    `select ${CAMPAIGN_COLUMNS} from sampling_campaign
     where tenant_id = $1 and id = $2${lock ? " for update" : ""}`,
    [tenantId, campaignId],
  );
  return rows[0] ?? null;
}

export async function listCampaigns(
  db: Q,
  tenantId: string,
  limit: number,
  offset: number,
): Promise<CampaignRow[]> {
  const { rows } = await db.query<CampaignRow>(
    `select ${CAMPAIGN_COLUMNS} from sampling_campaign
     where tenant_id = $1 order by created_at desc, id desc limit $2 offset $3`,
    [tenantId, limit, offset],
  );
  return rows;
}

export async function updateCampaign(
  db: Q,
  tenantId: string,
  campaignId: string,
  patch: {
    readonly name?: string;
    readonly productIds?: readonly string[];
    readonly disclosureText?: string;
    readonly inviteDelayDays?: number;
  },
  now: Date,
): Promise<CampaignRow | null> {
  const { rows } = await db.query<CampaignRow>(
    `update sampling_campaign set
       name = coalesce($3, name),
       product_ids = coalesce($4::text[], product_ids),
       disclosure_text = coalesce($5, disclosure_text),
       invite_delay_days = coalesce($6, invite_delay_days),
       updated_at = $7
     where tenant_id = $1 and id = $2
     returning ${CAMPAIGN_COLUMNS}`,
    [
      tenantId,
      campaignId,
      patch.name ?? null,
      patch.productIds ? [...patch.productIds] : null,
      patch.disclosureText ?? null,
      patch.inviteDelayDays ?? null,
      now,
    ],
  );
  return rows[0] ?? null;
}

const STATUS_STAMP: Readonly<Record<Exclude<CampaignStatus, "draft">, string>> = {
  active: "activated_at",
  completed: "completed_at",
  cancelled: "cancelled_at",
};

export async function setCampaignStatus(
  db: Q,
  tenantId: string,
  campaignId: string,
  status: Exclude<CampaignStatus, "draft">,
  now: Date,
): Promise<CampaignRow | null> {
  const { rows } = await db.query<CampaignRow>(
    `update sampling_campaign set status = $3, ${STATUS_STAMP[status]} = $4, updated_at = $4
     where tenant_id = $1 and id = $2
     returning ${CAMPAIGN_COLUMNS}`,
    [tenantId, campaignId, status, now],
  );
  if (rows[0] && (status === "cancelled" || status === "completed")) {
    // Invalidate every active claim lease in this campaign immediately so an in-flight batch
    // worker cannot dispatch to a cancelled or closed campaign.
    await db.query(
      `update sampling_recipient
       set claim_token = null,
           invite_due_at = case when $3 = 'cancelled' then null else invite_due_at end,
           updated_at = $4
       where tenant_id = $1 and campaign_id = $2
         and (claim_token is not null or ($3 = 'cancelled' and invite_due_at is not null))`,
      [tenantId, campaignId, status, now],
    );
  }
  return rows[0] ?? null;
}

export interface RecipientInsert {
  readonly id: string;
  readonly productId: string;
  readonly emailEnc: string;
  readonly emailEncKeyId: string;
  readonly emailHmac: string;
  readonly emailHmacKeyId: string;
  readonly retainedEmailHmacs?: readonly string[];
  readonly orderReference: string | null;
  readonly shipmentReference: string | null;
}

export interface ExistingCampaignRecipientMatch {
  readonly id: string;
  readonly emailHmac: string | null;
  readonly retainedEmailHmacs: readonly string[];
}

/**
 * Resolves existing recipients in a campaign that match any candidate HMAC via primary
 * `email_hmac` OR `retained_email_hmacs` overlap, locking matched rows in deterministic
 * `id ASC` order before insertion (`FINAL13-P1-01`).
 */
export async function findExistingCampaignRecipientMatches(
  db: Q,
  tenantId: string,
  campaignId: string,
  candidateHmacs: readonly string[],
): Promise<readonly ExistingCampaignRecipientMatch[]> {
  const unique = [
    ...new Set(candidateHmacs.filter((h): h is string => typeof h === "string" && h.length > 0)),
  ];
  if (unique.length === 0) return [];
  const { rows } = await db.query<{
    id: string;
    emailHmac: string | null;
    retainedEmailHmacs: string[];
  }>(
    `select
       id,
       email_hmac as "emailHmac",
       retained_email_hmacs as "retainedEmailHmacs"
     from sampling_recipient
     where tenant_id = $1
       and campaign_id = $2
       and (
         email_hmac = any($3::text[])
         or retained_email_hmacs && $3::text[]
       )
     order by id asc
     for update`,
    [tenantId, campaignId, unique],
  );
  return rows;
}

/** Returns the ids it inserted. An address already on the roster is skipped. */
export async function insertRecipients(
  db: Q,
  tenantId: string,
  campaignId: string,
  rows: readonly RecipientInsert[],
  now: Date,
): Promise<string[]> {
  const res = await db.query<{ id: string }>(
    `insert into sampling_recipient
       (id, tenant_id, campaign_id, product_id, email_enc, email_enc_key_id, email_hmac,
        email_hmac_key_id, retained_email_hmacs, order_reference, shipment_reference, status,
        enrolled_at, updated_at)
     select u.id, $1, $2, u.product_id, u.email_enc, u.email_enc_key_id, u.email_hmac,
            u.email_hmac_key_id,
            coalesce(
              (select array_agg(elem) from jsonb_array_elements_text(u.retained_hmacs_json) as elem),
              '{}'::text[]
            ),
            u.order_reference, u.shipment_reference, 'enrolled', $3, $3
     from unnest($4::uuid[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[],
                 $10::jsonb[], $11::text[], $12::text[])
       as u(id, product_id, email_enc, email_enc_key_id, email_hmac, email_hmac_key_id,
            retained_hmacs_json, order_reference, shipment_reference)
     on conflict (tenant_id, campaign_id, email_hmac) where email_hmac is not null do nothing
     returning id`,
    [
      tenantId,
      campaignId,
      now,
      rows.map((r) => r.id),
      rows.map((r) => r.productId),
      rows.map((r) => r.emailEnc),
      rows.map((r) => r.emailEncKeyId),
      rows.map((r) => r.emailHmac),
      rows.map((r) => r.emailHmacKeyId),
      rows.map((r) =>
        JSON.stringify(
          r.retainedEmailHmacs && r.retainedEmailHmacs.length > 0
            ? [...new Set(r.retainedEmailHmacs)]
            : [r.emailHmac],
        ),
      ),
      rows.map((r) => r.orderReference),
      rows.map((r) => r.shipmentReference),
    ],
  );
  return res.rows.map((r) => r.id);
}

/**
 * Unions newly computed retained cross-key HMAC digests onto any existing recipient rows in the
 * same campaign that match a duplicate or cross-key re-enrollment (`FINAL12-P1-02`). Never drops
 * retired-key hashes, never alters recipient status/schedule/ciphertext, and returns the ids of
 * rows whose `retained_email_hmacs` expanded.
 */
export async function backfillRetainedEmailHmacsForCampaign(
  db: Q,
  tenantId: string,
  campaignId: string,
  hmacGroups: readonly (readonly string[])[],
): Promise<string[]> {
  const nonEmpty = hmacGroups
    .map((group) => [
      ...new Set(group.filter((h): h is string => typeof h === "string" && h.length > 0)),
    ])
    .filter((group) => group.length > 0);
  if (nonEmpty.length === 0) return [];
  const { rows } = await db.query<{ id: string }>(
    `with incoming(hmacs) as (
       select coalesce(
         (select array_agg(elem) from jsonb_array_elements_text(u.hmacs_json) as elem),
         '{}'::text[]
       )
       from unnest($3::jsonb[]) as u(hmacs_json)
     ),
     matched as (
       select r.id, elem
       from sampling_recipient r
       join incoming i
         on r.email_hmac = any(i.hmacs)
         or r.retained_email_hmacs && i.hmacs
       cross join lateral unnest(
         r.retained_email_hmacs
         || i.hmacs
         || case when r.email_hmac is not null then array[r.email_hmac] else '{}'::text[] end
       ) as elem
       where r.tenant_id = $1
         and r.campaign_id = $2
         and elem is not null
         and elem <> ''
     ),
     targets as (
       select id, array_agg(distinct elem order by elem) as merged_hmacs
       from matched
       group by id
     )
     update sampling_recipient as r
     set retained_email_hmacs = t.merged_hmacs
     from targets t
     where r.tenant_id = $1
       and r.id = t.id
       and not (r.retained_email_hmacs @> t.merged_hmacs)
     returning r.id`,
    [tenantId, campaignId, nonEmpty.map((group) => JSON.stringify(group))],
  );
  return rows.map((r) => r.id);
}

export async function listRecipients(
  db: Q,
  tenantId: string,
  campaignId: string,
  options: { readonly status?: RecipientStatus; readonly limit: number; readonly offset: number },
): Promise<RecipientView[]> {
  const { rows } = await db.query<RecipientView>(
    `select ${RECIPIENT_VIEW_COLUMNS} from sampling_recipient
     where tenant_id = $1 and campaign_id = $2 and ($3::text is null or status = $3)
     order by enrolled_at asc, id asc limit $4 offset $5`,
    [tenantId, campaignId, options.status ?? null, options.limit, options.offset],
  );
  return rows;
}

export async function shipRecipients(
  db: Q,
  tenantId: string,
  campaignId: string,
  recipientIds: readonly string[],
  input: {
    readonly shipmentReference: string | null;
    readonly inviteDueAt: Date;
    readonly now: Date;
  },
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `update sampling_recipient set
       status = 'shipped', shipped_at = $4, invite_due_at = $5,
       shipment_reference = coalesce($6, shipment_reference), updated_at = $4
     where tenant_id = $1 and campaign_id = $2 and id = any($3::uuid[]) and status = 'enrolled'
       and email_scrubbed_at is null
     returning id`,
    [
      tenantId,
      campaignId,
      [...recipientIds],
      input.now,
      input.inviteDueAt,
      input.shipmentReference,
    ],
  );
  return rows.map((r) => r.id);
}

export async function optOutRecipient(
  db: Q,
  tenantId: string,
  campaignId: string,
  recipientId: string,
  now: Date,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update sampling_recipient set
       status = 'opted_out', opted_out_at = $4, invite_due_at = null, claim_token = null,
       updated_at = $4
     where tenant_id = $1 and campaign_id = $2 and id = $3
       and status in ('enrolled', 'shipped', 'invited')`,
    [tenantId, campaignId, recipientId, now],
  );
  return (rowCount ?? 0) > 0;
}

export async function getRecipientView(
  db: Q,
  tenantId: string,
  campaignId: string,
  recipientId: string,
): Promise<RecipientView | null> {
  const { rows } = await db.query<RecipientView>(
    `select ${RECIPIENT_VIEW_COLUMNS} from sampling_recipient
     where tenant_id = $1 and campaign_id = $2 and id = $3`,
    [tenantId, campaignId, recipientId],
  );
  return rows[0] ?? null;
}

export interface CampaignMetricInputs {
  readonly campaignId: string;
  readonly counts: CampaignCounts;
  readonly ratingSum: number;
  readonly ratingCount: number;
}

/**
 * Funnel counts and the rating sum for display. Nothing reads them to decide anything. The rating
 * covers only the published revision of a published review, so moderation never sees a sampling
 * average that includes pending, rejected or hidden reviews (16 CFR 465.7).
 */
export async function readCampaignMetricInputs(
  db: Q,
  tenantId: string,
  campaignIds: readonly string[],
): Promise<Map<string, CampaignMetricInputs>> {
  const { rows } = await db.query<{
    campaignId: string;
    enrolled: number;
    shipped: number;
    invited: number;
    submitted: number;
    optedOut: number;
    ratingSum: number;
    ratingCount: number;
  }>(
    `select r.campaign_id as "campaignId",
       count(*)::int as enrolled,
       count(r.shipped_at)::int as shipped,
       count(r.invited_at)::int as invited,
       (count(*) filter (where r.status = 'submitted'))::int as submitted,
       (count(*) filter (where r.status = 'opted_out'))::int as "optedOut",
       coalesce(sum(v.rating), 0)::int as "ratingSum",
       count(v.rating)::int as "ratingCount"
     from sampling_recipient r
     left join review rv on rv.tenant_id = r.tenant_id and rv.id = r.review_id
       and rv.state = 'published'
     left join review_revision v on v.review_id = rv.id and v.n = rv.published_revision
     where r.tenant_id = $1 and r.campaign_id = any($2::uuid[])
     group by r.campaign_id`,
    [tenantId, [...campaignIds]],
  );
  return new Map(
    rows.map((row) => [
      row.campaignId,
      {
        campaignId: row.campaignId,
        counts: {
          enrolled: row.enrolled,
          shipped: row.shipped,
          invited: row.invited,
          submitted: row.submitted,
          optedOut: row.optedOut,
        },
        ratingSum: row.ratingSum,
        ratingCount: row.ratingCount,
      },
    ]),
  );
}

export interface ClaimedRecipient {
  readonly id: string;
  readonly campaignId: string;
  readonly claimToken: string;
}

export interface DueRecipient {
  readonly id: string;
  readonly campaignId: string;
  readonly campaignName: string;
  readonly disclosureText: string;
  readonly productId: string;
  readonly emailEnc: string;
  readonly emailEncKeyId: string;
  readonly emailHmac: string | null;
  readonly inviteAttempts: number;
}

/**
 * Takes up to `limit` shipped recipients whose invite is due, in an active campaign, pushes their
 * due time out by `leaseUntil`, and binds each row to a fresh `claim_token`. Contact ciphertext is
 * NOT returned here; the worker must atomically re-validate the lease right before dispatch.
 */
export async function claimDueRecipients(
  db: Q,
  tenantId: string,
  now: Date,
  leaseUntil: Date,
  limit: number,
): Promise<ClaimedRecipient[]> {
  const { rows } = await db.query<ClaimedRecipient>(
    `with due as (
       select r.id from sampling_recipient r
       join sampling_campaign c on c.tenant_id = r.tenant_id and c.id = r.campaign_id
       where r.tenant_id = $1 and r.status = 'shipped' and r.invite_due_at <= $2
         and c.status = 'active' and r.email_enc is not null
       order by r.invite_due_at asc, r.id asc
       limit $4
       for update of r skip locked
     )
     update sampling_recipient r
     set invite_due_at = $3, claim_token = gen_random_uuid(), updated_at = $2
     from due
     where r.tenant_id = $1 and r.id = due.id
     returning r.id, r.campaign_id as "campaignId", r.claim_token as "claimToken"`,
    [tenantId, now, leaseUntil, limit],
  );
  return rows;
}

/**
 * Atomically re-validates a claimed recipient immediately before external dispatch, locking the
 * campaign (`for share`) and recipient (`for update`) after the caller's tenant lock. Returns
 * contact ciphertext only while the recipient is still `shipped`, owns `claimToken`, is
 * unscrubbed, and belongs to an `active` campaign.
 */
export async function revalidateClaimedRecipient(
  db: Q,
  tenantId: string,
  recipientId: string,
  claimToken: string,
): Promise<DueRecipient | null> {
  const { rows } = await db.query<DueRecipient>(
    `select r.id, r.campaign_id as "campaignId", c.name as "campaignName",
       c.disclosure_text as "disclosureText", r.product_id as "productId",
       r.email_enc as "emailEnc", r.email_enc_key_id as "emailEncKeyId",
       r.email_hmac as "emailHmac", r.invite_attempts as "inviteAttempts"
     from sampling_recipient r
     join sampling_campaign c on c.tenant_id = r.tenant_id and c.id = r.campaign_id
     where r.tenant_id = $1
       and r.id = $2
       and r.status = 'shipped'
       and r.claim_token = $3
       and r.email_enc is not null
       and r.email_enc_key_id is not null
       and r.email_scrubbed_at is null
       and c.status = 'active'
     for share of c
     for update of r`,
    [tenantId, recipientId, claimToken],
  );
  return rows[0] ?? null;
}

export async function markInvited(
  db: Q,
  tenantId: string,
  recipientId: string,
  now: Date,
  claimToken?: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update sampling_recipient set
       status = 'invited', invited_at = $3, invite_due_at = null, claim_token = null,
       last_invite_error = null, updated_at = $3
     where tenant_id = $1 and id = $2 and status = 'shipped'
       and ($4::uuid is null or claim_token = $4)`,
    [tenantId, recipientId, now, claimToken ?? null],
  );
  return (rowCount ?? 0) > 0;
}

/** `retryAt` null stops the retries: the recipient stays shipped with no due time. */
export async function markInviteFailed(
  db: Q,
  tenantId: string,
  recipientId: string,
  errorCode: string,
  retryAt: Date | null,
  now: Date,
  claimToken?: string,
): Promise<void> {
  await db.query(
    `update sampling_recipient set
       invite_attempts = invite_attempts + 1, last_invite_error = $3, invite_due_at = $4,
       claim_token = null, updated_at = $5
     where tenant_id = $1 and id = $2 and status = 'shipped'
       and ($6::uuid is null or claim_token = $6)`,
    [tenantId, recipientId, errorCode, retryAt, now, claimToken ?? null],
  );
}

/** Stops the invite of a recipient who can no longer be mailed, with the reason on the row. */
export async function stopInvite(
  db: Q,
  tenantId: string,
  recipientId: string,
  errorCode: string,
  now: Date,
): Promise<void> {
  await db.query(
    `update sampling_recipient set last_invite_error = $3, invite_due_at = null, updated_at = $4
     where tenant_id = $1 and id = $2 and status = 'shipped'`,
    [tenantId, recipientId, errorCode, now],
  );
}

export interface SubmitContext {
  readonly recipientId: string;
  readonly campaignId: string;
  readonly productId: string;
  readonly status: RecipientStatus;
  readonly reviewId: string | null;
  readonly emailEnc: string | null;
  readonly emailEncKeyId: string | null;
  readonly campaignStatus: CampaignStatus;
  readonly campaignName: string;
  readonly disclosureText: string;
}

export async function getSubmitContext(
  db: Q,
  tenantId: string,
  campaignId: string,
  recipientId: string,
  lock = false,
): Promise<SubmitContext | null> {
  const { rows } = await db.query<SubmitContext>(
    `select r.id as "recipientId", r.campaign_id as "campaignId", r.product_id as "productId",
       r.status, r.review_id as "reviewId", r.email_enc as "emailEnc",
       r.email_enc_key_id as "emailEncKeyId", c.status as "campaignStatus",
       c.name as "campaignName", c.disclosure_text as "disclosureText"
     from sampling_recipient r
     join sampling_campaign c on c.tenant_id = r.tenant_id and c.id = r.campaign_id
     where r.tenant_id = $1 and r.campaign_id = $2 and r.id = $3${lock ? " for update of r" : ""}`,
    [tenantId, campaignId, recipientId],
  );
  return rows[0] ?? null;
}

export async function markSubmitted(
  db: Q,
  tenantId: string,
  recipientId: string,
  reviewId: string,
  now: Date,
): Promise<void> {
  await db.query(
    `update sampling_recipient set
       status = 'submitted', review_id = coalesce(review_id, $3),
       submitted_at = coalesce(submitted_at, $4), updated_at = $4
     where tenant_id = $1 and id = $2 and status in ('invited', 'submitted')`,
    [tenantId, recipientId, reviewId, now],
  );
}

/**
 * Scrubs the ciphertext of every recipient whose last event is older than `scrubBefore`, and
 * deletes every row enrolled before `deleteBefore`. Returns both counts. Shipping restarts the
 * clock, and the invite delay (at most 60 days) is shorter than the 90-day scrub, so a shipped
 * recipient is always invited before the address goes. A scrubbed recipient cannot be shipped.
 */
export async function scrubExpired(
  db: Q,
  tenantId: string,
  now: Date,
  scrubBefore: Date,
  deleteBefore: Date,
  deriveRetainedHmacs?: (row: {
    readonly emailEnc: string;
    readonly emailEncKeyId: string;
  }) => readonly string[],
): Promise<{ readonly scrubbed: number; readonly deleted: number }> {
  const deleted = await db.query(
    `delete from sampling_recipient where tenant_id = $1 and enrolled_at < $2`,
    [tenantId, deleteBefore],
  );
  if (!deriveRetainedHmacs) {
    const scrubbed = await db.query(
      `update sampling_recipient set
         email_enc = null, email_enc_key_id = null, email_scrubbed_at = $2, invite_due_at = null,
         claim_token = null,
         retained_email_hmacs = case
           when email_hmac is not null and not (email_hmac = any(retained_email_hmacs))
             then array_append(retained_email_hmacs, email_hmac)
           else retained_email_hmacs
         end,
         updated_at = $2
       where tenant_id = $1 and email_scrubbed_at is null
         and coalesce(submitted_at, opted_out_at, invited_at, shipped_at, enrolled_at) < $3`,
      [tenantId, now, scrubBefore],
    );
    return { scrubbed: scrubbed.rowCount ?? 0, deleted: deleted.rowCount ?? 0 };
  }

  // Lock rows due for 90-day ciphertext scrub in deterministic `id ASC` order, derive all held
  // keyring HMACs BEFORE clearing `email_enc`, and retain ONLY those non-reversible keyed HMAC
  // digests on the row for its remaining 90-to-365-day lifetime (FINAL11-P1-02).
  const { rows: candidates } = await db.query<{
    id: string;
    emailEnc: string | null;
    emailEncKeyId: string | null;
    emailHmac: string | null;
    retainedEmailHmacs: string[];
  }>(
    `select
       id,
       email_enc as "emailEnc",
       email_enc_key_id as "emailEncKeyId",
       email_hmac as "emailHmac",
       retained_email_hmacs as "retainedEmailHmacs"
     from sampling_recipient
     where tenant_id = $1 and email_scrubbed_at is null
       and coalesce(submitted_at, opted_out_at, invited_at, shipped_at, enrolled_at) < $2
     order by id asc
     for update`,
    [tenantId, scrubBefore],
  );
  if (candidates.length === 0) {
    return { scrubbed: 0, deleted: deleted.rowCount ?? 0 };
  }
  const ids: string[] = [];
  const hmacsJson: string[] = [];
  for (const row of candidates) {
    const merged = new Set<string>(
      (row.retainedEmailHmacs ?? []).filter(
        (h): h is string => typeof h === "string" && h.length > 0,
      ),
    );
    if (row.emailHmac) merged.add(row.emailHmac);
    if (row.emailEnc && row.emailEncKeyId) {
      for (const h of deriveRetainedHmacs({
        emailEnc: row.emailEnc,
        emailEncKeyId: row.emailEncKeyId,
      })) {
        if (h) merged.add(h);
      }
    }
    ids.push(row.id);
    hmacsJson.push(JSON.stringify([...merged]));
  }
  const scrubbed = await db.query(
    `update sampling_recipient as r
     set email_enc = null,
         email_enc_key_id = null,
         email_scrubbed_at = $2,
         invite_due_at = null,
         claim_token = null,
         retained_email_hmacs = coalesce(
           (select array_agg(elem) from jsonb_array_elements_text(u.hmacs_json) as elem),
           '{}'::text[]
         ),
         updated_at = $2
     from unnest($3::uuid[], $4::jsonb[]) as u(id, hmacs_json)
     where r.tenant_id = $1 and r.id = u.id`,
    [tenantId, now, ids, hmacsJson],
  );
  return { scrubbed: scrubbed.rowCount ?? 0, deleted: deleted.rowCount ?? 0 };
}

export interface DeletedRecipientIdentity {
  readonly id: string;
  readonly emailEnc: string | null;
  readonly emailEncKeyId: string | null;
  readonly emailHmac: string | null;
  readonly emailHmacKeyId: string | null;
  readonly retainedEmailHmacs: string[];
  readonly reviewId: string | null;
}

export interface EncryptedRecipientRow {
  readonly id: string;
  readonly emailEnc: string;
  readonly emailEncKeyId: string;
  readonly emailHmac: string | null;
  readonly emailHmacKeyId: string | null;
}

/** `customers/redact`: removes every roster row held under one of these keyed address hashes. */
export async function deleteRecipientsByEmailHmac(
  db: Q,
  tenantId: string,
  emailHmacs: readonly string[],
): Promise<number> {
  if (emailHmacs.length === 0) return 0;
  const { rowCount } = await db.query(
    `delete from sampling_recipient
     where tenant_id = $1
       and (email_hmac = any($2::text[]) or retained_email_hmacs && $2::text[])`,
    [tenantId, [...emailHmacs]],
  );
  return rowCount ?? 0;
}

/**
 * Deletes every roster row matching `emailHmacs` (via current `email_hmac` or cross-key
 * `retained_email_hmacs`) in deterministic `id ASC` lock order and returns their encrypted
 * addresses, keyed HMACs, retained cross-key HMACs, and linked `review_id` so omitted-email
 * redactions propagate rotated-key suppressions and review/Q&A erasures even after 90-day
 * ciphertext retention has cleared `email_enc` (FINAL11-P1-02).
 */
export async function deleteRecipientsByEmailHmacReturning(
  db: Q,
  tenantId: string,
  emailHmacs: readonly string[],
): Promise<DeletedRecipientIdentity[]> {
  if (emailHmacs.length === 0) return [];
  const { rows } = await db.query<DeletedRecipientIdentity>(
    `delete from sampling_recipient
     where tenant_id = $1
       and id in (
         select id from sampling_recipient
         where tenant_id = $1
           and (email_hmac = any($2::text[]) or retained_email_hmacs && $2::text[])
         order by id asc
         for update
       )
     returning
       id,
       email_enc as "emailEnc",
       email_enc_key_id as "emailEncKeyId",
       email_hmac as "emailHmac",
       email_hmac_key_id as "emailHmacKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       review_id as "reviewId"`,
    [tenantId, [...emailHmacs]],
  );
  return rows;
}

/** Pages remaining encrypted roster rows in `id ASC` order for cross-key redaction matching. */
export async function listEncryptedRecipientsPage(
  db: Q,
  tenantId: string,
  afterId: string | null,
  limit: number,
): Promise<EncryptedRecipientRow[]> {
  const { rows } = await db.query<EncryptedRecipientRow>(
    `select
       id,
       email_enc as "emailEnc",
       email_enc_key_id as "emailEncKeyId",
       email_hmac as "emailHmac",
       email_hmac_key_id as "emailHmacKeyId"
     from sampling_recipient
     where tenant_id = $1
       and email_enc is not null
       and email_enc_key_id is not null
       and ($2::uuid is null or id > $2::uuid)
     order by id asc
     limit $3`,
    [tenantId, afterId, limit],
  );
  return rows;
}

/** Deletes cross-key matched recipient IDs and any rows matching newly derived rotated HMACs. */
export async function deleteRecipientsByIdsOrEmailHmacReturning(
  db: Q,
  tenantId: string,
  ids: readonly string[],
  emailHmacs: readonly string[],
): Promise<DeletedRecipientIdentity[]> {
  if (ids.length === 0 && emailHmacs.length === 0) return [];
  const { rows } = await db.query<DeletedRecipientIdentity>(
    `delete from sampling_recipient
     where tenant_id = $1
       and id in (
         select id from sampling_recipient
         where tenant_id = $1
           and (
             (cardinality($2::uuid[]) > 0 and id = any($2::uuid[]))
             or (
               cardinality($3::text[]) > 0
               and (email_hmac = any($3::text[]) or retained_email_hmacs && $3::text[])
             )
           )
         order by id asc
         for update
       )
     returning
       id,
       email_enc as "emailEnc",
       email_enc_key_id as "emailEncKeyId",
       email_hmac as "emailHmac",
       email_hmac_key_id as "emailHmacKeyId",
       retained_email_hmacs as "retainedEmailHmacs",
       review_id as "reviewId"`,
    [tenantId, [...ids], [...emailHmacs]],
  );
  return rows;
}

export async function deleteRecipientsByIdsOrEmailHmac(
  db: Q,
  tenantId: string,
  ids: readonly string[],
  emailHmacs: readonly string[],
): Promise<number> {
  return (await deleteRecipientsByIdsOrEmailHmacReturning(db, tenantId, ids, emailHmacs)).length;
}

export async function distinctEmailHmacKeyIds(db: Q, tenantId: string): Promise<string[]> {
  const { rows } = await db.query<{ keyId: string }>(
    `select distinct email_hmac_key_id as "keyId" from sampling_recipient
     where tenant_id = $1 and email_hmac_key_id is not null`,
    [tenantId],
  );
  return rows.map((r) => r.keyId);
}
