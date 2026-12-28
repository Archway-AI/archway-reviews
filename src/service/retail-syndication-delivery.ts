import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { request as nodeHttpsRequest } from "node:https";
import { isIP } from "node:net";
import type pg from "pg";
import {
  SYNDICATION_CHANNELS,
  allowsSyndicationChannel,
  requireSyndicationChannel,
  type GetEntitlements,
  type TenantEntitlements,
} from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { incentiveDisclosureLabel, isIncentivizedReview } from "../domain/incentive-disclosure.ts";
import type { Keyring } from "../domain/keyring.ts";
import {
  ERASE_BATCH_PREFIX,
  GOOGLE_SELLER_RATINGS_WINDOW_MS,
  REMOVAL_WIRE_PREFIX,
  SHOP_REDACT_BATCH_PREFIX,
  computeDeliveryNextAttempt,
  evaluateGoogleSellerRatingsEligibility,
  isValidBatchKey,
  renderPartnerSyndicationPayload,
  signSyndicationPayload,
  validateSyndicationTargetInput,
  type GoogleSellerRatingsEligibility,
  type PartnerPayload,
  type RetailSyndicationPartner,
  type SyndicationTransport,
} from "../domain/retail-syndication-delivery.ts";
import { validateSftpHost } from "../domain/retail-syndication-input.ts";
import { redactUrlQuery, validateHttpsMediaUrl } from "../domain/ssrf.ts";
import {
  insiderLabel,
  type SyndicationChannel,
  type SyndicationReviewRecord,
} from "../domain/syndication-feed.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { requiredRow, withTenantTransaction, type Db } from "../store/db.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import {
  DEFAULT_REMOVAL_PAGE_SIZE,
  enqueueEraseRemoval,
  enqueueShopRedactionRemovals,
} from "../store/retail-syndication.ts";
import {
  assertTenantActive,
  lockActiveTenantGeneration,
  lockTenantLifecycle,
  lockTenantStateWithGeneration,
} from "../store/tenants.ts";
import { defaultResolveHostIps, pinnedLookup, selectPinnedIp } from "./pinned-https.ts";
import {
  SftpTransportError,
  createOpenSshSftpAdapter,
  sftpFileName,
  type SftpTransportAdapter,
} from "./sftp-transport.ts";
import { deliveryPlan, feedContext, FeedPlanUnavailable } from "./feed-snapshot.ts";
import type { SyndicationFeedService } from "./syndication-feed.ts";

export const RETAIL_SYNDICATION_CREDENTIAL_INFO = "archway-reviews:v1:retail-syndication-cred";
export const DEFAULT_SYNDICATION_TIMEOUT_MS = 15_000;
export const DEFAULT_SYNDICATION_DISPATCH_LIMIT = 10;
const MAX_SYNDICATION_DISPATCH_LIMIT = 100;
export const SYNDICATION_DISPATCH_LEASE_MS = 120_000;
export const DEFAULT_SYNDICATION_MAX_TICK_MS = 20_000;

export interface SyndicationHttpRequest {
  readonly url: URL;
  /** The validated public IP the socket must connect to (DNS-rebinding guard). */
  readonly pinnedIp: string;
  readonly method: "POST" | "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}
/** Resolves with the HTTP status; rejects on network error or timeout. Never follows redirects. */
export type SyndicationHttpTransport = (request: SyndicationHttpRequest) => Promise<{
  readonly status: number;
}>;

/**
 * Sends over `node:https` with the socket pinned to the validated IP while SNI, certificate
 * verification and the Host header stay bound to the URL hostname. The response body is
 * discarded unread, so nothing a partner returns can reach `last_error`.
 */
export function createPinnedSyndicationTransport(
  requestImpl: typeof nodeHttpsRequest = nodeHttpsRequest,
): SyndicationHttpTransport {
  return ({ url, pinnedIp, method, headers, body, timeoutMs }) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return new Promise((resolve, reject) => {
      const req = requestImpl(
        {
          protocol: "https:",
          hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
          headers: {
            ...headers,
            host: url.host,
            "content-length": String(Buffer.byteLength(body, "utf8")),
          },
          agent: false,
          timeout: timeoutMs,
          signal: AbortSignal.timeout(timeoutMs),
          lookup: pinnedLookup(pinnedIp),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          resolve({ status });
        },
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(body);
    });
  };
}

interface SealedCredential {
  readonly keyId: string;
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
}

function credentialKey(keyring: Keyring, tenantId: string, keyId: string): Buffer {
  const tenantKey = keyring.tenantKey(tenantId, keyId, "feed_token");
  return Buffer.from(
    hkdfSync("sha256", tenantKey, Buffer.alloc(0), RETAIL_SYNDICATION_CREDENTIAL_INFO, 32),
  );
}

function credentialAad(tenantId: string, targetId: string, partner: string): Buffer {
  return Buffer.from(`${tenantId}\0${targetId}\0${partner}`, "utf8");
}

function sealCredential(
  keyring: Keyring,
  tenantId: string,
  targetId: string,
  partner: RetailSyndicationPartner,
  plaintext: string,
): SealedCredential {
  const keyId = keyring.currentKeyId(tenantId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", credentialKey(keyring, tenantId, keyId), iv);
  cipher.setAAD(credentialAad(tenantId, targetId, partner));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { keyId, ciphertext, iv, tag: cipher.getAuthTag() };
}

function openCredential(
  keyring: Keyring,
  tenantId: string,
  targetId: string,
  partner: string,
  sealed: SealedCredential,
): string {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    credentialKey(keyring, tenantId, sealed.keyId),
    sealed.iv,
  );
  decipher.setAAD(credentialAad(tenantId, targetId, partner));
  decipher.setAuthTag(sealed.tag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
}

interface TargetRow {
  readonly id: string;
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  readonly endpointUrl: string;
  readonly partnerAccountId: string | null;
  readonly authHeaderName: string;
  readonly keyId: string | null;
  readonly credentialCiphertext: Buffer | null;
  readonly credentialIv: Buffer | null;
  readonly credentialTag: Buffer | null;
  readonly enabled: boolean;
  readonly sftpHost: string | null;
  readonly sftpPort: number | null;
  readonly sftpUsername: string | null;
  readonly sftpRemotePath: string | null;
  readonly sftpHostKeySha256: string | null;
  readonly sftpHostPublicKey: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const TARGET_COLUMNS = `id, partner, channel, transport, endpoint_url as "endpointUrl",
  partner_account_id as "partnerAccountId", auth_header_name as "authHeaderName",
  key_id as "keyId", credential_ciphertext as "credentialCiphertext",
  credential_iv as "credentialIv", credential_tag as "credentialTag", enabled,
  sftp_host as "sftpHost", sftp_port as "sftpPort", sftp_username as "sftpUsername",
  sftp_remote_path as "sftpRemotePath", sftp_host_key_sha256 as "sftpHostKeySha256",
  sftp_host_public_key as "sftpHostPublicKey",
  created_at as "createdAt", updated_at as "updatedAt"`;

/** The pinned destination of an `sftp_direct` target. Never the private key. */
export interface SyndicationTargetSftpView {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly remotePath: string;
  readonly hostKeySha256: string;
}

/** A target as callers see it: never the credential, never a presigned query string. */
export interface SyndicationTargetView {
  readonly id: string;
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  readonly endpointUrl: string;
  readonly partnerAccountId: string | null;
  readonly authHeaderName: string;
  readonly hasCredential: boolean;
  readonly sftp: SyndicationTargetSftpView | null;
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function toView(row: TargetRow): SyndicationTargetView {
  const sftp =
    row.sftpHost !== null &&
    row.sftpPort !== null &&
    row.sftpUsername !== null &&
    row.sftpRemotePath !== null &&
    row.sftpHostKeySha256 !== null
      ? {
          host: row.sftpHost,
          port: row.sftpPort,
          username: row.sftpUsername,
          remotePath: row.sftpRemotePath,
          hostKeySha256: row.sftpHostKeySha256,
        }
      : null;
  return {
    id: row.id,
    partner: row.partner,
    channel: row.channel,
    transport: row.transport,
    endpointUrl: redactUrlQuery(row.endpointUrl),
    partnerAccountId: row.partnerAccountId,
    authHeaderName: row.authHeaderName,
    hasCredential: row.credentialCiphertext !== null,
    sftp,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const DELIVERY_STATUSES = ["pending", "delivered", "failed", "dead_letter"] as const;
export type SyndicationDeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export function isDeliveryStatus(value: string): value is SyndicationDeliveryStatus {
  return DELIVERY_STATUSES.some((status) => status === value);
}

export interface SyndicationDeliveryView {
  readonly id: string;
  readonly targetId: string;
  readonly batchKey: string;
  readonly status: SyndicationDeliveryStatus;
  readonly reviewCount: number;
  readonly payloadSha256: string;
  readonly payloadBytes: number;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly lastHttpStatus: number | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
}

const DELIVERY_COLUMNS = `id, target_id as "targetId", batch_key as "batchKey", status,
  review_count as "reviewCount", payload_sha256 as "payloadSha256",
  payload_bytes as "payloadBytes", attempts, next_attempt_at as "nextAttemptAt",
  last_http_status as "lastHttpStatus", last_error as "lastError", created_at as "createdAt",
  delivered_at as "deliveredAt"`;

const DEFAULT_ANALYTICS_DAYS = 30;
const MAX_ANALYTICS_DAYS = 365;

export interface SyndicationPartnerAnalytics {
  readonly targetId: string;
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  readonly enabled: boolean;
  readonly deliveries: {
    readonly delivered: number;
    readonly failed: number;
    readonly deadLetter: number;
    readonly pending: number;
  };
  /** delivered / (delivered + failed + dead-lettered) in the window; `null` with none of those. */
  readonly successRate: number | null;
  /** Reviews in the latest delivered snapshot, whenever it was sent. */
  readonly reviewsSyndicated: number | null;
  readonly removalBatchesDelivered: number;
  readonly lastSuccessfulSyncAt: Date | null;
}

export interface SyndicationFeedAnalytics {
  readonly channel: SyndicationChannel;
  readonly pullCount: number;
  readonly reviewsLastPull: number | null;
  readonly lastPulledAt: Date | null;
}

export interface SyndicationAnalytics {
  readonly windowDays: number;
  readonly generatedAt: Date;
  readonly partners: readonly SyndicationPartnerAnalytics[];
  readonly feeds: readonly SyndicationFeedAnalytics[];
}

export interface SyndicationDispatchReport {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

const RESERVED_BATCH_PREFIXES = [ERASE_BATCH_PREFIX, SHOP_REDACT_BATCH_PREFIX];

type RemovedReviewIds = readonly string[] | null;

interface ClaimedDelivery {
  readonly id: string;
  readonly targetId: string;
  readonly deliveryKind: "snapshot" | "removal";
  readonly batchKey: string;
  readonly removedReviewIds: RemovedReviewIds;
  readonly attempts: number;
}

interface StoreReviewRow {
  reviewId: string;
  rating: number | null;
  title: string | null;
  body: string | null;
  authorName: string | null;
  verified: boolean;
  collectionMethod: "post_fulfillment" | "unsolicited";
  incentive: { disclosed?: boolean } | null;
  affiliation: "none" | "employee" | "affiliated";
  submittedAt: Date;
}

async function loadStoreReviews(
  db: Db,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<StoreReviewRow[]> {
  const { rows } = await db.query<StoreReviewRow>(
    `select r.id as "reviewId", v.rating, v.title, v.body,
       r.author_display_name as "authorName",
       (r.app_verification_status = 'verified_buyer') as verified,
       r.collection_method as "collectionMethod", r.incentive,
       r.affiliation::text as affiliation, r.submitted_at as "submittedAt"
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1 and r.subject_kind = 'store' and r.state = 'published'
       and r.submitted_at >= $2 and r.submitted_at <= $3
     order by r.submitted_at asc, r.id asc`,
    [tenantId, from, to],
  );
  return rows;
}

type DeliveryOutcome =
  | {
      ok: true;
      /** The HTTP status; `null` for an SFTP upload, which has none. */
      status: number | null;
      reviewCount: number;
      payloadSha256: string;
      payloadBytes: number;
    }
  | ReturnType<typeof fail>
  | "deferred"
  | null;

const TARGET_LEASE_HELD = (token: string, now: string) =>
  `exists (select 1 from retail_syndication_target t
           where t.tenant_id = $1 and t.id = retail_syndication_delivery.target_id
             and t.dispatch_lease_token = ${token} and t.dispatch_lease_until > ${now})`;

async function readTarget(db: Db, tenantId: string, targetId: string) {
  const { rows } = await db.query<TargetRow>(
    `select ${TARGET_COLUMNS} from retail_syndication_target where tenant_id = $1 and id = $2`,
    [tenantId, targetId],
  );
  return rows[0];
}

function digest(payload: PartnerPayload) {
  return {
    payloadSha256: createHash("sha256").update(payload.body, "utf8").digest("hex"),
    payloadBytes: Buffer.byteLength(payload.body, "utf8"),
  };
}

const fail = (error: string, statusCode: number | null = null) => ({
  ok: false as const,
  failure: { statusCode, error },
});

export interface RetailSyndicationDeliveryDeps {
  readonly pool: pg.Pool;
  readonly keyring: Keyring;
  readonly clock: Clock;
  readonly syndicationFeed: Pick<SyndicationFeedService, "prepareDeliverySnapshot">;
  /** Test seam for the HTTP leg; the SSRF and DNS checks still run before it is called. */
  readonly transportImpl?: SyndicationHttpTransport;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  /** Test seam for the SFTP leg; the host and DNS checks still run before it is called. */
  readonly sftpTransport?: SftpTransportAdapter;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly timeoutMs?: number;
  /** How long one `dispatchDueDeliveries` call may keep starting deliveries for its tenant. */
  readonly maxTickMs?: number;
  readonly removalPageSize?: number;
  readonly getEntitlements?: GetEntitlements;
  readonly getEntitlementsInTx?: (db: Db, tenantId: string) => Promise<TenantEntitlements>;
  /** Told when the plan lookup fails; that tick still sends removals and holds every snapshot. */
  readonly onEntitlementsError?: (error: unknown) => void;
}

export type RetailSyndicationDeliveryService = ReturnType<
  typeof createRetailSyndicationDeliveryService
>;

export function createRetailSyndicationDeliveryService(deps: RetailSyndicationDeliveryDeps) {
  const { pool, keyring, clock, syndicationFeed } = deps;
  const transport = deps.transportImpl ?? createPinnedSyndicationTransport(deps.httpsRequestImpl);
  const sftpTransport = deps.sftpTransport ?? createOpenSshSftpAdapter();
  const resolveHostIps = deps.resolveHostIps ?? defaultResolveHostIps;
  const maxTickMs = deps.maxTickMs ?? DEFAULT_SYNDICATION_MAX_TICK_MS;

  async function entitledChannelsFor(tenantId: string): Promise<readonly SyndicationChannel[]> {
    if (!deps.getEntitlements) return SYNDICATION_CHANNELS;
    try {
      const entitlements = await deps.getEntitlements(tenantId);
      return SYNDICATION_CHANNELS.filter((channel) =>
        allowsSyndicationChannel(entitlements, channel),
      );
    } catch (error) {
      deps.onEntitlementsError?.(error);
      return [];
    }
  }
  const removalPageSize = deps.removalPageSize ?? DEFAULT_REMOVAL_PAGE_SIZE;
  const timeoutMs = Math.min(
    deps.timeoutMs ?? DEFAULT_SYNDICATION_TIMEOUT_MS,
    SYNDICATION_DISPATCH_LEASE_MS / 2,
  );

  function run<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return withTenantTransaction(pool, tenantId, fn);
  }

  async function readSellerRatings(db: Db, tenantId: string) {
    const ctx = await feedContext(db, tenantId);
    const now = clock.now();
    const storeRows = await loadStoreReviews(
      db,
      tenantId,
      new Date(now.getTime() - GOOGLE_SELLER_RATINGS_WINDOW_MS),
      now,
    );
    return {
      ctx,
      reviews: () => {
        const reviews: SyndicationReviewRecord[] = [];
        for (const r of storeRows) {
          if (r.rating === null || r.body === null) continue;
          reviews.push({
            reviewId: r.reviewId,
            reviewerName: r.authorName,
            timestampIso: r.submittedAt.toISOString(),
            title: r.title,
            content: r.body,
            productUrl: ctx.storefrontBase,
            productName: ctx.publisherName,
            rating: r.rating,
            isVerifiedPurchase: r.verified,
            collectionMethod: r.collectionMethod,
            isIncentivized: isIncentivizedReview(r.incentive),
            incentiveDisclosure: incentiveDisclosureLabel(r.incentive),
            isSpam: false,
            insiderLabel: insiderLabel(r.affiliation),
          });
        }
        return reviews;
      },
    };
  }

  async function renderFor(
    tenantId: string,
    target: TargetRow,
    removedReviewIds: RemovedReviewIds,
    generation: string,
    dispatch?: { hold: ReturnType<typeof holdLease>; canExport: boolean },
  ): Promise<PartnerPayload | null> {
    // PowerReviews replaces the entire feed. A targeted erasure must retain survivors,
    // while shop redaction sends an empty replacement. Other partners accept IDs.
    const removal = removedReviewIds !== null;
    const replacement = removal && target.partner === "powerreviews";
    const markers = removal && !replacement;

    async function read(includeReviews: boolean) {
      const checkPlan = dispatch && includeReviews && !replacement;
      const products = includeReviews && target.partner !== "google_seller_ratings";
      const readProducts = products
        ? await syndicationFeed.prepareDeliverySnapshot(
            tenantId,
            target.channel,
            replacement
              ? { kind: "removal", generation, enrich: dispatch?.canExport ?? false }
              : { kind: "snapshot", generation },
          )
        : null;
      if (products && !readProducts) return null;
      const plan = deps.getEntitlementsInTx;
      if (checkPlan && !plan && !(await entitledChannelsFor(tenantId)).includes(target.channel))
        return null;

      // Complete every external wait before reading public text. Hold authorization
      // through the content query and release the client before encoding.
      if (dispatch && !(await dispatch.hold.prepare())) return null;
      return run(tenantId, async (db) => {
        const tenant = await lockTenantStateWithGeneration(db, tenantId);
        if (tenant?.lifecycleGeneration !== generation) return null;
        if (tenant.state !== "active" && !removal) return null;
        if (
          checkPlan &&
          plan &&
          !allowsSyndicationChannel(await deliveryPlan(() => plan(db, tenantId)), target.channel)
        )
          return null;
        if (dispatch && !(await dispatch.hold.holdsTarget(db, target))) return null;
        if (!includeReviews) return { ctx: await feedContext(db, tenantId), reviews: () => [] };
        return readProducts ? readProducts(db) : readSellerRatings(db, tenantId);
      });
    }

    const includeReviews = replacement
      ? removedReviewIds.length > 0
      : !markers || !!dispatch?.canExport;
    let loaded;
    try {
      loaded = await read(includeReviews);
    } catch (error) {
      if (!markers || !(error instanceof FeedPlanUnavailable)) throw error;
      deps.onEntitlementsError?.(error.cause);
    }
    // A failed billing query may have aborted the first transaction. Start a fresh
    // one for the IDs alone, rechecking the installation, destination and lease.
    if (!loaded && markers && includeReviews && !dispatch?.hold.lost) loaded = await read(false);
    if (!loaded) return null;
    const { ctx } = loaded;
    return renderPartnerSyndicationPayload({
      partner: target.partner,
      publisherName: ctx.publisherName,
      merchantDomain: ctx.merchantDomain,
      partnerAccountId: target.partnerAccountId,
      reviews: loaded.reviews(),
      removedReviewIds: removedReviewIds ?? [],
    });
  }

  function handBack(tenantId: string, deliveryIds: readonly string[], lease: Date) {
    return run(tenantId, (db) =>
      db.query(
        `update retail_syndication_delivery set next_attempt_at = $4
         where tenant_id = $1 and id = any($2::uuid[]) and next_attempt_at = $3
           and status in ('pending', 'failed')`,
        [tenantId, deliveryIds, lease, clock.now()],
      ),
    );
  }

  function releaseTargetLeases(
    tenantId: string,
    targetIds: readonly string[],
    token: string,
  ): Promise<unknown> {
    return run(tenantId, (db) =>
      db.query(
        `update retail_syndication_target
         set dispatch_lease_until = null, dispatch_lease_token = null
         where tenant_id = $1 and id = any($2::uuid[]) and dispatch_lease_token = $3`,
        [tenantId, targetIds, token],
      ),
    );
  }

  function holdLease(tenantId: string, row: ClaimedDelivery, claimedUntil: Date, token: string) {
    let current = claimedUntil;
    let lost = false;
    let chain: Promise<boolean> = Promise.resolve(true);
    async function lockCurrent(db: Db): Promise<boolean> {
      // Either lock can wait past expiry. Check the clock once we own both rows,
      // even if no other dispatcher has reclaimed this target yet.
      const held = await db.query(
        `select 1 from retail_syndication_target t
             join retail_syndication_delivery d on d.target_id = t.id and d.tenant_id = t.tenant_id
             where t.tenant_id = $1 and t.id = $2 and t.dispatch_lease_token = $3
               and t.dispatch_lease_until = $4 and d.next_attempt_at = $4
               and d.id = $5 and d.status in ('pending', 'failed')
             for update of t, d`,
        [tenantId, row.targetId, token, current, row.id],
      );
      return held.rowCount === 1 && current.getTime() > clock.now().getTime();
    }
    async function renewOnce(): Promise<boolean> {
      if (lost) return false;
      const next = new Date(clock.now().getTime() + SYNDICATION_DISPATCH_LEASE_MS);
      try {
        const renewed = await run(tenantId, async (db) => {
          if (!(await lockCurrent(db))) return false;
          const updated = await db.query(
            `with target as (
               update retail_syndication_target set dispatch_lease_until = $4
               where tenant_id = $1 and id = $5 and dispatch_lease_token = $6
               returning id
             )
             update retail_syndication_delivery d set next_attempt_at = $4
             from target
             where d.tenant_id = $1 and d.id = $2 and d.target_id = target.id
               and d.next_attempt_at = $3 and d.status in ('pending', 'failed')`,
            [tenantId, row.id, current, next, row.targetId, token],
          );
          return updated.rowCount === 1;
        });
        if (renewed) {
          current = next;
          return true;
        }
      } catch {}
      lost = true;
      return false;
    }
    const renew = () => (chain = chain.then(renewOnce));
    const heartbeat = setInterval(() => void renew(), SYNDICATION_DISPATCH_LEASE_MS / 3);
    heartbeat.unref();
    return {
      get lease(): Date {
        return current;
      },
      renew,
      lockCurrent,
      get lost(): boolean {
        return lost;
      },
      async prepare(): Promise<boolean> {
        clearInterval(heartbeat);
        return renew();
      },
      async holdsTarget(db: Db, target: TargetRow): Promise<boolean> {
        // Edits advance updated_at by at least one millisecond even under a frozen clock.
        const currentTarget = await db.query(
          `select 1 from retail_syndication_target
           where tenant_id = $1 and id = $2 and enabled
             and date_trunc('milliseconds', updated_at) = $3
             and dispatch_lease_token = $4 and dispatch_lease_until = $5
           for share`,
          [tenantId, target.id, target.updatedAt, token, current],
        );
        return currentTarget.rowCount === 1 && current.getTime() > clock.now().getTime();
      },
      remainingMs(): number | null {
        const remaining = current.getTime() - clock.now().getTime();
        return remaining < Math.min(timeoutMs, 1000) ? null : Math.min(timeoutMs, remaining);
      },
      async release(): Promise<void> {
        clearInterval(heartbeat);
        await chain;
      },
    };
  }

  /** The SFTP leg: same host re-check, DNS pin and claim as HTTP, then an upload to the pinned host key. */
  async function attemptSftp(
    tenantId: string,
    target: TargetRow,
    batchKey: string,
    render: () => Promise<PartnerPayload | null>,
    remainingMs: () => number | null,
  ): Promise<DeliveryOutcome> {
    const { sftpHost, sftpPort, sftpUsername, sftpRemotePath, sftpHostPublicKey } = target;
    if (
      sftpHost === null ||
      sftpPort === null ||
      sftpUsername === null ||
      sftpRemotePath === null ||
      sftpHostPublicKey === null
    ) {
      return fail("sftp_target_incomplete");
    }
    const host = validateSftpHost(sftpHost);
    if (!host.ok) {
      return fail(
        `ssrf_rejected:${host.error.startsWith("sftp_host_") ? host.error.slice(10) : "invalid_host"}`,
      );
    }
    let ips: readonly string[];
    try {
      ips = await resolveHostIps(host.value);
    } catch {
      return fail("ssrf_rejected:dns_error");
    }
    const pinnedIp = selectPinnedIp(ips);
    if (!pinnedIp) return fail("ssrf_rejected:private_ip");

    const payload = await render();
    if (!payload) return "deferred";
    const { payloadSha256, payloadBytes } = digest(payload);

    let privateKey: string;
    if (
      target.keyId &&
      target.credentialCiphertext &&
      target.credentialIv &&
      target.credentialTag
    ) {
      try {
        privateKey = openCredential(keyring, tenantId, target.id, target.partner, {
          keyId: target.keyId,
          ciphertext: target.credentialCiphertext,
          iv: target.credentialIv,
          tag: target.credentialTag,
        });
      } catch {
        return fail("credential_unavailable");
      }
    } else {
      return fail("credential_unavailable");
    }

    const fileName = sftpFileName({
      partner: target.partner,
      batchKey,
      timestampSec: Math.floor(clock.now().getTime() / 1000),
      contentType: payload.contentType,
    });
    const sendTimeoutMs = remainingMs();
    if (sendTimeoutMs === null) return null;
    try {
      await sftpTransport({
        hostAlias: host.value,
        pinnedIp,
        port: sftpPort,
        username: sftpUsername,
        remoteDir: sftpRemotePath,
        fileName,
        hostPublicKey: sftpHostPublicKey,
        privateKey,
        body: payload.body,
        timeoutMs: sendTimeoutMs,
      });
      return {
        ok: true,
        status: null,
        reviewCount: payload.reviewCount,
        payloadSha256,
        payloadBytes,
      };
    } catch (error) {
      const code = error instanceof SftpTransportError ? error.code : "sftp_failed";
      return fail(code === "sftp_failed" ? code : `sftp_${code}`);
    }
  }

  async function attempt(
    tenantId: string,
    target: TargetRow,
    batchKey: string,
    render: () => Promise<PartnerPayload | null>,
    remainingMs: () => number | null,
  ): Promise<DeliveryOutcome> {
    if (target.transport === "sftp_direct") {
      return attemptSftp(tenantId, target, batchKey, render, remainingMs);
    }
    const checked = validateHttpsMediaUrl(target.endpointUrl);
    if (!checked.ok) return fail(`ssrf_rejected:${checked.reason}`);
    const hostname = checked.url.hostname.replace(/^\[|\]$/g, "");
    let ips: readonly string[];
    try {
      ips = await resolveHostIps(hostname);
    } catch {
      return fail("ssrf_rejected:dns_error");
    }
    const pinnedIp = selectPinnedIp(ips);
    if (!pinnedIp) return fail("ssrf_rejected:private_ip");

    const payload = await render();
    if (!payload) return "deferred";
    const { payloadSha256, payloadBytes } = digest(payload);

    let credential: string | null = null;
    if (
      target.keyId &&
      target.credentialCiphertext &&
      target.credentialIv &&
      target.credentialTag
    ) {
      try {
        credential = openCredential(keyring, tenantId, target.id, target.partner, {
          keyId: target.keyId,
          ciphertext: target.credentialCiphertext,
          iv: target.credentialIv,
          tag: target.credentialTag,
        });
      } catch {
        return fail("credential_unavailable");
      }
    }

    const body =
      target.transport === "sftp_manifest"
        ? JSON.stringify({
            manifest_version: "1.0",
            partner: target.partner,
            partner_account_id: target.partnerAccountId,
            batch_key: batchKey,
            content_type: payload.contentType,
            payload_sha256: payloadSha256,
            payload_bytes: payloadBytes,
            review_count: payload.reviewCount,
            payload: payload.body,
          })
        : payload.body;
    const timestampSec = Math.floor(clock.now().getTime() / 1000);
    const headers: Record<string, string> = {
      "content-type":
        target.transport === "sftp_manifest"
          ? "application/json; charset=utf-8"
          : payload.contentType,
      "user-agent": "ArchwayReviews-Syndication/1",
      "x-archway-syndication-timestamp": String(timestampSec),
      "x-archway-payload-sha256": payloadSha256,
      "x-archway-batch-key": batchKey,
    };
    if (credential !== null) {
      headers[target.authHeaderName] = credential;
      headers["x-archway-signature"] = signSyndicationPayload(credential, timestampSec, body);
    }
    const sendTimeoutMs = remainingMs();
    if (sendTimeoutMs === null) return null;
    try {
      const { status } = await transport({
        url: checked.url,
        pinnedIp,
        method: target.transport === "signed_put" ? "PUT" : "POST",
        headers,
        body,
        timeoutMs: sendTimeoutMs,
      });
      if (status >= 200 && status < 300) {
        return { ok: true, status, reviewCount: payload.reviewCount, payloadSha256, payloadBytes };
      }
      return fail(status >= 300 && status < 400 ? "redirect_refused" : `http_${status}`, status);
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      return fail(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error");
    }
  }

  return {
    /**
     * Creates or replaces the tenant's target for a partner. The credential is sealed.
     * With `createOnly`, an existing target for the partner answers `stale_revision`.
     */
    async upsertTarget(
      rawTenantId: string,
      rawInput: unknown,
      options: { readonly createOnly?: boolean } = {},
    ): Promise<SyndicationTargetView> {
      const tenantId = canonicalUuid(rawTenantId);
      const parsed = validateSyndicationTargetInput(rawInput);
      if (!parsed.ok) {
        if (parsed.error === "invalid_expected_updated_at") {
          throw new ReviewError("invalid_command", { field: "expectedUpdatedAt" });
        }
        throw new ReviewError("invalid_content", { reason: parsed.error });
      }
      const input = parsed.value;
      const now = clock.now();
      return run(tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':retail_target:' || $2, 0))`,
          [tenantId, input.partner],
        );
        const existing = await db.query<{
          id: string;
          endpointUrl: string;
          transport: SyndicationTransport;
          authHeaderName: string;
          hasCredential: boolean;
          updatedAt: Date;
          sftpHost: string | null;
          sftpPort: number | null;
          sftpUsername: string | null;
          sftpHostKeySha256: string | null;
        }>(
          `select id, endpoint_url as "endpointUrl", transport, auth_header_name as "authHeaderName",
             credential_ciphertext is not null as "hasCredential", updated_at as "updatedAt",
             sftp_host as "sftpHost", sftp_port as "sftpPort", sftp_username as "sftpUsername",
             sftp_host_key_sha256 as "sftpHostKeySha256"
           from retail_syndication_target
           where tenant_id = $1 and partner = $2 for update`,
          [tenantId, input.partner],
        );
        const stored = existing.rows[0];
        if (options.createOnly === true && stored !== undefined) {
          throw new ReviewError("stale_revision");
        }
        if (
          input.expectedUpdatedAt !== null &&
          stored?.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new ReviewError("stale_revision");
        }
        const { sftp } = input;
        // An SFTP target's stored display URL is never an HTTPS target's endpoint, and back.
        const keptEndpoint =
          stored !== undefined && (stored.transport === "sftp_direct") === (sftp !== null)
            ? stored.endpointUrl
            : undefined;
        const endpointUrl =
          sftp !== null
            ? `sftp://${sftp.host.includes(":") ? `[${sftp.host}]` : sftp.host}:${sftp.port}${sftp.remotePath}`
            : (input.endpointUrl ?? keptEndpoint);
        if (endpointUrl === undefined) {
          throw new ReviewError("invalid_content", { reason: "invalid_endpoint_url" });
        }
        const sftpUnchanged =
          sftp !== null &&
          stored?.transport === "sftp_direct" &&
          stored.sftpHost === sftp.host &&
          stored.sftpPort === sftp.port &&
          stored.sftpUsername === sftp.username &&
          stored.sftpHostKeySha256 === sftp.hostKeySha256;
        if (
          sftp !== null &&
          input.credential === undefined &&
          !(stored?.transport === "sftp_direct" && stored.hasCredential)
        ) {
          throw new ReviewError("invalid_content", { reason: "sftp_private_key_required" });
        }
        const destinationChanged =
          sftp !== null ? !sftpUnchanged : stored?.endpointUrl !== endpointUrl;
        if (
          stored?.hasCredential &&
          input.credential === undefined &&
          (destinationChanged || stored.authHeaderName !== input.authHeaderName)
        ) {
          throw new ReviewError("invalid_content", {
            reason: "credential_required_on_endpoint_change",
          });
        }
        const targetId = stored?.id ?? randomUUID();
        const sealed =
          typeof input.credential === "string"
            ? sealCredential(keyring, tenantId, targetId, input.partner, input.credential)
            : null;
        const keepCredential = input.credential === undefined;
        const { rows } = await db.query<TargetRow>(
          `insert into retail_syndication_target (id, tenant_id, partner, channel, transport,
             endpoint_url, partner_account_id, auth_header_name, key_id, credential_ciphertext,
             credential_iv, credential_tag, enabled, created_at, updated_at,
             sftp_host, sftp_port, sftp_username, sftp_remote_path, sftp_host_key_sha256,
             sftp_host_public_key)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14,
             $16, $17, $18, $19, $20, $21)
           on conflict (tenant_id, partner) do update set
             channel = excluded.channel,
             transport = excluded.transport,
             endpoint_url = excluded.endpoint_url,
             sftp_host = excluded.sftp_host,
             sftp_port = excluded.sftp_port,
             sftp_username = excluded.sftp_username,
             sftp_remote_path = excluded.sftp_remote_path,
             sftp_host_key_sha256 = excluded.sftp_host_key_sha256,
             sftp_host_public_key = excluded.sftp_host_public_key,
             partner_account_id = excluded.partner_account_id,
             auth_header_name = excluded.auth_header_name,
             key_id = case when $15 then retail_syndication_target.key_id else excluded.key_id end,
             credential_ciphertext = case when $15
               then retail_syndication_target.credential_ciphertext
               else excluded.credential_ciphertext end,
             credential_iv = case when $15
               then retail_syndication_target.credential_iv else excluded.credential_iv end,
             credential_tag = case when $15
               then retail_syndication_target.credential_tag else excluded.credential_tag end,
             enabled = excluded.enabled,
             updated_at = greatest(excluded.updated_at,
               retail_syndication_target.updated_at + interval '1 millisecond')
           returning ${TARGET_COLUMNS}`,
          [
            targetId,
            tenantId,
            input.partner,
            input.channel,
            input.transport,
            endpointUrl,
            input.partnerAccountId,
            input.authHeaderName,
            sealed?.keyId ?? null,
            sealed?.ciphertext ?? null,
            sealed?.iv ?? null,
            sealed?.tag ?? null,
            input.enabled,
            now,
            keepCredential,
            sftp?.host ?? null,
            sftp?.port ?? null,
            sftp?.username ?? null,
            sftp?.remotePath ?? null,
            sftp?.hostKeySha256 ?? null,
            sftp?.hostPublicKey ?? null,
          ],
        );
        const view = toView(requiredRow(rows));
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_content" });
        return view;
      });
    },

    async listTargets(tenantId: string): Promise<SyndicationTargetView[]> {
      return run(tenantId, async (db) => {
        const { rows } = await db.query<TargetRow>(
          `select ${TARGET_COLUMNS} from retail_syndication_target
           where tenant_id = $1 order by partner`,
          [tenantId],
        );
        return rows.map(toView);
      });
    },

    async disableTarget(
      tenantId: string,
      targetId: string,
      options: { readonly expectedUpdatedAt: Date },
    ): Promise<SyndicationTargetView> {
      if (
        !(options?.expectedUpdatedAt instanceof Date) ||
        Number.isNaN(options.expectedUpdatedAt.getTime())
      ) {
        throw new ReviewError("invalid_command", { field: "expectedUpdatedAt" });
      }
      if (!isUuid(targetId)) throw new ReviewError("not_found");
      const row = await run(tenantId, async (db) => {
        if (!(await lockTenantConfig(db, tenantId))) return undefined;
        if (!(await lockTenantLifecycle(db, tenantId))) return undefined;
        const current = await db.query<{ updatedAt: Date }>(
          `select updated_at as "updatedAt" from retail_syndication_target
           where tenant_id = $1 and id = $2 for update`,
          [tenantId, targetId],
        );
        const stored = current.rows[0];
        if (!stored) return undefined;
        if (stored.updatedAt.getTime() !== options.expectedUpdatedAt.getTime()) {
          throw new ReviewError("stale_revision");
        }
        const { rows } = await db.query<TargetRow>(
          `update retail_syndication_target set enabled = false,
             updated_at = greatest($3::timestamptz, updated_at + interval '1 millisecond')
           where tenant_id = $1 and id = $2
           returning ${TARGET_COLUMNS}`,
          [tenantId, targetId, clock.now()],
        );
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_content" });
        return rows[0];
      });
      if (!row) throw new ReviewError("not_found");
      return toView(row);
    },

    async listDeliveries(
      tenantId: string,
      options: {
        readonly targetId?: string;
        readonly status?: SyndicationDeliveryStatus;
        readonly limit?: number;
      } = {},
    ): Promise<SyndicationDeliveryView[]> {
      const limit = options.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new ReviewError("invalid_command");
      }
      if (options.targetId !== undefined && !isUuid(options.targetId)) {
        throw new ReviewError("invalid_command");
      }
      if (options.status !== undefined && !isDeliveryStatus(options.status)) {
        throw new ReviewError("invalid_command");
      }
      return run(tenantId, async (db) => {
        const { rows } = await db.query<SyndicationDeliveryView>(
          `select ${DELIVERY_COLUMNS} from retail_syndication_delivery
           where tenant_id = $1
             and ($2::uuid is null or target_id = $2::uuid)
             and ($3::text is null or status = $3::text)
           order by created_at desc, id desc
           limit $4`,
          [tenantId, options.targetId ?? null, options.status ?? null, limit],
        );
        return rows;
      });
    },

    /** Renders the batch once to record its digest. Idempotent per (target, batchKey). */
    async enqueueDelivery(
      tenantId: string,
      targetId: string,
      options: { readonly batchKey: string },
    ): Promise<{
      readonly deliveryId: string;
      readonly duplicate: boolean;
      readonly reviewCount: number;
      readonly payloadSha256: string;
    }> {
      if (!isUuid(targetId)) throw new ReviewError("not_found");
      if (
        !isValidBatchKey(options.batchKey) ||
        RESERVED_BATCH_PREFIXES.some((prefix) => options.batchKey.startsWith(prefix))
      ) {
        throw new ReviewError("invalid_command", { reason: "invalid_batch_key" });
      }
      const { target, generation } = await run(tenantId, async (db) => ({
        target: await readTarget(db, tenantId, targetId),
        generation: await lockActiveTenantGeneration(db, tenantId),
      }));
      if (!target) throw new ReviewError("not_found");
      if (!target.enabled) {
        throw new ReviewError("invalid_command", { reason: "target_disabled" });
      }
      requireSyndicationChannel(await deps.getEntitlements?.(tenantId), target.channel);
      const payload = await renderFor(tenantId, target, null, generation);
      if (!payload) throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
      const { payloadSha256, payloadBytes } = digest(payload);
      const now = clock.now();
      return run(tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        if ((await lockActiveTenantGeneration(db, tenantId)) !== generation) {
          throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
        }
        const current = await readTarget(db, tenantId, targetId);
        if (!current?.enabled || current.updatedAt.getTime() !== target.updatedAt.getTime()) {
          throw new ReviewError("stale_revision");
        }
        if (deps.getEntitlementsInTx) {
          requireSyndicationChannel(await deps.getEntitlementsInTx(db, tenantId), target.channel);
        }
        const inserted = await db.query<{ id: string }>(
          `insert into retail_syndication_delivery (id, tenant_id, target_id, delivery_kind,
             batch_key, status, review_count, payload_sha256, payload_bytes, attempts,
             next_attempt_at, created_at)
           values ($1, $2, $3, 'snapshot', $4, 'pending', $5, $6, $7, 0, $8, $8)
           on conflict (tenant_id, target_id, delivery_kind, batch_key) do nothing
           returning id`,
          [
            randomUUID(),
            tenantId,
            targetId,
            options.batchKey,
            payload.reviewCount,
            payloadSha256,
            payloadBytes,
            now,
          ],
        );
        if (inserted.rows[0]) {
          return {
            deliveryId: inserted.rows[0].id,
            duplicate: false,
            reviewCount: payload.reviewCount,
            payloadSha256,
          };
        }
        const { rows } = await db.query<{
          id: string;
          reviewCount: number;
          payloadSha256: string;
        }>(
          `select id, review_count as "reviewCount", payload_sha256 as "payloadSha256"
           from retail_syndication_delivery
           where tenant_id = $1 and target_id = $2 and delivery_kind = 'snapshot'
             and batch_key = $3`,
          [tenantId, targetId, options.batchKey],
        );
        const row = requiredRow(rows);
        return {
          deliveryId: row.id,
          duplicate: true,
          reviewCount: row.reviewCount,
          payloadSha256: row.payloadSha256,
        };
      });
    },

    /**
     * Queues the removal a system batch key names. 0 when there is nothing to remove: an `erase:`
     * key whose review is not erased or was never published queues nothing and stays free.
     */
    async enqueueRemovalForTargets(
      rawTenantId: string,
      options: { readonly batchKey: string },
    ): Promise<number> {
      const tenantId = canonicalUuid(rawTenantId);
      const batchKey = options.batchKey.toLowerCase();
      const now = clock.now();
      const reviewId = batchKey.startsWith(ERASE_BATCH_PREFIX)
        ? batchKey.slice(ERASE_BATCH_PREFIX.length)
        : null;
      if (reviewId !== null && isUuid(reviewId)) {
        return run(tenantId, (db) => enqueueEraseRemoval(db, { tenantId, reviewId, now }));
      }
      if (batchKey === SHOP_REDACT_BATCH_PREFIX + tenantId) {
        return run(tenantId, (db) =>
          enqueueShopRedactionRemovals(db, { tenantId, now, pageSize: removalPageSize }),
        );
      }
      throw new ReviewError("invalid_command", { reason: "invalid_batch_key" });
    },

    /**
     * Puts a dead-lettered removal back in the queue with a fresh attempt budget. False when the
     * delivery is not a dead-lettered removal of this tenant.
     *
     * `enableTargetForRemoval` re-enables the removal's target in the same transaction. It is the
     * only way to enable a target of an inactive tenant, and such a target sends removals only.
     * False, with nothing changed, while a dispatcher holds the target.
     *
     * The delivery row is locked before the target is read, so a second requeue of the same
     * delivery waits, finds it pending and leaves the target alone.
     */
    async requeueDeadLetterRemoval(
      tenantId: string,
      deliveryId: string,
      options: { readonly enableTargetForRemoval?: boolean } = {},
    ): Promise<boolean> {
      if (!isUuid(deliveryId)) return false;
      return run(tenantId, async (db) => {
        const deadLetter = await db.query<{ target_id: string }>(
          `select target_id from retail_syndication_delivery
           where tenant_id = $1 and id = $2 and delivery_kind = 'removal'
             and status = 'dead_letter'
           for update`,
          [tenantId, deliveryId],
        );
        const targetId = deadLetter.rows[0]?.target_id;
        if (targetId === undefined) return false;
        const now = clock.now();
        const free = await db.query(
          `select 1 from retail_syndication_target
           where tenant_id = $1 and id = $2
             and (dispatch_lease_token is null or dispatch_lease_until <= $3)
           for update`,
          [tenantId, targetId, now],
        );
        if (free.rowCount !== 1) return false;
        if (options.enableTargetForRemoval === true) {
          await db.query(
            `update retail_syndication_target set enabled = true,
               updated_at = greatest($3::timestamptz, updated_at + interval '1 millisecond')
             where tenant_id = $1 and id = $2`,
            [tenantId, targetId, now],
          );
        }
        await db.query(
          `update retail_syndication_delivery
           set status = 'pending', attempts = 0, next_attempt_at = $3, last_error = null,
             last_http_status = null
           where tenant_id = $1 and id = $2`,
          [tenantId, deliveryId, now],
        );
        return true;
      });
    },

    /**
     * Claims at most one due delivery per target, and only for a target no other worker holds, so
     * one target's payloads are rendered and sent strictly one after another. A target's removals
     * go before its snapshots. An inactive tenant's removals still go out; its snapshots wait.
     * So do the snapshots of a channel the tenant's plan no longer includes, and every snapshot
     * while the plan cannot be read.
     */
    async dispatchDueDeliveries(
      rawTenantId: string,
      limit = DEFAULT_SYNDICATION_DISPATCH_LIMIT,
    ): Promise<SyndicationDispatchReport> {
      const tenantId = canonicalUuid(rawTenantId);
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SYNDICATION_DISPATCH_LIMIT) {
        throw new ReviewError("invalid_command");
      }
      const claimedAt = clock.now();
      const leaseUntil = new Date(claimedAt.getTime() + SYNDICATION_DISPATCH_LEASE_MS);
      const token = randomUUID();
      const entitledChannels = await entitledChannelsFor(tenantId);
      const { claimed, generation, active } = await run(tenantId, async (db) => {
        const tenant = await lockTenantStateWithGeneration(db, tenantId);
        if (!tenant) throw new ReviewError("not_found");
        const { rows } = await db.query<ClaimedDelivery>(
          `with due as (
             select d.target_id, min(d.next_attempt_at) as first_due
             from retail_syndication_delivery d
             join retail_syndication_target t on t.tenant_id = d.tenant_id and t.id = d.target_id
             where d.tenant_id = $1 and d.status in ('pending', 'failed')
               and d.next_attempt_at <= $2
               and (d.delivery_kind = 'removal' or t.channel = any($5::text[]))
             group by d.target_id
           ), free as (
             select t.id, t.channel from retail_syndication_target t
             join due on due.target_id = t.id
             where t.tenant_id = $1
               and (t.dispatch_lease_until is null or t.dispatch_lease_until <= $2)
             order by due.first_due, t.id
             limit $3
             for update of t skip locked
           ), picked as (
             select free.id as target_id, next.id
             from free cross join lateral (
               select d.id from retail_syndication_delivery d
               where d.tenant_id = $1 and d.target_id = free.id
                 and d.status in ('pending', 'failed') and d.next_attempt_at <= $2
                 and (d.delivery_kind = 'removal' or free.channel = any($5::text[]))
               order by (d.delivery_kind = 'removal') desc, d.next_attempt_at, d.id
               limit 1
               for update of d skip locked
             ) next
           ), leased as (
             update retail_syndication_target t
             set dispatch_lease_until = $4, dispatch_lease_token = $6
             from picked where t.tenant_id = $1 and t.id = picked.target_id
           )
           update retail_syndication_delivery d set next_attempt_at = $4
           from picked where d.tenant_id = $1 and d.id = picked.id
           returning d.id, d.target_id as "targetId", d.delivery_kind as "deliveryKind",
             d.batch_key as "batchKey",
             d.removed_review_ids as "removedReviewIds", d.attempts`,
          [
            tenantId,
            claimedAt,
            limit,
            leaseUntil,
            tenant.state === "active" ? entitledChannels : [],
            token,
          ],
        );
        return {
          claimed: rows,
          generation: tenant.lifecycleGeneration,
          active: tenant.state === "active",
        };
      });

      async function deliver(
        row: ClaimedDelivery,
      ): Promise<"delivered" | "retried" | "deadLettered" | undefined> {
        const hold = holdLease(tenantId, row, leaseUntil, token);
        let outcome: DeliveryOutcome;
        try {
          if (!(await hold.renew())) return undefined;
          try {
            const target = await run(tenantId, (db) => readTarget(db, tenantId, row.targetId));
            if (!target || !target.enabled) {
              outcome = fail("target_disabled");
            } else if (target.partner !== "powerreviews" && row.removedReviewIds?.length === 0) {
              outcome = fail("empty_removal_payload");
            } else {
              // Resolve the destination before reading public text. No approved
              // content may sit in memory waiting for a DNS or catalog response.
              outcome = await attempt(
                tenantId,
                target,
                row.deliveryKind === "removal" ? REMOVAL_WIRE_PREFIX + row.batchKey : row.batchKey,
                () =>
                  renderFor(tenantId, target, row.removedReviewIds, generation, {
                    hold,
                    canExport: active && entitledChannels.includes(target.channel),
                  }),
                hold.remainingMs,
              );
            }
          } catch (error) {
            if (error instanceof FeedPlanUnavailable) {
              deps.onEntitlementsError?.(error.cause);
              outcome = "deferred";
            } else {
              outcome = fail("render_failed");
            }
          }
        } finally {
          await hold.release();
        }
        if (outcome === null || hold.lost) return undefined;
        const lease = hold.lease;
        if (outcome === "deferred") {
          await handBack(tenantId, [row.id], lease);
          return undefined;
        }
        const finishedAt = clock.now();
        const attempts = row.attempts + 1;
        if (outcome.ok) {
          const updated = await run(tenantId, async (db) => {
            if (!(await hold.lockCurrent(db))) return null;
            const checkedAt = clock.now();
            return db.query(
              `update retail_syndication_delivery set status = 'delivered', attempts = $3,
                 last_http_status = $4, last_error = null, delivered_at = $5,
                 next_attempt_at = $5, review_count = $6, payload_sha256 = $7, payload_bytes = $8
               where tenant_id = $1 and id = $2 and next_attempt_at = $9
                 and status in ('pending', 'failed') and ${TARGET_LEASE_HELD("$10", "$11")}`,
              [
                tenantId,
                row.id,
                attempts,
                outcome.status,
                finishedAt,
                outcome.reviewCount,
                outcome.payloadSha256,
                outcome.payloadBytes,
                lease,
                token,
                checkedAt,
              ],
            );
          });
          return updated?.rowCount ? "delivered" : undefined;
        }
        const nextAttemptAt =
          outcome.failure.error === "target_disabled"
            ? null
            : computeDeliveryNextAttempt(attempts, finishedAt);
        const updated = await run(tenantId, async (db) => {
          if (!(await hold.lockCurrent(db))) return null;
          const checkedAt = clock.now();
          return db.query(
            `update retail_syndication_delivery set status = $3, attempts = $4,
               last_http_status = $5, last_error = $6, next_attempt_at = $7
             where tenant_id = $1 and id = $2 and next_attempt_at = $8
               and status in ('pending', 'failed') and ${TARGET_LEASE_HELD("$9", "$10")}`,
            [
              tenantId,
              row.id,
              nextAttemptAt === null ? "dead_letter" : "failed",
              attempts,
              outcome.failure.statusCode,
              outcome.failure.error,
              nextAttemptAt ?? finishedAt,
              lease,
              token,
              checkedAt,
            ],
          );
        });
        if (!updated?.rowCount) return undefined;
        return nextAttemptAt === null ? "deadLettered" : "retried";
      }

      const report = { claimed: claimed.length, delivered: 0, retried: 0, deadLettered: 0 };
      let released = 0;
      try {
        for (const [index, row] of claimed.entries()) {
          if (clock.now().getTime() - claimedAt.getTime() >= maxTickMs) {
            await handBack(
              tenantId,
              claimed.slice(index).map((r) => r.id),
              leaseUntil,
            );
            break;
          }
          try {
            const result = await deliver(row);
            if (result) report[result] += 1;
          } finally {
            await releaseTargetLeases(tenantId, [row.targetId], token);
            released++;
          }
        }
      } finally {
        // Retry a failed release and free any targets left over at the tick deadline.
        if (released < claimed.length) {
          await releaseTargetLeases(
            tenantId,
            claimed.slice(released).map((r) => r.targetId),
            token,
          ).catch(() => {});
        }
      }
      return report;
    },

    /**
     * Reach and health per partner target and per pull feed. Window counts cover deliveries
     * created, and feed pulls exported, in the last `days` days; the latest-sync figures do not.
     * One tenant transaction, two aggregate queries.
     */
    async syndicationAnalytics(
      tenantId: string,
      options: { readonly days?: number } = {},
    ): Promise<SyndicationAnalytics> {
      const days = options.days ?? DEFAULT_ANALYTICS_DAYS;
      if (!Number.isSafeInteger(days) || days < 1 || days > MAX_ANALYTICS_DAYS) {
        throw new ReviewError("invalid_command", { field: "days" });
      }
      const generatedAt = clock.now();
      const since = new Date(generatedAt.getTime() - days * 86_400_000);
      return run(tenantId, async (db) => {
        const partners = await db.query<Omit<SyndicationPartnerAnalytics, "successRate">>(
          `select t.id as "targetId", t.partner, t.channel, t.transport, t.enabled,
             jsonb_build_object(
               'delivered', count(d.id) filter (where d.status = 'delivered' and d.created_at >= $2),
               'failed', count(d.id) filter (where d.status = 'failed' and d.created_at >= $2),
               'deadLetter', count(d.id) filter (where d.status = 'dead_letter' and d.created_at >= $2),
               'pending', count(d.id) filter (where d.status = 'pending' and d.created_at >= $2)
             ) as deliveries,
             (array_agg(d.review_count order by d.delivered_at desc, d.id desc)
               filter (where d.status = 'delivered' and d.delivery_kind = 'snapshot'))[1]
               as "reviewsSyndicated",
             count(d.id) filter (where d.status = 'delivered' and d.delivery_kind = 'removal'
               and d.created_at >= $2)::int as "removalBatchesDelivered",
             max(d.delivered_at) as "lastSuccessfulSyncAt"
           from retail_syndication_target t
           left join retail_syndication_delivery d
             on d.tenant_id = t.tenant_id and d.target_id = t.id
           where t.tenant_id = $1
           group by t.id
           order by t.partner`,
          [tenantId, since],
        );
        const pulls = await db.query<SyndicationFeedAnalytics>(
          `select channel,
             count(*) filter (where exported_at >= $2)::int as "pullCount",
             (array_agg(review_count order by exported_at desc))[1] as "reviewsLastPull",
             max(exported_at) as "lastPulledAt"
           from syndication_export_log
           where tenant_id = $1
           group by channel`,
          [tenantId, since],
        );
        const pullByChannel = new Map(pulls.rows.map((row) => [row.channel, row]));
        return {
          windowDays: days,
          generatedAt,
          partners: partners.rows.map((row) => {
            const attempted =
              row.deliveries.delivered + row.deliveries.failed + row.deliveries.deadLetter;
            return {
              ...row,
              successRate: attempted === 0 ? null : row.deliveries.delivered / attempted,
            };
          }),
          feeds: SYNDICATION_CHANNELS.map(
            (channel) =>
              pullByChannel.get(channel) ?? {
                channel,
                pullCount: 0,
                reviewsLastPull: null,
                lastPulledAt: null,
              },
          ),
        };
      });
    },

    async evaluateGoogleSellerRatings(tenantId: string): Promise<GoogleSellerRatingsEligibility> {
      const now = clock.now();
      const { ctx, rows } = await run(tenantId, async (db) => ({
        ctx: await feedContext(db, tenantId),
        rows: await loadStoreReviews(
          db,
          tenantId,
          new Date(now.getTime() - GOOGLE_SELLER_RATINGS_WINDOW_MS),
          now,
        ),
      }));
      return evaluateGoogleSellerRatingsEligibility({
        merchantDomain: ctx.merchantDomain,
        now,
        reviews: rows.map((r) => ({
          reviewId: r.reviewId,
          rating: r.rating,
          timestampIso: r.submittedAt.toISOString(),
        })),
      });
    },
  };
}
