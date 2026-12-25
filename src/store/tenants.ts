import { randomBytes } from "node:crypto";
import type { PublishPolicyConfig } from "../domain/policy.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Db } from "./db.ts";

export interface TenantRow {
  readonly id: string;
  readonly host: "shopify" | "commerce";
  readonly shopKey: string;
  readonly publicKey: string;
}

export async function insertTenant(
  db: Db,
  input: { host: "shopify" | "commerce"; shopKey: string; now: Date },
): Promise<TenantRow> {
  const publicKey = `pk_${randomBytes(18).toString("base64url")}`;
  const { rows } = await db.query<TenantRow>(
    `insert into tenant (host, shop_key, public_key, created_at) values ($1, $2, $3, $4)
     returning id, host, shop_key as "shopKey", public_key as "publicKey"`,
    [input.host, input.shopKey, publicKey, input.now],
  );
  return rows[0] as TenantRow;
}

export async function findTenantByPublicKey(
  db: Pick<Db, "query">,
  publicKey: string,
): Promise<TenantRow | undefined> {
  const { rows } = await db.query<TenantRow>(
    `select id, host, shop_key as "shopKey", public_key as "publicKey" from tenant where public_key = $1`,
    [publicKey],
  );
  return rows[0];
}

export async function findActiveTenantByPublicKey(
  db: Pick<Db, "query">,
  publicKey: string,
): Promise<TenantRow | undefined> {
  const { rows } = await db.query<TenantRow>(
    `select id, host, shop_key as "shopKey", public_key as "publicKey"
     from tenant
     where public_key = $1
       and uninstalled_at is null and redact_requested_at is null and redacted_at is null`,
    [publicKey],
  );
  return rows[0];
}

export async function tenantExists(db: Pick<Db, "query">, tenantId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from tenant where id = $1", [tenantId]);
  return (rowCount ?? 0) > 0;
}

export async function lockTenant(db: Db, tenantId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from tenant where id = $1 for update", [tenantId]);
  return (rowCount ?? 0) > 0;
}

export type TenantState = "active" | "uninstalled" | "redacting";

export interface TenantStateWithGeneration {
  readonly state: TenantState;
  /**
   * The tenant's `lifecycle_generation`, as PostgreSQL's bigint text. It rises each time the
   * tenant is uninstalled, asked to redact, redacted or reinstalled.
   */
  readonly lifecycleGeneration: string;
}

async function tenantStateWithGeneration(
  db: Pick<Db, "query">,
  tenantId: string,
  lock: "" | "for share",
): Promise<TenantStateWithGeneration | undefined> {
  const { rows } = await db.query<{
    uninstalled: boolean;
    redacting: boolean;
    lifecycleGeneration: string;
  }>(
    `select uninstalled_at is not null as uninstalled,
            (redact_requested_at is not null or redacted_at is not null) as redacting,
            lifecycle_generation as "lifecycleGeneration"
     from tenant where id = $1 ${lock}`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return undefined;
  const state = row.redacting ? "redacting" : row.uninstalled ? "uninstalled" : "active";
  return { state, lifecycleGeneration: row.lifecycleGeneration };
}

/**
 * The lifecycle read without a lock. Read it before a wait and compare it after: an "active"
 * tenant with an equal generation went through no uninstall, redaction or reinstall in between.
 * A pending redaction takes precedence over uninstall.
 */
export function readTenantStateWithGeneration(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<TenantStateWithGeneration | undefined> {
  return tenantStateWithGeneration(db, tenantId, "");
}

/** The same read, with the lifecycle locked through the caller's write. */
export function lockTenantStateWithGeneration(
  db: Db,
  tenantId: string,
): Promise<TenantStateWithGeneration | undefined> {
  return tenantStateWithGeneration(db, tenantId, "for share");
}

export async function lockTenantState(db: Db, tenantId: string): Promise<TenantState | undefined> {
  return (await lockTenantStateWithGeneration(db, tenantId))?.state;
}

/**
 * Level 0.5 tenant-scoped redaction gate (SHARED).
 *
 * Acquired immediately after Level 0 (`tenant FOR SHARE`) by normal order/request/review writers.
 * Normal writers run 100% concurrently with one another while blocking any GDPR redaction
 * transaction (`lockTenantRedactionGateExclusive`) until uncommitted rows become visible and any
 * open `customer_redaction_job` merge commits. Never upgrade from SHARED to EXCLUSIVE within the
 * same transaction.
 */
export async function lockTenantRedactionGateShared(db: Db, tenantId: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock_shared(hashtextextended('reviews.tenant_redaction_gate:' || $1::uuid::text, 0))",
    [tenantId],
  );
}

/**
 * Level 0.5 tenant-scoped redaction gate (EXCLUSIVE).
 *
 * Acquired immediately after Level 0 (`tenant FOR SHARE`) by all GDPR customer-redaction and
 * review-erasure transactions. Strictly serializes redaction transactions with each other and with
 * normal tenant writers, eliminating visibility gaps and multi-pass order/request lock cycles.
 */
export async function lockTenantRedactionGateExclusive(db: Db, tenantId: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reviews.tenant_redaction_gate:' || $1::uuid::text, 0))",
    [tenantId],
  );
}

/**
 * Terminal leaf (Level 4-5) for normal tenant writers holding `L0.5 SHARED`:
 * if any open `customer_redaction_job` for this tenant matches the written identifiers
 * (`customerId`, `orderId`, `reviewId`, or any email HMAC — including across rotated key IDs
 * resolved via `hmacForKeyId`), acquires sorted `advisory(:customer_redact_job:)` (`customer_id ASC`)
 * and locks matched jobs (`id ASC FOR UPDATE`), appends any newly written `reviewId` / `orderId` /
 * `emailHmacs`, and unconditionally increments `revision` so an in-flight redaction loops to erase
 * the late write before completing.
 *
 * Fast-path: returns immediately with 0 locks when the tenant has no open `customer_redaction_job`
 * (backed by the partial unique index `customer_redaction_job_open`).
 */
export async function bumpMatchingOpenRedactionJobsInTx(
  db: Db,
  tenantId: string,
  input: {
    readonly customerId?: string | null;
    readonly orderId?: string | null;
    readonly reviewId?: string | null;
    readonly emailHmacs?: readonly { readonly hmac: string; readonly keyId: string | null }[];
    readonly hmacForKeyId?: (keyId: string) => string;
    readonly now: Date;
  },
): Promise<number> {
  const { rows: openJobs } = await db.query<{
    id: string;
    customerId: string | null;
    emailHmacs: unknown;
    orderIds: string[];
    reviewIds: string[];
  }>(
    `select id, customer_id as "customerId", email_hmacs as "emailHmacs",
       order_ids as "orderIds", review_ids as "reviewIds"
     from customer_redaction_job
     where tenant_id = $1 and completed_at is null
     order by id asc`,
    [tenantId],
  );
  if (openJobs.length === 0) return 0;

  const extraHmacs = new Map<string, string | null>();
  for (const entry of input.emailHmacs ?? []) {
    const clean = entry.hmac.trim();
    if (!clean) continue;
    const existing = extraHmacs.get(clean);
    if (existing === undefined || (existing === null && entry.keyId !== null)) {
      extraHmacs.set(clean, entry.keyId);
    }
  }
  const customerId = input.customerId?.trim() || null;
  const orderId = input.orderId?.trim() || null;
  const reviewId = input.reviewId?.trim() || null;

  const matchedJobs: typeof openJobs = [];
  for (const job of openJobs) {
    let matched = false;
    if (customerId && job.customerId === customerId) matched = true;
    if (!matched && orderId && (job.orderIds ?? []).includes(orderId)) matched = true;
    if (!matched && reviewId && (job.reviewIds ?? []).includes(reviewId)) matched = true;
    if (!matched && Array.isArray(job.emailHmacs)) {
      for (const entry of job.emailHmacs) {
        if (!entry || typeof entry !== "object") continue;
        const jobHmac = (entry as { hmac?: unknown }).hmac;
        if (typeof jobHmac !== "string" || !jobHmac) continue;
        if (extraHmacs.has(jobHmac)) {
          matched = true;
          break;
        }
        const jobKeyId = (entry as { keyId?: unknown }).keyId;
        if (typeof jobKeyId === "string" && jobKeyId && input.hmacForKeyId) {
          const derived = input.hmacForKeyId(jobKeyId);
          if (derived === jobHmac) {
            extraHmacs.set(derived, jobKeyId);
            matched = true;
            break;
          }
        }
      }
    }
    if (matched) matchedJobs.push(job);
  }
  if (matchedJobs.length === 0) return 0;

  // Level 4: acquire distinct advisory locks in sorted `customer_id ASC` order.
  const advisoryCustomers = [
    ...new Set(
      matchedJobs
        .map((job) => job.customerId)
        .filter((cid): cid is string => typeof cid === "string" && cid.length > 0),
    ),
  ].sort();
  for (const advisoryCustomerId of advisoryCustomers) {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended($1::text || ':customer_redact_job:' || $2, 0))",
      [tenantId, advisoryCustomerId],
    );
  }

  // Level 5: lock matched open jobs in global `id ASC` order (`matchedJobs` is already `id ASC`).
  let updatedCount = 0;
  for (const matched of matchedJobs) {
    const { rows: lockedRows } = await db.query<{
      id: string;
      revision: number;
      emailHmacs: unknown;
      orderIds: string[];
      reviewIds: string[];
    }>(
      `select id, revision, email_hmacs as "emailHmacs",
         order_ids as "orderIds", review_ids as "reviewIds"
       from customer_redaction_job
       where tenant_id = $1 and id = $2 and completed_at is null
       for update`,
      [tenantId, matched.id],
    );
    const current = lockedRows[0];
    if (!current) continue;

    const mergedHmacs = new Map<string, string | null>();
    const addHmac = (hmac: string, keyId: string | null) => {
      const clean = hmac.trim();
      if (!clean) return;
      const existing = mergedHmacs.get(clean);
      if (existing === undefined || (existing === null && keyId !== null)) {
        mergedHmacs.set(clean, keyId);
      }
    };
    if (Array.isArray(current.emailHmacs)) {
      for (const entry of current.emailHmacs) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as { hmac?: unknown }).hmac === "string"
        ) {
          const rawKey = (entry as { keyId?: unknown }).keyId;
          addHmac((entry as { hmac: string }).hmac, typeof rawKey === "string" ? rawKey : null);
        }
      }
    }
    for (const [hmac, keyId] of extraHmacs) addHmac(hmac, keyId);

    const mergedOrders = new Set<string>((current.orderIds ?? []).filter(Boolean));
    if (orderId) mergedOrders.add(orderId);
    const mergedReviews = new Set<string>((current.reviewIds ?? []).filter(Boolean));
    if (reviewId) mergedReviews.add(reviewId);

    await db.query(
      `update customer_redaction_job
       set revision = revision + 1,
           email_hmacs = $3::jsonb,
           order_ids = $4::text[],
           review_ids = $5::uuid[],
           updated_at = $6
       where tenant_id = $1 and id = $2 and completed_at is null`,
      [
        tenantId,
        current.id,
        JSON.stringify([...mergedHmacs.entries()].map(([hmac, keyId]) => ({ hmac, keyId }))),
        [...mergedOrders],
        [...mergedReviews],
        input.now,
      ],
    );
    updatedCount++;
  }
  return updatedCount;
}

export async function lockTenantLifecycle(
  db: Db,
  tenantId: string,
): Promise<"active" | "inactive" | undefined> {
  const state = await lockTenantState(db, tenantId);
  if (!state) return undefined;
  return state === "active" ? "active" : "inactive";
}

/** Throws `not_found` for a missing tenant and `illegal_transition` for an inactive one. */
export async function assertTenantActive(db: Db, tenantId: string): Promise<void> {
  const lifecycle = await lockTenantLifecycle(db, tenantId);
  if (!lifecycle) throw new ReviewError("not_found");
  if (lifecycle === "inactive") {
    throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
  }
}

export interface PolicyRow {
  readonly version: number;
  readonly config: PublishPolicyConfig;
}

export async function readPolicyVersion(
  db: Pick<Db, "query">,
  tenantId: string,
  version: number,
): Promise<PolicyRow | undefined> {
  const { rows } = await db.query<PolicyRow>(
    "select version, config from publish_policy where tenant_id = $1 and version = $2",
    [tenantId, version],
  );
  return rows[0];
}

export async function activePolicy(db: Pick<Db, "query">, tenantId: string): Promise<PolicyRow> {
  const { rows } = await db.query<PolicyRow>(
    `select version, config from publish_policy where tenant_id = $1 order by version desc limit 1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) throw new Error(`tenant ${tenantId} has no publish policy`);
  return row;
}

export async function insertPolicy(
  db: Db,
  input: {
    tenantId: string;
    config: PublishPolicyConfig;
    approvedById: string;
    approvedByRole: string;
    now: Date;
  },
): Promise<number> {
  const { rows } = await db.query<{ version: number }>(
    `insert into publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
     select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5 from publish_policy where tenant_id = $1
     returning version`,
    [
      input.tenantId,
      JSON.stringify(input.config),
      input.approvedById,
      input.approvedByRole,
      input.now,
    ],
  );
  return (rows[0] as { version: number }).version;
}
