// Outbound webhook endpoints + signed, SSRF-guarded, retried delivery; and plan billing with
// Shopify `appSubscriptionCreate` checkout and entitlement resolution.
import { lookup as dnsLookup } from "node:dns/promises";
import { request as nodeHttpsRequest } from "node:https";
import { isIP } from "node:net";
import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
import {
  DEFAULT_SUBSCRIPTION,
  PLAN_CATALOG,
  hasCapability,
  isBillingInterval,
  isPlanTier,
  parseSubscriptionUpdate,
  planCyclePriceUsd,
  resolveEntitlements,
  type BillingInterval,
  type PlanTier,
  type SubscriptionStatus,
  type TenantEntitlements,
} from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  decryptTenantText,
  encryptTenantText,
  type KeyPurpose,
  type Keyring,
} from "../domain/keyring.ts";
import {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  allResolvedIpsArePublic,
  buildOutboundEnvelope,
  generateWebhookSigningSecret,
  isOutboundWebhookTopic,
  isValidEventId,
  nextWebhookRetryAt,
  prepareOutboundPayload,
  signOutboundWebhookPayload,
  validateOutboundWebhookInput,
} from "../domain/outbound-webhooks.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import * as store from "../store/webhooks-and-billing.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";

/** Key purpose for endpoint signing secrets stored encrypted at rest via tenant keyring. */
export const OUTBOUND_WEBHOOK_SECRET_PURPOSE: KeyPurpose = "outbound_webhook_secret";

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
export const DEFAULT_DISPATCH_LIMIT = 20;
export const MAX_DISPATCH_LIMIT = 500;
/** Bounded parallel fan-out + per-claim chunk size so all claimed rows finish well inside the 60s lease. */
const DISPATCH_CONCURRENCY = 8;
const MAX_CLAIM_BATCH = 24;
/** A claimed row is hidden from other dispatchers this long; must exceed the HTTP timeout. */
export const DISPATCH_LEASE_MS = 60_000;

function person(actor: Actor): asserts actor is Extract<Actor, { kind: "person" }> {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ReviewError("invalid_command");
  }
  return value;
}

async function entitlementsIn(db: Db, tenantId: string): Promise<TenantEntitlements> {
  const row = await store.getSubscription(db, tenantId);
  return resolveEntitlements(row ?? DEFAULT_SUBSCRIPTION);
}

// ---------------------------------------------------------------------------------------------
// Outbound webhook transport
// ---------------------------------------------------------------------------------------------

export interface WebhookTransportRequest {
  readonly url: URL;
  /** The validated public IP the socket must connect to (DNS-rebinding guard). */
  readonly pinnedIp: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}
/** Resolves with the HTTP status; rejects on network error or timeout. Never follows redirects. */
export type WebhookTransport = (request: WebhookTransportRequest) => Promise<{ status: number }>;

/**
 * POSTs over `node:https` with the TCP socket pinned to the validated IP while SNI, certificate
 * verification and the Host header stay bound to the URL hostname. Redirects are never followed:
 * a 3xx is returned as a failure status.
 */
export function createPinnedHttpsTransport(
  requestImpl: typeof nodeHttpsRequest = nodeHttpsRequest,
): WebhookTransport {
  return ({ url, pinnedIp, headers, body, timeoutMs }) => {
    const family = pinnedIp.includes(":") ? 6 : 4;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return new Promise((resolve, reject) => {
      const req = requestImpl(
        {
          protocol: "https:",
          hostname,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          // SNI must be a DNS name; an IP-literal URL verifies against the certificate's IP SAN.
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
          if (typeof res.destroy === "function") res.destroy();
          else res.resume();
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
// Outbound webhook service
// ---------------------------------------------------------------------------------------------

export interface OutboundWebhookServiceDeps {
  readonly pool: pg.Pool;
  readonly keyring: Keyring;
  readonly clock: Clock;
  /** Test seam for the HTTP leg; DNS/SSRF checks still run before it is called. */
  readonly transportImpl?: WebhookTransport;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly timeoutMs?: number;
}

export interface DispatchReport {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly deadLettered: number;
}

type Failure = { readonly statusCode: number | null; readonly error: string };

const fail = (error: string, statusCode: number | null = null) => ({
  ok: false as const,
  failure: { statusCode, error } satisfies Failure,
});

export type OutboundWebhookService = ReturnType<typeof createOutboundWebhookService>;

export function createOutboundWebhookService(deps: OutboundWebhookServiceDeps) {
  const { pool, keyring, clock } = deps;
  const transport = deps.transportImpl ?? createPinnedHttpsTransport(deps.httpsRequestImpl);
  const resolveHostIps = deps.resolveHostIps ?? defaultResolveHostIps;
  const timeoutMs = Math.min(deps.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS, DISPATCH_LEASE_MS / 2);

  function run<T>(tenantId: string, fn: (db: Db) => Promise<T>) {
    return withTenantTransaction(pool, tenantId, fn);
  }

  /** One delivery attempt. Returns the HTTP status on 2xx, or a failure to record. */
  async function attempt(
    tenantId: string,
    row: store.DueDelivery,
    now: Date,
  ): Promise<{ ok: true; status: number } | { ok: false; failure: Failure }> {
    const checked = validateHttpsMediaUrl(row.url);
    if (!checked.ok) return fail(`ssrf_rejected:${checked.reason}`);
    const hostname = checked.url.hostname.replace(/^\[|\]$/g, "");
    let ips: readonly string[];
    try {
      ips = await resolveHostIps(hostname);
    } catch {
      return fail("ssrf_rejected:dns_error");
    }
    if (!allResolvedIpsArePublic(ips)) return fail("ssrf_rejected:private_ip");

    let secret: string;
    try {
      secret = decryptTenantText(
        keyring,
        tenantId,
        OUTBOUND_WEBHOOK_SECRET_PURPOSE,
        row.secretKeyId,
        row.secretCiphertext,
      );
    } catch {
      return fail("secret_unavailable");
    }

    const timestampSec = Math.floor(now.getTime() / 1000);
    const body = buildOutboundEnvelope({
      eventId: row.eventId,
      topic: row.topic,
      createdAt: row.createdAt,
      data: row.payload,
    });
    const headers = {
      "content-type": "application/json",
      "user-agent": "ArchwayReviews-Webhooks/1",
      "x-archway-event-id": row.eventId,
      "x-archway-topic": row.topic,
      "x-archway-timestamp": String(timestampSec),
      "x-archway-signature": signOutboundWebhookPayload({
        secret,
        timestampSec,
        eventId: row.eventId,
        topic: row.topic,
        rawBody: body,
      }),
    };
    try {
      const { status } = await transport({
        url: checked.url,
        pinnedIp: ips[0]!,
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
    async listEndpoints(tenantId: string, actor: Actor) {
      person(actor);
      return run(tenantId, (db) => store.listEndpoints(db, tenantId));
    },

    /** Returns the plaintext signing secret exactly once; only ciphertext is stored. */
    async createEndpoint(tenantId: string, rawInput: unknown, actor: Actor) {
      person(actor);
      const parsed = validateOutboundWebhookInput(rawInput);
      if (!parsed.ok) throw new ReviewError("invalid_content", { reason: parsed.error });
      const input = parsed.value;
      const signingSecret = generateWebhookSigningSecret();
      const sealed = encryptTenantText(
        keyring,
        tenantId,
        OUTBOUND_WEBHOOK_SECRET_PURPOSE,
        signingSecret,
      );
      const endpoint = await run(tenantId, async (db) => {
        if (!hasCapability(await entitlementsIn(db, tenantId), "outboundWebhooks")) {
          throw new ReviewError("actor_not_allowed", {
            reason: "plan_entitlement_required",
            capability: "outboundWebhooks",
          });
        }
        await store.lockTenantEndpoints(db, tenantId);
        if ((await store.countEndpoints(db, tenantId)) >= MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
          throw new ReviewError("invalid_content", {
            reason: "endpoint_limit_reached",
            limit: MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
          });
        }
        return store.insertEndpoint(
          db,
          tenantId,
          {
            url: input.url,
            topics: input.topics,
            enabled: input.enabled,
            secretCiphertext: sealed.ciphertext,
            secretKeyId: sealed.keyId,
          },
          clock.now(),
        );
      });
      return { endpoint, signingSecret };
    },

    async deleteEndpoint(tenantId: string, endpointId: string, actor: Actor) {
      person(actor);
      if (!isUuid(endpointId)) throw new ReviewError("not_found");
      const deleted = await run(tenantId, (db) => store.deleteEndpoint(db, tenantId, endpointId));
      if (!deleted) throw new ReviewError("not_found");
      return { deleted: true as const, id: endpointId };
    },

    async listDeliveries(
      tenantId: string,
      options: { readonly endpointId?: string; readonly limit?: number },
      actor: Actor,
    ) {
      person(actor);
      const limit = boundedInt(options.limit, 1, 200, 50);
      const endpointId = options.endpointId ?? null;
      if (endpointId !== null && !isUuid(endpointId)) throw new ReviewError("invalid_command");
      return run(tenantId, (db) => store.listDeliveries(db, tenantId, { endpointId, limit }));
    },

    /**
     * Fans an event out to every enabled endpoint subscribed to its topic. Idempotent per
     * (endpoint, eventId). Payloads for unpublished content lose every rating-like field (FTC
     * 16 CFR 465). A tenant without the `outboundWebhooks` entitlement enqueues nothing.
     */
    async enqueueEvent(
      tenantId: string,
      event: { readonly eventId: string; readonly topic: string; readonly payload: unknown },
    ) {
      if (!isValidEventId(event.eventId)) throw new ReviewError("invalid_command");
      if (!isOutboundWebhookTopic(event.topic)) throw new ReviewError("invalid_command");
      const topic = event.topic;
      const shaped = prepareOutboundPayload(topic, event.payload);
      if (!shaped.ok) throw new ReviewError("invalid_content", { reason: shaped.error });
      const enqueued = await run(tenantId, async (db) => {
        if (!hasCapability(await entitlementsIn(db, tenantId), "outboundWebhooks")) return 0;
        return store.enqueueDeliveries(
          db,
          tenantId,
          { eventId: event.eventId, topic, payload: shaped.value },
          clock.now(),
        );
      });
      return { enqueued };
    },

    async dispatchDueDeliveries(
      tenantId: string,
      options: { readonly limit?: number } = {},
    ): Promise<DispatchReport> {
      const totalLimit = boundedInt(options.limit, 1, MAX_DISPATCH_LIMIT, DEFAULT_DISPATCH_LIMIT);
      let claimed = 0;
      let delivered = 0;
      let retried = 0;
      let deadLettered = 0;

      // Claim in bounded batches and process concurrently with lease fencing so no claimed job
      // sits idle past its 60-second lease waiting behind slow endpoints.
      while (claimed < totalLimit) {
        const batchSize = Math.min(totalLimit - claimed, MAX_CLAIM_BATCH);
        const claimedAt = clock.now();
        const leaseUntil = new Date(claimedAt.getTime() + DISPATCH_LEASE_MS);
        const rows = await run(tenantId, (db) =>
          store.claimDueDeliveries(db, tenantId, claimedAt, batchSize, leaseUntil),
        );
        if (rows.length === 0) break;
        claimed += rows.length;

        let cursor = 0;
        const workerCount = Math.min(DISPATCH_CONCURRENCY, rows.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= rows.length) break;
            const row = rows[idx]!;
            const now = clock.now();
            const outcome = row.enabled
              ? await attempt(tenantId, row, now)
              : { ok: false as const, failure: { statusCode: null, error: "endpoint_disabled" } };
            const finishedAt = clock.now();
            if (outcome.ok) {
              const updated = await run(tenantId, (db) =>
                store.markDelivered(db, tenantId, row.id, outcome.status, finishedAt, leaseUntil),
              );
              if (updated) delivered += 1;
              continue;
            }
            const nextAttemptAt = row.enabled
              ? nextWebhookRetryAt(row.attempts + 1, finishedAt)
              : null;
            const updated = await run(tenantId, (db) =>
              store.markFailed(db, tenantId, row.id, {
                ...outcome.failure,
                nextAttemptAt,
                expectedLeaseUntil: leaseUntil,
              }),
            );
            if (updated) {
              if (nextAttemptAt === null) deadLettered += 1;
              else retried += 1;
            }
          }
        });
        await Promise.all(workers);
        if (rows.length < batchSize) break;
      }

      return { claimed, delivered, retried, deadLettered };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Billing
// ---------------------------------------------------------------------------------------------

export interface CreateSubscriptionRequest {
  readonly tenantId: string;
  readonly planTier: PlanTier;
  readonly billingInterval: BillingInterval;
  readonly name: string;
  readonly priceUsd: number;
  readonly returnUrl: string;
  readonly test: boolean;
  readonly trialDays: number;
}

export interface CreateSubscriptionResult {
  readonly confirmationUrl: string;
  readonly externalSubscriptionId: string | null;
}

export interface BillingProvider {
  createSubscription(request: CreateSubscriptionRequest): Promise<CreateSubscriptionResult>;
}

/** The Shopify subscription name; `planFromShopifySubscriptionName` reverses it on webhooks. */
export function shopifySubscriptionName(tier: PlanTier, interval: BillingInterval): string {
  return `Archway Reviews ${PLAN_CATALOG[tier].name} (${interval})`;
}

export function planFromShopifySubscriptionName(
  name: string,
): { planTier: PlanTier; billingInterval: BillingInterval } | null {
  const match = /^Archway Reviews (\w+) \((monthly|annual)\)$/.exec(name.trim());
  if (!match) return null;
  const tier = match[1]!.toLowerCase();
  return isPlanTier(tier) && isBillingInterval(match[2])
    ? { planTier: tier, billingInterval: match[2] }
    : null;
}

export const APP_SUBSCRIPTION_CREATE_MUTATION = `mutation ArchwayAppSubscriptionCreate($name: String!, $returnUrl: URL!, $test: Boolean, $trialDays: Int, $lineItems: [AppSubscriptionLineItemInput!]!) {
  appSubscriptionCreate(name: $name, returnUrl: $returnUrl, test: $test, trialDays: $trialDays, lineItems: $lineItems) {
    userErrors { field message }
    confirmationUrl
    appSubscription { id status }
  }
}`;

interface AppSubscriptionCreatePayload {
  readonly appSubscriptionCreate?: {
    readonly userErrors?: readonly {
      readonly field?: readonly string[] | null;
      readonly message: string;
    }[];
    readonly confirmationUrl?: string | null;
    readonly appSubscription?: { readonly id?: string | null } | null;
  } | null;
}

/** Shopify Billing API (`appSubscriptionCreate`) with `test: true` support for dev stores. */
export function createShopifyBillingProvider(deps: {
  readonly resolveShopSession: ResolveShopSession;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
}): BillingProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  return {
    async createSubscription(request) {
      const session = await deps.resolveShopSession(request.tenantId);
      if (!session) throw new HostAdapterError("no_session", "No host session for tenant");
      const data = await postAdminGraphql<AppSubscriptionCreatePayload>(
        fetchImpl,
        session,
        apiVersion,
        APP_SUBSCRIPTION_CREATE_MUTATION,
        {
          name: request.name,
          returnUrl: request.returnUrl,
          test: request.test,
          trialDays: request.trialDays,
          lineItems: [
            {
              plan: {
                appRecurringPricingDetails: {
                  price: { amount: request.priceUsd.toFixed(2), currencyCode: "USD" },
                  interval: request.billingInterval === "annual" ? "ANNUAL" : "EVERY_30_DAYS",
                },
              },
            },
          ],
        },
      );
      const payload = data.appSubscriptionCreate;
      if (!payload) {
        throw new HostAdapterError("invalid_response", "appSubscriptionCreate returned no payload");
      }
      if (payload.userErrors && payload.userErrors.length > 0) {
        throw new HostAdapterError(
          "user_errors",
          "appSubscriptionCreate failed",
          payload.userErrors,
        );
      }
      if (!payload.confirmationUrl) {
        throw new HostAdapterError(
          "invalid_response",
          "appSubscriptionCreate has no confirmationUrl",
        );
      }
      return {
        confirmationUrl: payload.confirmationUrl,
        externalSubscriptionId: payload.appSubscription?.id ?? null,
      };
    },
  };
}

/** In-memory provider for tests, the Commerce host and local development. */
export function createMemoryBillingProvider(
  options: { readonly confirmationBaseUrl?: string } = {},
): BillingProvider & { readonly requests: CreateSubscriptionRequest[] } {
  const base = (options.confirmationBaseUrl ?? "https://billing.invalid/confirm").replace(
    /\/+$/,
    "",
  );
  const requests: CreateSubscriptionRequest[] = [];
  return {
    requests,
    async createSubscription(request) {
      requests.push(request);
      const id = `memory-subscription-${requests.length}`;
      return { confirmationUrl: `${base}/${id}`, externalSubscriptionId: id };
    },
  };
}

export interface SubscriptionView {
  readonly planTier: PlanTier;
  readonly billingInterval: BillingInterval;
  readonly status: SubscriptionStatus;
  readonly externalSubscriptionId: string | null;
  readonly monthlyOrderLimit: number | null;
  readonly currentPeriodEnd: Date | null;
  readonly updatedAt: Date | null;
}

function view(row: store.BillingSubscriptionRow | null): {
  subscription: SubscriptionView;
  entitlements: TenantEntitlements;
} {
  const subscription: SubscriptionView = row
    ? {
        planTier: row.planTier,
        billingInterval: row.billingInterval,
        status: row.status,
        externalSubscriptionId: row.externalSubscriptionId,
        monthlyOrderLimit: row.monthlyOrderLimit,
        currentPeriodEnd: row.currentPeriodEnd,
        updatedAt: row.updatedAt,
      }
    : {
        ...DEFAULT_SUBSCRIPTION,
        externalSubscriptionId: null,
        monthlyOrderLimit: PLAN_CATALOG[DEFAULT_SUBSCRIPTION.planTier].monthlyOrderLimit,
        currentPeriodEnd: null,
        updatedAt: null,
      };
  return { subscription, entitlements: resolveEntitlements(subscription) };
}

export const MAX_TRIAL_DAYS = 30;

export type BillingService = ReturnType<typeof createBillingService>;

export function createBillingService(deps: {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly provider?: BillingProvider;
  /** Trusted server-side toggle for Shopify test charges (never caller-supplied on HTTP). */
  readonly testMode?: boolean;
}) {
  const { pool, clock, provider, testMode = false } = deps;
  function run<T>(tenantId: string, fn: (db: Db) => Promise<T>) {
    return withTenantTransaction(pool, tenantId, fn);
  }
  return {
    async getSubscription(tenantId: string) {
      return view(await run(tenantId, (db) => store.getSubscription(db, tenantId)));
    },

    /**
     * Applies an authoritative status from the host (Shopify `app_subscriptions/update` webhook or
     * an admin sync). `status` accepts our values or Shopify's `AppSubscriptionStatus` enum.
     *
     * Guards against two billing hazards:
     * 1. Unapproved `pending` notifications never unlock the requested tier or overwrite current entitlements.
     * 2. Obsolete terminal notifications from a replaced `externalSubscriptionId` never downgrade an active replacement.
     */
    async recordSubscriptionUpdate(tenantId: string, input: unknown) {
      const parsed = parseSubscriptionUpdate(input);
      if (!parsed.ok) throw new ReviewError("invalid_content", { reason: parsed.error });
      const update = parsed.value;
      const row = await run(tenantId, async (db) => {
        const current = await store.lockSubscription(db, tenantId);
        // Never grant or overwrite effective entitlements on an unapproved PENDING subscription.
        if (update.status === "pending") {
          return current;
        }
        // Ignore stale terminal notifications belonging to an older/replaced subscription ID.
        const currentIsLive =
          current !== null &&
          (current.status === "active" ||
            current.status === "past_due" ||
            (current.status === "trial" && current.externalSubscriptionId !== null));
        const incomingIsNonActive = update.status === "cancelled" || update.status === "frozen";
        if (
          currentIsLive &&
          incomingIsNonActive &&
          current.externalSubscriptionId !== null &&
          update.externalSubscriptionId !== null &&
          current.externalSubscriptionId !== update.externalSubscriptionId
        ) {
          return current;
        }
        return store.upsertSubscription(
          db,
          tenantId,
          { ...update, monthlyOrderLimit: PLAN_CATALOG[update.planTier].monthlyOrderLimit },
          clock.now(),
        );
      });
      if (!row && update.status !== "pending") throw new ReviewError("not_found");
      return view(row);
    },

    /**
     * Starts a host checkout for a self-serve plan and returns the merchant confirmation URL.
     * The requested tier is NOT granted here: a pending charge leaves the current tier in place
     * (a merchant who never approves gets no upgrade). `test` is derived strictly from trusted
     * server configuration (`deps.testMode`), never from untrusted request input.
     */
    async createSubscriptionCheckout(
      tenantId: string,
      input: {
        readonly planTier: unknown;
        readonly billingInterval?: unknown;
        readonly returnUrl: unknown;
        readonly trialDays?: unknown;
      },
      actor: Actor,
    ) {
      person(actor);
      if (!provider) {
        throw new ReviewError("invalid_command", { reason: "billing_provider_unavailable" });
      }
      if (!isPlanTier(input.planTier)) {
        throw new ReviewError("invalid_content", { reason: "invalid_plan_tier" });
      }
      const planTier = input.planTier;
      const billingInterval = input.billingInterval ?? "monthly";
      if (!isBillingInterval(billingInterval)) {
        throw new ReviewError("invalid_content", { reason: "invalid_billing_interval" });
      }
      const priceUsd = planCyclePriceUsd(planTier, billingInterval);
      if (priceUsd === null) {
        throw new ReviewError("invalid_content", { reason: "plan_requires_sales_contact" });
      }
      const returnUrl =
        typeof input.returnUrl === "string" ? validateHttpsMediaUrl(input.returnUrl) : null;
      if (!returnUrl?.ok)
        throw new ReviewError("invalid_content", { reason: "invalid_return_url" });
      const trialDays = boundedInt(input.trialDays, 0, MAX_TRIAL_DAYS, 0);

      const result = await provider.createSubscription({
        tenantId,
        planTier,
        billingInterval,
        name: shopifySubscriptionName(planTier, billingInterval),
        priceUsd,
        returnUrl: returnUrl.url.href,
        test: testMode,
        trialDays,
      });

      const row = await run(tenantId, async (db) => {
        const current = await store.lockSubscription(db, tenantId);
        // Never overwrite an active, past-due, or already-identified trial subscription ID:
        // store the unapproved checkout ID in `pending_external_subscription_id` instead so an
        // authentic cancellation of the live subscription is never masked.
        if (
          current &&
          (current.status === "active" ||
            current.status === "past_due" ||
            (current.status === "trial" && current.externalSubscriptionId !== null))
        ) {
          return store.setPendingCheckoutSubscriptionId(
            db,
            tenantId,
            result.externalSubscriptionId,
            clock.now(),
          );
        }
        // A cancelled/frozen tenant stays locked until approval; a new tenant is the default trial.
        const keep = current ?? { ...DEFAULT_SUBSCRIPTION, currentPeriodEnd: null };
        return store.upsertSubscription(
          db,
          tenantId,
          {
            planTier: keep.planTier,
            billingInterval: keep.billingInterval,
            status: keep.status,
            externalSubscriptionId:
              current?.externalSubscriptionId ?? result.externalSubscriptionId,
            pendingExternalSubscriptionId: result.externalSubscriptionId,
            monthlyOrderLimit: PLAN_CATALOG[keep.planTier].monthlyOrderLimit,
            currentPeriodEnd: keep.currentPeriodEnd,
          },
          clock.now(),
        );
      });
      if (!row) throw new ReviewError("not_found");
      return {
        confirmationUrl: result.confirmationUrl,
        requested: { planTier, billingInterval, priceUsd, test: testMode, trialDays },
        ...view(row),
      };
    },
  };
}
