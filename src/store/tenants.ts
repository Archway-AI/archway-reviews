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

export interface RedactionJobMatchEntry {
  readonly customerId?: string | null;
  readonly orderId?: string | null;
  readonly reviewId?: string | null;
  readonly emailHmacs?: readonly { readonly hmac: string; readonly keyId: string | null }[];
  readonly hmacForKeyId?: (keyId: string) => string;
  readonly fallbackKeyIds?: readonly string[];
}

/**
 * Batch-aware terminal leaf (Level 4-5) for normal tenant writers holding `L0.5 SHARED`:
 * matches each entry independently against open `customer_redaction_job` rows for this tenant
 * (including rotated key IDs via `hmacForKeyId` and keyId-less legacy HMACs via `fallbackKeyIds`),
 * so unrelated entries in the same batch NEVER contaminate another customer's redaction job.
 *
 * Acquires distinct `advisory(:customer_redact_job:)` locks once in globally sorted
 * `customer_id ASC` order (Level 4), then locks matched open jobs `FOR UPDATE` in globally sorted
 * `id ASC` order (Level 5), merges ONLY each job's own matched entries, and unconditionally
 * increments `revision`.
 *
 * Fast-path: returns immediately with 0 locks and 0 key derivations when the tenant has no open
 * `customer_redaction_job` (backed by the partial unique index `customer_redaction_job_open`).
 */
export async function bumpMatchingOpenRedactionJobsBatchInTx(
  db: Db,
  tenantId: string,
  entries: readonly RedactionJobMatchEntry[],
  now: Date,
): Promise<number> {
  if (entries.length === 0) return 0;

  type OpenJobSnapshot = {
    id: string;
    customerId: string | null;
    emailHmacs: unknown;
    orderIds: string[];
    reviewIds: string[];
  };

  const { rows: openJobs } = await db.query<OpenJobSnapshot>(
    `select id, customer_id as "customerId", email_hmacs as "emailHmacs",
       order_ids as "orderIds", review_ids as "reviewIds"
     from customer_redaction_job
     where tenant_id = $1 and completed_at is null
     order by id asc`,
    [tenantId],
  );
  if (openJobs.length === 0) return 0;

  type JobAddition = {
    readonly job: OpenJobSnapshot;
    readonly hmacs: Map<string, string | null>;
    readonly orders: Set<string>;
    readonly reviews: Set<string>;
  };

  const addKeyedHmac = (target: Map<string, string | null>, hmac: string, keyId: string | null) => {
    const clean = hmac.trim();
    if (!clean) return;
    const existing = target.get(clean);
    if (existing === undefined || (existing === null && keyId !== null)) {
      target.set(clean, keyId);
    }
  };

  const jobAdditions = new Map<string, JobAddition>();
  const additionFor = (job: OpenJobSnapshot): JobAddition => {
    let addition = jobAdditions.get(job.id);
    if (!addition) {
      addition = {
        job,
        hmacs: new Map<string, string | null>(),
        orders: new Set<string>(),
        reviews: new Set<string>(),
      };
      jobAdditions.set(job.id, addition);
    }
    return addition;
  };

  for (const entry of entries) {
    const entryHmacs = new Map<string, string | null>();
    for (const h of entry.emailHmacs ?? []) {
      addKeyedHmac(entryHmacs, h.hmac, h.keyId);
    }
    const customerId = entry.customerId?.trim() || null;
    const orderId = entry.orderId?.trim() || null;
    const reviewId = entry.reviewId?.trim() || null;
    const derivedByKeyId = new Map<string, string | null>();
    const deriveForKey = (keyId: string): string | null => {
      if (!entry.hmacForKeyId) return null;
      if (derivedByKeyId.has(keyId)) return derivedByKeyId.get(keyId) ?? null;
      try {
        const derived = entry.hmacForKeyId(keyId);
        derivedByKeyId.set(keyId, derived);
        return derived;
      } catch {
        derivedByKeyId.set(keyId, null);
        return null;
      }
    };

    for (const job of openJobs) {
      let matched = false;
      const matchedDerived: { hmac: string; keyId: string }[] = [];

      if (customerId && job.customerId === customerId) matched = true;
      if (!matched && orderId && (job.orderIds ?? []).includes(orderId)) matched = true;
      if (!matched && reviewId && (job.reviewIds ?? []).includes(reviewId)) matched = true;
      if (!matched && Array.isArray(job.emailHmacs)) {
        for (const item of job.emailHmacs) {
          if (!item || typeof item !== "object") continue;
          const jobHmac = (item as { hmac?: unknown }).hmac;
          if (typeof jobHmac !== "string" || !jobHmac) continue;
          if (entryHmacs.has(jobHmac)) {
            matched = true;
            break;
          }
          const jobKeyId = (item as { keyId?: unknown }).keyId;
          if (typeof jobKeyId === "string" && jobKeyId) {
            const derived = deriveForKey(jobKeyId);
            if (derived && derived === jobHmac) {
              matchedDerived.push({ hmac: derived, keyId: jobKeyId });
              matched = true;
              break;
            }
          } else if (entry.fallbackKeyIds && entry.hmacForKeyId) {
            for (const kid of entry.fallbackKeyIds) {
              const derived = deriveForKey(kid);
              if (derived && derived === jobHmac) {
                matchedDerived.push({ hmac: derived, keyId: kid });
                matched = true;
                break;
              }
            }
            if (matched) break;
          }
        }
      }

      if (matched) {
        // Merge ONLY this matched entry's own identifiers into THIS matched job.
        const addition = additionFor(job);
        for (const [hmac, keyId] of entryHmacs) addKeyedHmac(addition.hmacs, hmac, keyId);
        for (const d of matchedDerived) addKeyedHmac(addition.hmacs, d.hmac, d.keyId);
        if (orderId) addition.orders.add(orderId);
        if (reviewId) addition.reviews.add(reviewId);
      }
    }
  }

  if (jobAdditions.size === 0) return 0;

  // `openJobs` is already ordered by `id ASC`.
  const matchedJobs = openJobs.filter((job) => jobAdditions.has(job.id));

  // Level 4: acquire distinct advisory locks once in globally sorted `customer_id ASC` order.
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

  // Level 5: lock matched open jobs in globally sorted `id ASC` order.
  let updatedCount = 0;
  for (const matched of matchedJobs) {
    const addition = jobAdditions.get(matched.id)!;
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
    if (Array.isArray(current.emailHmacs)) {
      for (const item of current.emailHmacs) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { hmac?: unknown }).hmac === "string"
        ) {
          const rawKey = (item as { keyId?: unknown }).keyId;
          addKeyedHmac(
            mergedHmacs,
            (item as { hmac: string }).hmac,
            typeof rawKey === "string" ? rawKey : null,
          );
        }
      }
    }
    for (const [hmac, keyId] of addition.hmacs) addKeyedHmac(mergedHmacs, hmac, keyId);

    const mergedOrders = new Set<string>((current.orderIds ?? []).filter(Boolean));
    for (const oid of addition.orders) mergedOrders.add(oid);
    const mergedReviews = new Set<string>((current.reviewIds ?? []).filter(Boolean));
    for (const rid of addition.reviews) mergedReviews.add(rid);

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
        now,
      ],
    );
    updatedCount++;
  }
  return updatedCount;
}

/** Single-entry convenience wrapper over `bumpMatchingOpenRedactionJobsBatchInTx`. */
export function bumpMatchingOpenRedactionJobsInTx(
  db: Db,
  tenantId: string,
  input: RedactionJobMatchEntry & { readonly now: Date },
): Promise<number> {
  return bumpMatchingOpenRedactionJobsBatchInTx(db, tenantId, [input], input.now);
}

export async function lockTenantLifecycle(
  db: Db,
  tenantId: string,
): Promise<"active" | "inactive" | undefined> {
  const state = await lockTenantState(db, tenantId);
  if (!state) return undefined;
  return state === "active" ? "active" : "inactive";
}

/** Throws for an unavailable tenant and identifies the active installation across async work. */
export async function lockActiveTenantGeneration(db: Db, tenantId: string): Promise<string> {
  const tenant = await lockTenantStateWithGeneration(db, tenantId);
  if (!tenant) throw new ReviewError("not_found");
  if (tenant.state !== "active") {
    throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
  }
  return tenant.lifecycleGeneration;
}

export async function assertTenantActive(db: Db, tenantId: string): Promise<void> {
  await lockActiveTenantGeneration(db, tenantId);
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
