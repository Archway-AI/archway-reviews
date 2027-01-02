// The ecosystem integration delivery engine: connector admin, post-commit enqueue, and the
// durable dispatcher that sends each queued delivery once through the SSRF guard, DNS pinning
// and the shadow fence, with lease-fenced retries to dead_letter.
//
// FTC 16 CFR 465: nothing here can hold, delay or gate publication. `enqueueForEvent` runs only
// after the review event committed, in its own transaction, and every send happens later on
// the worker. A failing or hanging integration never reaches the review's own write.
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import type { request as nodeHttpsRequest } from "node:https";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import {
  INTEGRATION_CREDENTIAL_PURPOSE,
  isAcceptableIntegrationCredential,
  isIntegrationKind,
  parseIntegrationSettings,
  planIntegrationDeliveries,
  SUBJECT_EMAIL_KINDS,
  type IntegrationAction,
  type IntegrationEvent,
  type IntegrationKind,
  type IntegrationSettings,
  type IntegrationSettingsByKind,
  type LoyaltySettings,
  type PlannableConnector,
} from "../domain/ecosystem-integrations.ts";
import { emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  decryptTenantText,
  encryptTenantText,
  type KeyPurpose,
  type Keyring,
} from "../domain/keyring.ts";
import { nextWebhookRetryAt, type RetryAfter } from "../domain/outbound-webhooks.ts";
import { isRecord } from "../domain/policy.ts";
import { validateHttpsMediaUrl } from "../domain/ssrf.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import * as store from "../store/ecosystem-integrations.ts";
import { isSuppressedInDb, readRequestOrder } from "../store/requests.ts";
import {
  assertTenantActive,
  lockTenantState,
  lockTenantStateWithGeneration,
  readTenantStateWithGeneration,
} from "../store/tenants.ts";
import { lockReviewForEvent } from "../store/webhooks-and-billing.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import { helpdeskTestCall, helpdeskTicketHandler, signedArchwayCall } from "./helpdesk-routing.ts";
import type {
  DeliveryHandler,
  DeliveryHttpCall,
  DeliveryPreparation,
  ReviewSubject,
} from "./integration-handlers.ts";
import { isNativeLoyaltyAwardUrl, loyaltyConnectorReadiness } from "./loyalty-incentives.ts";
import { klaviyoEventHandler, klaviyoProfileHandler, klaviyoTestCall } from "./klaviyo-sync.ts";
import {
  createDispatchLookup,
  createPinnedHttpsTransport,
  defaultResolveHostIps,
  selectPinnedIps,
  type PinnedHttpsTransport,
} from "./pinned-https.ts";
import { SHADOW_RESOLVE_HOST_IPS, createShadowIntegrationTransport } from "./shadow-fence.ts";

export const DEFAULT_INTEGRATION_TIMEOUT_MS = 10_000;
export const DEFAULT_INTEGRATION_DISPATCH_LIMIT = 20;
export const MAX_INTEGRATION_DISPATCH_LIMIT = 500;
/** A claimed row is hidden from other dispatchers this long; it must exceed the HTTP timeout. */
export const INTEGRATION_LEASE_MS = 60_000;
/** A confirmed send holds its row for the HTTP timeout plus this margin. */
const SEND_LEASE_MARGIN_MS = 30_000;
const DISPATCH_CONCURRENCY = 8;
const MAX_CLAIM_BATCH = 24;
const LOYALTY_USER_AGENT = "ArchwayReviews-Loyalty/1";

export interface IntegrationDeliveryServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  /** Workspace HMAC secret of the sender, to match suppressed addresses. */
  readonly senderHmacSecret: string;
  /** Studio origin for ticket links. Null leaves the link out. */
  readonly studioBaseUrl?: string | null;
  /** Test seam for the HTTP leg; SSRF and DNS checks still run before it is called. */
  readonly transportImpl?: PinnedHttpsTransport;
  readonly httpsRequestImpl?: typeof nodeHttpsRequest;
  readonly resolveHostIps?: (hostname: string) => Promise<readonly string[]>;
  readonly timeoutMs?: number;
  /** REVIEWS_SHADOW_MODE: record every call instead of sending it. */
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
  /** Extra or replacement handlers, such as `loyalty.award`. */
  readonly handlers?: Partial<Record<IntegrationAction, DeliveryHandler>>;
}

/** The Studio projection of a connector. Never carries the credential. */
export interface AdminIntegrationConnector {
  readonly id: string;
  readonly kind: IntegrationKind;
  readonly enabled: boolean;
  readonly settings: IntegrationSettings;
  readonly credentialSet: boolean;
  readonly credentialSecretRef: string | null;
  readonly updatedAt: string;
}

export interface ConnectionTestResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly shadow: boolean;
}

export interface IntegrationDispatchReport {
  readonly claimed: number;
  readonly delivered: number;
  readonly retried: number;
  readonly skipped: number;
  readonly deadLettered: number;
}

type ReviewPublished = Extract<IntegrationEvent, { kind: "review.published" }>;
type QuestionSubmitted = Extract<IntegrationEvent, { kind: "question.submitted" }>;

/** A committed event as the caller knows it. The published rating is read here, after commit. */
export type IntegrationEventInput =
  | Extract<IntegrationEvent, { kind: "review.submitted" }>
  | Omit<ReviewPublished, "publishedRating">
  | (QuestionSubmitted & { readonly email?: string | null });

/** What one send attempt came to, before it is turned into a stored outcome. */
type SendResult =
  | {
      readonly kind: "status";
      readonly status: number;
      readonly retryAfter: RetryAfter | undefined;
    }
  | { readonly kind: "refused"; readonly error: string }
  | { readonly kind: "failed"; readonly error: "timeout" | "network_error" };

/** The keyring purposes a buyer or asker address is sealed under. */
type SealedAddressPurpose = Extract<KeyPurpose, "order_pii" | "sampling_pii">;

type Destination =
  | {
      readonly kind: "pinned";
      readonly url: URL;
      readonly pinnedIp: string;
      readonly pinnedIps: readonly string[];
    }
  | Exclude<SendResult, { kind: "status" }>;

const DEFAULT_HANDLERS: Partial<Record<IntegrationAction, DeliveryHandler>> = {
  "klaviyo.event": klaviyoEventHandler,
  "klaviyo.profile": klaviyoProfileHandler,
  "helpdesk.ticket": helpdeskTicketHandler,
};

/**
 * The one request that proves each kind's settings and credential work. Null when the settings
 * name nowhere to send it: a native-only loyalty connector has no webhook endpoint.
 */
const TEST_CALLS: {
  readonly [K in IntegrationKind]: (
    settings: IntegrationSettingsByKind[K],
    credential: string,
    now: Date,
  ) => DeliveryHttpCall | null;
} = {
  klaviyo: (_settings, credential) => klaviyoTestCall(credential),
  zendesk: (settings, credential, now) => helpdeskTestCall("zendesk", settings, credential, now),
  gorgias: (settings, credential, now) => helpdeskTestCall("gorgias", settings, credential, now),
  archway_helpdesk: (settings, credential, now) =>
    helpdeskTestCall("archway_helpdesk", settings, credential, now),
  loyalty: (settings: LoyaltySettings, credential, now) =>
    settings.endpointUrl === null
      ? null
      : signedArchwayCall({
          url: settings.endpointUrl,
          secret: credential,
          eventId: `connection-test:${now.getTime()}`,
          topic: "connection.test",
          userAgent: LOYALTY_USER_AGENT,
          now,
          payload: { type: "connection.test" },
        }),
};

const BODY_KEYS = new Set(["enabled", "settings", "credential"]);

function person(actor: Actor): asserts actor is Extract<Actor, { kind: "person" }> {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ReviewError("invalid_command", { field: "limit" });
  }
  return value;
}

function kindOrNotFound(kind: string): IntegrationKind {
  if (!isIntegrationKind(kind)) throw new ReviewError("not_found");
  return kind;
}

function project(row: store.StoredIntegrationConnector): AdminIntegrationConnector {
  return {
    id: row.id,
    kind: row.kind,
    enabled: row.enabled,
    settings: row.settings,
    credentialSet: row.hasCredential,
    credentialSecretRef: row.credentialSecretRef,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const skipped = (reason: string) => ({ status: "skipped", reason }) as const;

function retryOrDeadLetter(
  row: store.ClaimedIntegrationDelivery,
  statusCode: number | null,
  error: string,
  now: Date,
  retryAfter?: RetryAfter,
): store.DeliveryOutcome {
  const nextAttemptAt = nextWebhookRetryAt(row.attempts + 1, now, statusCode, retryAfter);
  return nextAttemptAt
    ? { status: "pending", nextAttemptAt, statusCode, error }
    : { status: "dead_letter", statusCode, error };
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** The fixed error code of a non-2xx answer. Never a response body. */
function statusError(status: number): string {
  return status >= 300 && status < 400 ? "redirect_refused" : `http_${status}`;
}

async function resolveDestination(
  call: DeliveryHttpCall,
  lookup: typeof defaultResolveHostIps,
): Promise<Destination> {
  const checked = validateHttpsMediaUrl(call.url);
  if (!checked.ok) return { kind: "refused", error: `ssrf_rejected:${checked.reason}` };
  const hostname = checked.url.hostname.replace(/^\[|\]$/g, "");
  let ips: readonly string[];
  try {
    ips = await lookup(hostname);
  } catch (error) {
    if (error instanceof Error && error.message === "timeout")
      return { kind: "failed", error: "timeout" };
    // A DNS failure is usually transient, so it is retried with backoff, not dead-lettered.
    return { kind: "failed", error: "network_error" };
  }
  const pinnedIps = selectPinnedIps(ips);
  const pinnedIp = pinnedIps?.[0];
  if (!pinnedIps || !pinnedIp) return { kind: "refused", error: "ssrf_rejected:private_ip" };
  return { kind: "pinned", url: checked.url, pinnedIp, pinnedIps };
}

/**
 * The review's sealed buyer address: its order's, or, when no order row exists, the sampling
 * recipient's that wrote it. An onsite review stores only an email HMAC, so it has none.
 */
async function sealedBuyerAddress(
  db: Db,
  tenantId: string,
  reviewId: string,
  orderId: string | null,
): Promise<{
  readonly purpose: SealedAddressPurpose;
  readonly sealed: store.SealedCredential;
  readonly emailHmac: string | null;
  readonly customerId: string | null;
} | null> {
  const order = orderId ? await readRequestOrder(db, tenantId, orderId) : undefined;
  if (order) {
    if (order.revokedAt || !order.recipientEmailEnc || !order.recipientEmailEncKeyId) {
      return null;
    }
    return {
      purpose: "order_pii",
      sealed: { ciphertext: order.recipientEmailEnc, keyId: order.recipientEmailEncKeyId },
      emailHmac: order.emailHmac,
      customerId: order.customerId,
    };
  }
  const { rows } = await db.query<{ ciphertext: string; keyId: string; emailHmac: string }>(
    `select email_enc as ciphertext, email_enc_key_id as "keyId", email_hmac as "emailHmac"
     from sampling_recipient
     where tenant_id = $1 and review_id = $2 and email_enc is not null
       and opted_out_at is null
     order by submitted_at desc nulls last, id
     limit 1`,
    [tenantId, reviewId],
  );
  const recipient = rows[0];
  if (!recipient) return null;
  const { ciphertext, keyId, emailHmac } = recipient;
  return { purpose: "sampling_pii", sealed: { ciphertext, keyId }, emailHmac, customerId: null };
}
export type IntegrationDeliveryService = ReturnType<typeof createIntegrationDeliveryService>;

export function createIntegrationDeliveryService(deps: IntegrationDeliveryServiceDeps) {
  const { pool, clock, keyring, senderHmacSecret } = deps;
  const shadow = deps.shadowMode === true;
  const transport: PinnedHttpsTransport = shadow
    ? createShadowIntegrationTransport({
        ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
        ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
        ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
      })
    : (deps.transportImpl ?? createPinnedHttpsTransport(deps.httpsRequestImpl));
  const resolveHostIps = shadow
    ? SHADOW_RESOLVE_HOST_IPS
    : (deps.resolveHostIps ?? defaultResolveHostIps);
  const timeoutMs = Math.min(
    deps.timeoutMs ?? DEFAULT_INTEGRATION_TIMEOUT_MS,
    INTEGRATION_LEASE_MS / 2,
  );
  const studioBaseUrl = deps.studioBaseUrl ?? null;
  const handlers = { ...DEFAULT_HANDLERS, ...deps.handlers };

  function run<T>(tenantId: string, fn: (db: Db) => Promise<T>) {
    return withTenantTransaction(pool, tenantId, fn);
  }

  function connectionResult(statusCode: number | null, error: string | null): ConnectionTestResult {
    return { ok: error === null, statusCode, error, shadow };
  }

  async function send(call: DeliveryHttpCall, target: Destination): Promise<SendResult> {
    if (target.kind !== "pinned") return target;
    try {
      const { status, retryAfter } = await transport({
        url: target.url,
        pinnedIp: target.pinnedIp,
        pinnedIps: target.pinnedIps,
        method: call.method,
        headers: call.headers,
        body: call.body,
        timeoutMs,
      });
      return { kind: "status", status, retryAfter };
    } catch (error) {
      const name = error instanceof Error ? error.name : "";
      const timedOut =
        name === "TimeoutError" ||
        name === "AbortError" ||
        (error instanceof Error && error.message === "timeout");
      return { kind: "failed", error: timedOut ? "timeout" : "network_error" };
    }
  }

  function decryptOrNull(
    tenantId: string,
    purpose: SealedAddressPurpose,
    sealed: store.SealedCredential,
  ) {
    try {
      return decryptTenantText(keyring, tenantId, purpose, sealed.keyId, sealed.ciphertext);
    } catch {
      return null;
    }
  }

  async function isAddressSuppressed(
    db: Db,
    tenantId: string,
    email: string,
    hmac: {
      readonly emailHmac: string | null;
      readonly customerId: string | null;
    },
  ) {
    const senderHash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, email);
    const allKeyHmacs = [
      ...new Set([
        ...(hmac.emailHmac ? [hmac.emailHmac] : []),
        ...emailHmacsForAllKeys(keyring, tenantId, email).map((entry) => entry.hmac),
      ]),
    ];
    return isSuppressedInDb(db, tenantId, allKeyHmacs, hmac.customerId, senderHash);
  }

  /** The reviewer as a delivery may know them now, resolved like the coupon email. */
  async function loadReviewSubject(
    db: Db,
    tenantId: string,
    reviewId: string,
  ): Promise<ReviewSubject | null> {
    const { rows } = await db.query<{
      host: ReviewSubject["host"];
      state: string;
      productId: string | null;
      orderId: string | null;
      customerId: string | null;
      verifiedBuyer: boolean;
    }>(
      `select t.host, r.state, r.product_id as "productId", r.order_id as "orderId",
         r.author_customer_id as "customerId",
         r.app_verification_status = 'verified_buyer' as "verifiedBuyer"
       from review r join tenant t on t.id = r.tenant_id
       where r.tenant_id = $1 and r.id = $2`,
      [tenantId, reviewId],
    );
    const review = rows[0];
    if (!review) return null;
    const subject = { reviewId, ...review, erased: review.state === "erased" };
    const none = { ...subject, email: null, suppressed: false };
    if (subject.erased) return none;
    const buyer = await sealedBuyerAddress(db, tenantId, reviewId, review.orderId);
    if (!buyer) return none;
    const email = decryptOrNull(tenantId, buyer.purpose, buyer.sealed);
    if (!email || !isSingleEmailAddress(email)) return none;
    if (await isAddressSuppressed(db, tenantId, email, buyer)) {
      return { ...subject, email: null, suppressed: true };
    }
    return { ...subject, email, suppressed: false };
  }

  /** Reads live state and asks the action's handler for its call. Reads only. */
  async function prepare(
    tenantId: string,
    row: store.ClaimedIntegrationDelivery,
    handler: DeliveryHandler,
    credential: string,
    now: Date,
  ): Promise<DeliveryPreparation> {
    return run(tenantId, async (db) => {
      // The shop may have ended since the claim. Check before any address is decrypted. This read
      // takes no lock, so an uninstall that a handler starts is not stuck behind this transaction;
      // `confirmDeliverySend` re-checks under the lock, and a redaction waits for the claim lease.
      if ((await readTenantStateWithGeneration(db, tenantId))?.state !== "active") {
        return { kind: "skip", reason: "tenant_lifecycle_changed" };
      }
      let subjectEmail = row.subjectEmail
        ? decryptOrNull(tenantId, "order_pii", row.subjectEmail)
        : null;
      if (
        subjectEmail !== null &&
        (!isSingleEmailAddress(subjectEmail) ||
          (await isAddressSuppressed(db, tenantId, subjectEmail, {
            emailHmac: null,
            customerId: null,
          })))
      ) {
        subjectEmail = null;
      }
      return handler({
        db,
        tenantId,
        delivery: row,
        credential,
        subjectEmail,
        now,
        studioBaseUrl,
        loadReviewSubject: (reviewId) => loadReviewSubject(db, tenantId, reviewId),
      });
    });
  }

  /**
   * Gives back the claim of a row whose attempt died on an unexpected error, so it is due again
   * at once and not when the lease runs out. A claim that `confirmDeliverySend` already moved to a
   * send window is left alone: that send may have gone out, so the row stays hidden until it ends.
   */
  function releaseClaim(tenantId: string, row: store.ClaimedIntegrationDelivery): Promise<void> {
    return run(tenantId, async (db) => {
      await lockTenantState(db, tenantId);
      await db.query(
        `update integration_delivery set next_attempt_at = $4
         where tenant_id = $1 and id = $2 and lease_until = $3 and status = 'pending'`,
        [tenantId, row.id, row.leaseUntil, clock.now()],
      );
      await store.clearDeliveryLease(db, tenantId, row.id, row.leaseUntil);
    });
  }

  /**
   * One claimed row to its outcome and the lease to record it under, or null when the row was
   * withdrawn: the last check before the send refused it, or the lease cannot cover the send.
   * A withdrawn row was not sent and its lease is already given up.
   */
  async function attempt(
    tenantId: string,
    row: store.ClaimedIntegrationDelivery,
    lookup: typeof defaultResolveHostIps,
  ): Promise<{ readonly outcome: store.DeliveryOutcome; readonly leaseUntil: Date } | null> {
    const unsent = (outcome: store.DeliveryOutcome) => ({ outcome, leaseUntil: row.leaseUntil });
    if (!row.connectorEnabled) return unsent(skipped("connector_disabled"));
    const handler = handlers[row.action];
    if (!handler) return unsent(skipped("no_handler"));
    if (!row.credential) return unsent(skipped("credential_missing"));
    let credential: string;
    try {
      credential = decryptTenantText(
        keyring,
        tenantId,
        INTEGRATION_CREDENTIAL_PURPOSE,
        row.credential.keyId,
        row.credential.ciphertext,
      );
    } catch {
      return unsent(retryOrDeadLetter(row, null, "credential_unavailable", clock.now()));
    }

    let prepared: DeliveryPreparation;
    try {
      prepared = await prepare(tenantId, row, handler, credential, clock.now());
    } catch {
      return unsent(retryOrDeadLetter(row, null, "handler_error", clock.now()));
    }
    if (prepared.kind === "skip") return unsent(skipped(prepared.reason));

    // Waiting for DNS can outlast a claim or a connector edit. Confirm only after it settles.
    const target = await resolveDestination(prepared.call, lookup);
    // The last check: the tenant is active at the row's generation, the review or question is
    // not erased, and the connector is unchanged. The lease then covers the send, so a
    // redaction or an erasure waits for it.
    const leaseUntil = await run(tenantId, (db) =>
      store.confirmDeliverySend(
        db,
        tenantId,
        row,
        () => clock.now(),
        timeoutMs + SEND_LEASE_MARGIN_MS,
      ),
    );
    if (!leaseUntil) return null;
    if (clock.now().getTime() + timeoutMs >= leaseUntil.getTime()) {
      await run(tenantId, (db) => store.clearDeliveryLease(db, tenantId, row.id, leaseUntil));
      return null;
    }

    const sent = await send(prepared.call, target);
    const now = clock.now();
    const outcome = (result: store.DeliveryOutcome) => ({ outcome: result, leaseUntil });
    switch (sent.kind) {
      case "refused":
        return outcome({ status: "dead_letter", statusCode: null, error: sent.error });
      case "failed":
        return outcome(retryOrDeadLetter(row, null, sent.error, now));
      case "status": {
        const { status } = sent;
        if (
          (status >= 200 && status < 300) ||
          (status === 409 && isNativeLoyaltyAwardUrl(prepared.call.url))
        ) {
          return outcome({ status: "delivered", statusCode: status });
        }
        if (status >= 400 && status < 500 && !isRetryableStatus(status)) {
          const error = statusError(status);
          return outcome({ status: "dead_letter", statusCode: status, error });
        }
        return outcome(retryOrDeadLetter(row, status, statusError(status), now, sent.retryAfter));
      }
    }
  }

  /**
   * The planned rows for one committed event, read in its own tenant transaction. The tenant is
   * locked `for share` first and then the review or question, so an uninstall, a redaction or an
   * erasure either commits before this and is seen, or waits until the rows are queued and then
   * stops them. No address is sealed for a subject that is already erased.
   */
  async function planForEvent(
    db: Db,
    tenantId: string,
    input: IntegrationEventInput,
  ): Promise<number> {
    // Most shops have no connector. They write nothing, so they take no tenant lock either: this
    // runs after every review and question. The locked read below decides for the others.
    if (!(await store.listConnectors(db, tenantId)).some((connector) => connector.enabled)) {
      return 0;
    }
    const tenant = await lockTenantStateWithGeneration(db, tenantId);
    if (tenant?.state !== "active") return 0;
    const live =
      input.kind === "question.submitted"
        ? await store.lockQuestionForEvent(db, tenantId, input.questionId)
        : await lockReviewForEvent(db, tenantId, input.reviewId);
    if (!live) return 0;
    // Settings were parsed for their kind when saved, so the stored pair is correlated.
    const connectors = (await store.listConnectors(db, tenantId))
      .filter((connector) => connector.enabled)
      .map(
        ({ id, kind, enabled, settings }) =>
          ({ id, kind, enabled, settings }) as PlannableConnector,
      );
    if (connectors.length === 0) return 0;

    let event: IntegrationEvent;
    if (input.kind === "review.published") {
      const { rows } = await db.query<{ state: string; rating: number | null }>(
        `select r.state, v.rating from review r
         left join review_revision v on v.review_id = r.id and v.n = r.published_revision
         where r.tenant_id = $1 and r.id = $2`,
        [tenantId, input.reviewId],
      );
      const review = rows[0];
      if (!review || review.state === "erased") return 0;
      event = { ...input, publishedRating: review.state === "published" ? review.rating : null };
    } else if (input.kind === "question.submitted") {
      const { email: _email, ...question } = input;
      event = question;
    } else {
      event = input;
    }

    const planned = planIntegrationDeliveries(event, connectors);
    if (planned.length === 0) return 0;
    const now = clock.now();
    const email = input.kind === "question.submitted" ? (input.email ?? null) : null;
    if (email === null || !isSingleEmailAddress(email)) {
      return store.enqueueDeliveries(db, tenantId, planned, now);
    }
    const needEmail = planned.filter((row) => SUBJECT_EMAIL_KINDS.has(row.connectorKind));
    const others = planned.filter((row) => !SUBJECT_EMAIL_KINDS.has(row.connectorKind));
    const sealed =
      needEmail.length > 0 ? encryptTenantText(keyring, tenantId, "order_pii", email) : null;
    return (
      (await store.enqueueDeliveries(db, tenantId, needEmail, now, sealed)) +
      (await store.enqueueDeliveries(db, tenantId, others, now))
    );
  }

  return {
    async listConnectors(tenantId: string, actor: Actor): Promise<AdminIntegrationConnector[]> {
      person(actor);
      return (await run(tenantId, (db) => store.listConnectors(db, tenantId))).map(project);
    },

    /**
     * Creates or replaces one connector. `credential`: absent keeps the stored one, null clears
     * it, a string replaces it. The credential is sealed before the transaction and never
     * returned.
     */
    async saveConnector(
      tenantId: string,
      rawKind: string,
      rawBody: unknown,
      actor: Actor,
    ): Promise<AdminIntegrationConnector> {
      requireLead(actor);
      const kind = kindOrNotFound(rawKind);
      if (!isRecord(rawBody)) throw new ReviewError("invalid_command", { field: "body" });
      for (const key of Object.keys(rawBody)) {
        if (!BODY_KEYS.has(key)) throw new ReviewError("invalid_command", { field: key });
      }
      if (typeof rawBody.enabled !== "boolean") {
        throw new ReviewError("invalid_command", { field: "enabled" });
      }
      const enabled = rawBody.enabled;
      const settings = parseIntegrationSettings(kind, rawBody.settings);
      const raw = rawBody.credential;
      let credential: store.CredentialChange;
      if (raw === undefined) credential = { action: "keep" };
      else if (raw === null) credential = { action: "clear" };
      else if (isAcceptableIntegrationCredential(raw)) {
        credential = {
          action: "replace",
          sealed: encryptTenantText(keyring, tenantId, INTEGRATION_CREDENTIAL_PURPOSE, raw),
          secretRef: null,
        };
      } else throw new ReviewError("invalid_command", { field: "credential" });

      const saved = await run(tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await store.lockTenantConnectors(db, tenantId);
        await assertTenantActive(db, tenantId);
        // An enabled loyalty connector is what lets every surface promise points.
        if (kind === "loyalty" && enabled) {
          const readiness = await loyaltyConnectorReadiness(
            db,
            keyring,
            tenantId,
            settings as LoyaltySettings,
            credential,
          );
          if (!readiness.ready) {
            throw new ReviewError("invalid_command", {
              field:
                readiness.reason === "endpoint_missing" ? "settings.endpointUrl" : "credential",
              reason: readiness.reason,
            });
          }
        }
        const upserted = await store.upsertConnector(
          db,
          tenantId,
          { kind, enabled, settings, credential },
          clock.now(),
        );
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return upserted;
      });
      return project(saved);
    },

    async deleteConnector(tenantId: string, rawKind: string, actor: Actor) {
      requireLead(actor);
      const kind = kindOrNotFound(rawKind);
      const deleted = await run(tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await store.lockTenantConnectors(db, tenantId);
        await assertTenantActive(db, tenantId);
        return store.deleteConnector(db, tenantId, kind);
      });
      if (!deleted) throw new ReviewError("not_found");
      return { deleted: true as const, kind };
    },

    /** One live request with the stored settings and credential. Never returns a body. */
    async testConnection(
      tenantId: string,
      rawKind: string,
      actor: Actor,
    ): Promise<ConnectionTestResult> {
      requireLead(actor);
      const kind = kindOrNotFound(rawKind);
      // Check the same shop generation and connector again after the lookup.
      const loaded = await run(tenantId, async (db) => {
        const tenant = await lockTenantStateWithGeneration(db, tenantId);
        if (!tenant) throw new ReviewError("not_found");
        if (tenant.state !== "active") {
          throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
        }
        return {
          generation: tenant.lifecycleGeneration,
          connector: await store.getConnector(db, tenantId, kind),
          sealed: await store.getConnectorCredential(db, tenantId, kind),
        };
      });
      if (!loaded.connector) return connectionResult(null, "not_configured");
      if (!loaded.sealed) return connectionResult(null, "credential_missing");
      let credential: string;
      try {
        credential = decryptTenantText(
          keyring,
          tenantId,
          INTEGRATION_CREDENTIAL_PURPOSE,
          loaded.sealed.keyId,
          loaded.sealed.ciphertext,
        );
      } catch {
        return connectionResult(null, "credential_unavailable");
      }
      const build = TEST_CALLS[kind] as (
        settings: IntegrationSettings,
        credential: string,
        now: Date,
      ) => DeliveryHttpCall | null;
      const call = build(loaded.connector.settings, credential, clock.now());
      if (call === null) return connectionResult(null, "endpoint_missing");
      const target = await resolveDestination(
        call,
        createDispatchLookup(resolveHostIps, timeoutMs),
      );
      if (target.kind !== "pinned") return connectionResult(null, target.error);
      const { connector, sealed, generation } = loaded;
      const current = await run(tenantId, (db) =>
        store.canTestConnector(db, tenantId, generation, connector, sealed),
      );
      if (!current) return connectionResult(null, "connector_changed");
      const sent = await send(call, target);
      if (sent.kind !== "status") return connectionResult(null, sent.error);
      const ok = sent.status >= 200 && sent.status < 300;
      return connectionResult(sent.status, ok ? null : statusError(sent.status));
    },

    async listDeliveries(
      tenantId: string,
      options: { readonly kind?: string; readonly limit?: number },
      actor: Actor,
    ) {
      person(actor);
      const limit = boundedInt(options.limit, 1, 200, 50);
      const kind = options.kind ?? null;
      if (kind !== null && !isIntegrationKind(kind)) {
        throw new ReviewError("invalid_command", { field: "kind" });
      }
      return run(tenantId, (db) => store.listDeliveries(db, tenantId, { kind, limit }));
    },

    async listFlowActionRuns(tenantId: string, options: { readonly limit?: number }, actor: Actor) {
      person(actor);
      const limit = boundedInt(options.limit, 1, 200, 25);
      return run(tenantId, (db) => store.listFlowActionRuns(db, tenantId, limit));
    },

    /**
     * Post-commit: queues what the event's enabled connectors should hear. Resolves to zero for
     * an inactive tenant, a vanished review or no connectors. Call it after the commit and do
     * not await it on the request path; it rejects only on an infrastructure failure.
     */
    async enqueueForEvent(
      tenantId: string,
      event: IntegrationEventInput,
    ): Promise<{ enqueued: number }> {
      return { enqueued: await run(tenantId, (db) => planForEvent(db, tenantId, event)) };
    },

    async dispatchDue(
      tenantId: string,
      options: { readonly limit?: number } = {},
    ): Promise<IntegrationDispatchReport> {
      const totalLimit = boundedInt(
        options.limit,
        1,
        MAX_INTEGRATION_DISPATCH_LIMIT,
        DEFAULT_INTEGRATION_DISPATCH_LIMIT,
      );
      const report = { claimed: 0, delivered: 0, retried: 0, skipped: 0, deadLettered: 0 };
      const counter = {
        delivered: "delivered",
        pending: "retried",
        skipped: "skipped",
        dead_letter: "deadLettered",
      } as const;

      while (report.claimed < totalLimit) {
        const batchSize = Math.min(totalLimit - report.claimed, MAX_CLAIM_BATCH);
        const claimedAt = clock.now();
        const leaseUntil = new Date(claimedAt.getTime() + INTEGRATION_LEASE_MS);
        const rows = await run(tenantId, (db) =>
          store.claimDueDeliveries(db, tenantId, claimedAt, batchSize, leaseUntil),
        );
        if (rows.length === 0) break;
        report.claimed += rows.length;

        const lookup = createDispatchLookup(resolveHostIps, timeoutMs);
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(DISPATCH_CONCURRENCY, rows.length) },
          async () => {
            while (true) {
              const row = rows[cursor++];
              if (!row) break;
              let settled = false;
              try {
                const attempted = await attempt(tenantId, row, lookup);
                if (attempted !== null) {
                  const { outcome, leaseUntil: attemptLease } = attempted;
                  const recorded = await run(tenantId, (db) =>
                    store.recordOutcome(db, tenantId, row.id, attemptLease, outcome, clock.now()),
                  );
                  if (recorded) report[counter[outcome.status]] += 1;
                }
                settled = true;
              } finally {
                if (!settled) await releaseClaim(tenantId, row).catch(() => {});
              }
            }
          },
        );
        const settled = await Promise.allSettled(workers);
        const failure = settled.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        if (rows.length < batchSize) break;
      }
      return report;
    },
  };
}
