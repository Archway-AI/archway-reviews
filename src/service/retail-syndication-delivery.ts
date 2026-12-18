// Durable retail syndication delivery (Wave 9b). A target says where one partner receives a
// tenant's reviews; a delivery is one idempotent batch for that target. The dispatcher re-renders
// every attempt from the live feed, so a review erased or unpublished after enqueue never ships,
// re-checks the endpoint against SSRF with a DNS-pinned socket, and backs off to `dead_letter`.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as nodeHttpsRequest } from "node:https";
import { isIP } from "node:net";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { allResolvedIpsArePublic } from "../domain/outbound-webhooks.ts";
import {
  GOOGLE_SELLER_RATINGS_WINDOW_MS,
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
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import type { SyndicationChannel, SyndicationReviewRecord } from "../domain/syndication-feed.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import { assertTenantActive, lockTenantLifecycle } from "../store/tenants.ts";
import type { SyndicationFeedService } from "./syndication-feed.ts";

/** HKDF `info` that separates the credential subkey from every other `feed_token` use. */
export const RETAIL_SYNDICATION_CREDENTIAL_INFO = "archway-reviews:v1:retail-syndication-cred";
export const DEFAULT_SYNDICATION_TIMEOUT_MS = 15_000;
export const DEFAULT_SYNDICATION_DISPATCH_LIMIT = 10;
const MAX_SYNDICATION_DISPATCH_LIMIT = 100;
/** A claimed delivery is hidden from other dispatchers this long; must exceed the HTTP timeout. */
export const SYNDICATION_DISPATCH_LEASE_MS = 120_000;
/** One worker serves every tenant in turn, so a tenant with a slow partner gets a bounded share. */
export const DEFAULT_SYNDICATION_MAX_TICK_MS = 20_000;

// ---------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------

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
    const family = pinnedIp.includes(":") ? 6 : 4;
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
          lookup(_host, opts, cb) {
            if (opts && typeof opts === "object" && opts.all) {
              cb(null, [{ address: pinnedIp, family }]);
            } else {
              cb(null, pinnedIp, family);
            }
          },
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

async function defaultResolveHostIps(hostname: string): Promise<readonly string[]> {
  if (isIP(hostname) !== 0) return [hostname];
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

// ---------------------------------------------------------------------------------------------
// Credential sealing
// ---------------------------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------------------------
// Rows and views
// ---------------------------------------------------------------------------------------------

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
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const TARGET_COLUMNS = `id, partner, channel, transport, endpoint_url as "endpointUrl",
  partner_account_id as "partnerAccountId", auth_header_name as "authHeaderName",
  key_id as "keyId", credential_ciphertext as "credentialCiphertext",
  credential_iv as "credentialIv", credential_tag as "credentialTag", enabled,
  created_at as "createdAt", updated_at as "updatedAt"`;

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
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function redactEndpoint(raw: string): string {
  const url = URL.parse(raw);
  if (!url) return "";
  return url.search ? `${url.origin}${url.pathname}?[redacted]` : url.href;
}

function toView(row: TargetRow): SyndicationTargetView {
  return {
    id: row.id,
    partner: row.partner,
    channel: row.channel,
    transport: row.transport,
    endpointUrl: redactEndpoint(row.endpointUrl),
    partnerAccountId: row.partnerAccountId,
    authHeaderName: row.authHeaderName,
    hasCredential: row.credentialCiphertext !== null,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type SyndicationDeliveryStatus = "pending" | "delivered" | "failed" | "dead_letter";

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

export interface SyndicationDispatchReport {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

interface FeedContext {
  readonly publisherName: string;
  readonly storefrontBase: string;
  readonly merchantDomain: string | null;
}

async function feedContext(db: Db, tenantId: string): Promise<FeedContext> {
  const prof = await activeProfileRevision(db, tenantId);
  const host = prof?.profile.host;
  const storefrontBase =
    host?.storefrontBaseUrl?.replace(/\/+$/, "") ||
    (host?.shopDomain ? `https://${host.shopDomain}` : "https://store.example.com");
  const merchantDomain =
    host?.shopDomain ??
    (host?.storefrontBaseUrl ? (URL.parse(host.storefrontBaseUrl)?.hostname ?? null) : null);
  const publisherName = prof?.profile.requestPolicy.senderName ?? host?.shopDomain ?? "Merchant";
  return { publisherName, storefrontBase, merchantDomain };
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

/** Published store reviews submitted in [from, to]. No rating filter, ever. */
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

function insiderLabel(affiliation: StoreReviewRow["affiliation"]): string | null {
  if (affiliation === "employee") return "Reviewer is an employee of the brand";
  if (affiliation === "affiliated") return "Reviewer has a material connection to the brand";
  return null;
}

type Failure = { readonly statusCode: number | null; readonly error: string };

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
  readonly syndicationFeed: Pick<SyndicationFeedService, "streamPublishedReviews">;
  /** Test seam for the HTTP leg; the SSRF and DNS checks still run before it is called. */
  readonly transportImpl?: SyndicationHttpTransport;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly timeoutMs?: number;
  /** How long one `dispatchDueDeliveries` call may keep starting deliveries for its tenant. */
  readonly maxTickMs?: number;
}

export type RetailSyndicationDeliveryService = ReturnType<
  typeof createRetailSyndicationDeliveryService
>;

export function createRetailSyndicationDeliveryService(deps: RetailSyndicationDeliveryDeps) {
  const { pool, keyring, clock, syndicationFeed } = deps;
  const transport = deps.transportImpl ?? createPinnedSyndicationTransport(deps.httpsRequestImpl);
  const resolveHostIps = deps.resolveHostIps ?? defaultResolveHostIps;
  const maxTickMs = deps.maxTickMs ?? DEFAULT_SYNDICATION_MAX_TICK_MS;
  const timeoutMs = Math.min(
    deps.timeoutMs ?? DEFAULT_SYNDICATION_TIMEOUT_MS,
    SYNDICATION_DISPATCH_LEASE_MS / 2,
  );

  function run<T>(tenantId: string, fn: (db: Db) => Promise<T>): Promise<T> {
    return withTenantTransaction(pool, tenantId, fn);
  }

  /** Renders the target's payload from what is published right now. */
  async function renderFor(tenantId: string, target: TargetRow): Promise<PartnerPayload> {
    const now = clock.now();
    const { ctx, storeRows } = await run(tenantId, async (db) => ({
      ctx: await feedContext(db, tenantId),
      storeRows:
        target.partner === "google_seller_ratings"
          ? await loadStoreReviews(
              db,
              tenantId,
              new Date(now.getTime() - GOOGLE_SELLER_RATINGS_WINDOW_MS),
              now,
            )
          : [],
    }));
    const reviews: SyndicationReviewRecord[] = [];
    if (target.partner === "google_seller_ratings") {
      // Seller ratings are store reviews. A row whose revision was erased has no content.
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
          isIncentivized: r.incentive?.disclosed === true,
          isSpam: false,
          insiderLabel: insiderLabel(r.affiliation),
        });
      }
    } else {
      for await (const r of syndicationFeed.streamPublishedReviews(tenantId, target.channel)) {
        reviews.push(r);
      }
    }
    return renderPartnerSyndicationPayload({
      partner: target.partner,
      publisherName: ctx.publisherName,
      merchantDomain: ctx.merchantDomain,
      partnerAccountId: target.partnerAccountId,
      reviews,
    });
  }

  /**
   * Holds one claimed row's lease while this dispatcher works on it. A heartbeat renews it during
   * preparation; `claimForSend` stops the heartbeat and renews once more, so the send and the
   * final status write both run under one lease that outlives the HTTP timeout. Once a renewal
   * fails, the lease stays lost and the row is left to whichever dispatcher now holds it.
   */
  function holdLease(tenantId: string, deliveryId: string, claimedUntil: Date) {
    let current = claimedUntil;
    let lost = false;
    let chain: Promise<boolean> = Promise.resolve(true);
    async function renewOnce(): Promise<boolean> {
      if (lost) return false;
      const next = new Date(clock.now().getTime() + SYNDICATION_DISPATCH_LEASE_MS);
      try {
        const renewed = await run(tenantId, (db) =>
          db.query(
            `update retail_syndication_delivery set next_attempt_at = $4
             where tenant_id = $1 and id = $2 and next_attempt_at = $3
               and status in ('pending', 'failed')`,
            [tenantId, deliveryId, current, next],
          ),
        );
        if (renewed.rowCount) {
          current = next;
          return true;
        }
      } catch {
        // Ownership is unknown; treat it as lost rather than risk a duplicate send.
      }
      lost = true;
      return false;
    }
    // Renewals run one after another, so each compares against the lease the last one wrote.
    const renew = () => (chain = chain.then(renewOnce));
    const heartbeat = setInterval(() => void renew(), SYNDICATION_DISPATCH_LEASE_MS / 3);
    heartbeat.unref();
    return {
      get lease(): Date {
        return current;
      },
      renew,
      claimForSend(): Promise<boolean> {
        clearInterval(heartbeat);
        return renew();
      },
      /** Stops the heartbeat and waits for a renewal in flight, so `lease` is final. */
      async release(): Promise<void> {
        clearInterval(heartbeat);
        await chain;
      },
    };
  }

  /**
   * One attempt. Errors are a fixed vocabulary: never a credential or a response body. Returns
   * null, unsent, when `claimForSend` reports the row's lease was lost during preparation.
   */
  async function attempt(
    tenantId: string,
    target: TargetRow,
    batchKey: string,
    payload: PartnerPayload,
    payloadSha256: string,
    claimForSend: () => Promise<boolean>,
  ): Promise<{ ok: true; status: number } | { ok: false; failure: Failure } | null> {
    const checked = validateHttpsMediaUrl(target.endpointUrl);
    if (!checked.ok) return fail(`ssrf_rejected:${checked.reason}`);
    const hostname = checked.url.hostname.replace(/^\[|\]$/g, "");
    let ips: readonly string[];
    try {
      ips = await resolveHostIps(hostname);
    } catch {
      return fail("ssrf_rejected:dns_error");
    }
    if (!allResolvedIpsArePublic(ips)) return fail("ssrf_rejected:private_ip");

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
            payload_bytes: Buffer.byteLength(payload.body, "utf8"),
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
    if (!(await claimForSend())) return null;
    try {
      const { status } = await transport({
        url: checked.url,
        pinnedIp: ips[0]!,
        method: target.transport === "signed_put" ? "PUT" : "POST",
        headers,
        body,
        timeoutMs,
      });
      if (status >= 200 && status < 300) return { ok: true, status };
      return fail(status >= 300 && status < 400 ? "redirect_refused" : `http_${status}`, status);
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      return fail(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error");
    }
  }

  return {
    /** Creates or replaces the tenant's target for a partner. The credential is sealed. */
    async upsertTarget(tenantId: string, rawInput: unknown): Promise<SyndicationTargetView> {
      const parsed = validateSyndicationTargetInput(rawInput);
      if (!parsed.ok) throw new ReviewError("invalid_content", { reason: parsed.error });
      const input = parsed.value;
      const now = clock.now();
      return run(tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        // Serialize upserts per (tenant, partner): the credential is sealed to the row's id.
        await db.query(
          `select pg_advisory_xact_lock(hashtextextended($1::text || ':retail_target:' || $2, 0))`,
          [tenantId, input.partner],
        );
        const existing = await db.query<{
          id: string;
          endpointUrl: string;
          authHeaderName: string;
          hasCredential: boolean;
        }>(
          `select id, endpoint_url as "endpointUrl", auth_header_name as "authHeaderName",
             credential_ciphertext is not null as "hasCredential"
           from retail_syndication_target
           where tenant_id = $1 and partner = $2 for update`,
          [tenantId, input.partner],
        );
        const stored = existing.rows[0];
        // A kept credential must never follow the target to another host or header.
        if (
          stored?.hasCredential &&
          input.credential === undefined &&
          (new URL(stored.endpointUrl).origin !== new URL(input.endpointUrl).origin ||
            stored.authHeaderName !== input.authHeaderName)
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
        // `undefined` keeps the stored credential; `null` clears it; a string replaces it.
        const keepCredential = input.credential === undefined;
        const { rows } = await db.query<TargetRow>(
          `insert into retail_syndication_target (id, tenant_id, partner, channel, transport,
             endpoint_url, partner_account_id, auth_header_name, key_id, credential_ciphertext,
             credential_iv, credential_tag, enabled, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
           on conflict (tenant_id, partner) do update set
             channel = excluded.channel,
             transport = excluded.transport,
             endpoint_url = excluded.endpoint_url,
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
             updated_at = excluded.updated_at
           returning ${TARGET_COLUMNS}`,
          [
            targetId,
            tenantId,
            input.partner,
            input.channel,
            input.transport,
            input.endpointUrl,
            input.partnerAccountId,
            input.authHeaderName,
            sealed?.keyId ?? null,
            sealed?.ciphertext ?? null,
            sealed?.iv ?? null,
            sealed?.tag ?? null,
            input.enabled,
            now,
            keepCredential,
          ],
        );
        return toView(rows[0]!);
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

    async disableTarget(tenantId: string, targetId: string): Promise<SyndicationTargetView> {
      if (!isUuid(targetId)) throw new ReviewError("not_found");
      const row = await run(tenantId, async (db) => {
        const { rows } = await db.query<TargetRow>(
          `update retail_syndication_target set enabled = false, updated_at = $3
           where tenant_id = $1 and id = $2
           returning ${TARGET_COLUMNS}`,
          [tenantId, targetId, clock.now()],
        );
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
      if (
        options.status !== undefined &&
        !["pending", "delivered", "failed", "dead_letter"].includes(options.status)
      ) {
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
      if (!isValidBatchKey(options.batchKey)) {
        throw new ReviewError("invalid_command", { reason: "invalid_batch_key" });
      }
      const target = await run(tenantId, (db) => readTarget(db, tenantId, targetId));
      if (!target) throw new ReviewError("not_found");
      if (!target.enabled) {
        throw new ReviewError("invalid_command", { reason: "target_disabled" });
      }
      const payload = await renderFor(tenantId, target);
      const { payloadSha256, payloadBytes } = digest(payload);
      const now = clock.now();
      return run(tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        const inserted = await db.query<{ id: string }>(
          `insert into retail_syndication_delivery (id, tenant_id, target_id, batch_key, status,
             review_count, payload_sha256, payload_bytes, attempts, next_attempt_at, created_at)
           values ($1, $2, $3, $4, 'pending', $5, $6, $7, 0, $8, $8)
           on conflict (tenant_id, target_id, batch_key) do nothing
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
           where tenant_id = $1 and target_id = $2 and batch_key = $3`,
          [tenantId, targetId, options.batchKey],
        );
        const row = rows[0]!;
        return {
          deliveryId: row.id,
          duplicate: true,
          reviewCount: row.reviewCount,
          payloadSha256: row.payloadSha256,
        };
      });
    },

    async dispatchDueDeliveries(
      tenantId: string,
      limit = DEFAULT_SYNDICATION_DISPATCH_LIMIT,
    ): Promise<SyndicationDispatchReport> {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SYNDICATION_DISPATCH_LIMIT) {
        throw new ReviewError("invalid_command");
      }
      const claimedAt = clock.now();
      const leaseUntil = new Date(claimedAt.getTime() + SYNDICATION_DISPATCH_LEASE_MS);
      const claimed = await run(tenantId, async (db) => {
        const lifecycle = await lockTenantLifecycle(db, tenantId);
        if (!lifecycle) throw new ReviewError("not_found");
        // Never send for an uninstalled or redacting tenant.
        if (lifecycle === "inactive") return [];
        const { rows } = await db.query<{
          id: string;
          targetId: string;
          batchKey: string;
          attempts: number;
        }>(
          `with due as (
             select d.id from retail_syndication_delivery d
             where d.tenant_id = $1 and d.status in ('pending', 'failed')
               and d.next_attempt_at <= $2
             order by d.next_attempt_at, d.id
             limit $3
             for update skip locked
           )
           update retail_syndication_delivery d set next_attempt_at = $4
           from due where d.tenant_id = $1 and d.id = due.id
           returning d.id, d.target_id as "targetId", d.batch_key as "batchKey", d.attempts`,
          [tenantId, claimedAt, limit, leaseUntil],
        );
        return rows;
      });

      let delivered = 0;
      let retried = 0;
      let deadLettered = 0;
      for (const [index, row] of claimed.entries()) {
        if (clock.now().getTime() - claimedAt.getTime() >= maxTickMs) {
          // Out of time. Hand the rows not started back, so the next tick takes them at once
          // and they do not wait out the lease.
          const unstarted = claimed.slice(index).map((r) => r.id);
          await run(tenantId, (db) =>
            db.query(
              `update retail_syndication_delivery set next_attempt_at = $4
               where tenant_id = $1 and id = any($2::uuid[]) and next_attempt_at = $3
                 and status in ('pending', 'failed')`,
              [tenantId, unstarted, leaseUntil, clock.now()],
            ),
          );
          break;
        }
        // Rows run one at a time, so renew this row's lease before its attempt. If another
        // dispatcher took it after the batch lease ran out, leave it to that dispatcher.
        const hold = holdLease(tenantId, row.id, leaseUntil);
        let outcome: { ok: true; status: number } | { ok: false; failure: Failure } | null;
        let fresh: { reviewCount: number; payloadSha256: string; payloadBytes: number } | null =
          null;
        try {
          if (!(await hold.renew())) continue;
          try {
            const target = await run(tenantId, (db) => readTarget(db, tenantId, row.targetId));
            if (!target || !target.enabled) {
              outcome = fail("target_disabled");
            } else {
              // Re-render, so a review erased or unpublished since enqueue is not sent.
              const payload = await renderFor(tenantId, target);
              const d = digest(payload);
              fresh = { reviewCount: payload.reviewCount, ...d };
              outcome = await attempt(
                tenantId,
                target,
                row.batchKey,
                payload,
                d.payloadSha256,
                hold.claimForSend,
              );
            }
          } catch {
            // A failure before the send still counts as an attempt, so the row backs off.
            outcome = fail("render_failed");
          }
        } finally {
          await hold.release();
        }
        // Another dispatcher owns the row now; it sends and records the outcome, not us.
        if (outcome === null) continue;
        const lease = hold.lease;
        const finishedAt = clock.now();
        const attempts = row.attempts + 1;
        if (outcome.ok) {
          const updated = await run(tenantId, (db) =>
            db.query(
              `update retail_syndication_delivery set status = 'delivered', attempts = $3,
                 last_http_status = $4, last_error = null, delivered_at = $5,
                 next_attempt_at = $5, review_count = $6, payload_sha256 = $7, payload_bytes = $8
               where tenant_id = $1 and id = $2 and next_attempt_at = $9
                 and status in ('pending', 'failed')`,
              [
                tenantId,
                row.id,
                attempts,
                outcome.status,
                finishedAt,
                fresh!.reviewCount,
                fresh!.payloadSha256,
                fresh!.payloadBytes,
                lease,
              ],
            ),
          );
          if (updated.rowCount) delivered += 1;
          continue;
        }
        // A disabled target never recovers on its own; anything else backs off.
        const nextAttemptAt =
          outcome.failure.error === "target_disabled"
            ? null
            : computeDeliveryNextAttempt(attempts, finishedAt);
        const updated = await run(tenantId, (db) =>
          db.query(
            `update retail_syndication_delivery set status = $3, attempts = $4,
               last_http_status = $5, last_error = $6, next_attempt_at = $7
             where tenant_id = $1 and id = $2 and next_attempt_at = $8
               and status in ('pending', 'failed')`,
            [
              tenantId,
              row.id,
              nextAttemptAt === null ? "dead_letter" : "failed",
              attempts,
              outcome.failure.statusCode,
              outcome.failure.error,
              nextAttemptAt ?? finishedAt,
              lease,
            ],
          ),
        );
        if (updated.rowCount) {
          if (nextAttemptAt === null) deadLettered += 1;
          else retried += 1;
        }
      }
      return { claimed: claimed.length, delivered, retried, deadLettered };
    },

    /** Google Seller Ratings readiness over the tenant's published store reviews. */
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
