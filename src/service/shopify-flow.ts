// Authenticated Shopify Flow trigger dispatcher (`flowTriggerReceive` Admin GraphQL mutation).
// Strictly rating-blind per FTC 16 CFR 465.7: payloads never carry star ratings, scores, or sentiment.
import type pg from "pg";
import { currencyMinorUnits } from "../domain/attribution.ts";
import type { Clock } from "../domain/deadline.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import {
  claimDueFlowDeliveries,
  enqueueFlowDelivery,
  isFlowDeliverySubjectErased,
  listFlowDeliveries,
  listPublishDecisionsMissingFlowDelivery,
  lockFlowDelivery,
  lockLeasedFlowDelivery,
  markFlowDeliveryDelivered,
  markFlowDeliveryFailed,
  replayFlowDelivery,
  shopifyLegacyId,
  type FlowDelivery,
  type FlowDeliveryReplay,
  type FlowDeliveryStatus,
  type FlowDeliverySubject,
  type LeasedFlowDelivery,
} from "../store/shopify-flow-deliveries.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  postAdminGraphql,
  type HostShopSession,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import { recordShadowAction } from "./shadow-fence.ts";

export const FLOW_TRIGGER_RECEIVE_MUTATION = `mutation ArchwayFlowTriggerReceive($handle: String!, $payload: JSON!) {
  flowTriggerReceive(handle: $handle, payload: $payload) {
    userErrors { field message }
  }
}`;

export type ShopifyFlowTrigger =
  | {
      readonly handle: "review-published";
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly reviewId: string;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
      readonly hasMedia: boolean;
    }
  | {
      readonly handle: "review-submitted";
      readonly productId: string | null;
      readonly customerId: string | null;
      readonly reviewId: string;
      readonly verifiedBuyer: boolean;
      readonly incentiveDisclosed: boolean;
    }
  | {
      readonly handle: "question-submitted";
      readonly productId: string;
      readonly questionId: string;
    }
  | {
      readonly handle: "checkout-experiment-converted";
      readonly orderId: string;
      readonly experimentKey: string;
      readonly variantKey: string;
      /** Before shipping, duties and taxes, in minor units of `currencyCode`: 1500 JPY is 1500. */
      readonly orderSubtotalMinor: number | null;
      readonly currencyCode: string;
    };

interface FlowTriggerReceiveData {
  readonly flowTriggerReceive?: {
    readonly userErrors?: readonly {
      readonly field?: readonly string[] | null;
      readonly message: string;
    }[];
  } | null;
}

/** The numeric legacy id Flow reference fields take, from `123` or `gid://shopify/<Type>/123`. */
function legacyId(resource: "Product" | "Customer" | "Order", raw: string | null): number | null {
  const id = shopifyLegacyId(resource, raw);
  return id === null ? null : Number(id);
}

/** A Shopify id as a delivery keeps it: legacy numeric when it parses, else as given. */
function subjectId(resource: "Customer" | "Order", raw: string | null): string | null {
  const trimmed = raw?.trim() ?? "";
  return trimmed === "" ? null : (shopifyLegacyId(resource, trimmed) ?? trimmed);
}

/** The review, customer and order a trigger names, whether or not its payload can be built. */
export function flowDeliverySubject(trigger: ShopifyFlowTrigger): FlowDeliverySubject {
  switch (trigger.handle) {
    case "review-published":
    case "review-submitted":
      return {
        reviewId: isUuid(trigger.reviewId) ? trigger.reviewId : null,
        shopifyCustomerId: subjectId("Customer", trigger.customerId),
        shopifyOrderId: null,
      };
    case "question-submitted":
      return { reviewId: null, shopifyCustomerId: null, shopifyOrderId: null };
    case "checkout-experiment-converted":
      return {
        reviewId: null,
        shopifyCustomerId: null,
        shopifyOrderId: subjectId("Order", trigger.orderId),
      };
  }
}

/**
 * The `flowTriggerReceive` payload, or null when a field the trigger declares has no value, such
 * as the customer of a guest's review: Flow requires every declared field, so it would refuse it.
 */
export function buildFlowTriggerPayload(
  trigger: ShopifyFlowTrigger,
): Record<string, unknown> | null {
  switch (trigger.handle) {
    case "review-published":
    case "review-submitted": {
      const productId = legacyId("Product", trigger.productId);
      const customerId = legacyId("Customer", trigger.customerId);
      if (productId === null || customerId === null) return null;
      return {
        product_id: productId,
        customer_id: customerId,
        "Review ID": trigger.reviewId,
        "Verified buyer": trigger.verifiedBuyer,
        "Incentive disclosed": trigger.incentiveDisclosed,
        ...(trigger.handle === "review-published" ? { "Has media": trigger.hasMedia } : {}),
      };
    }
    case "question-submitted": {
      const productId = legacyId("Product", trigger.productId);
      if (productId === null) return null;
      return { product_id: productId, "Question ID": trigger.questionId };
    }
    case "checkout-experiment-converted": {
      const orderId = legacyId("Order", trigger.orderId);
      const subtotal = trigger.orderSubtotalMinor;
      if (orderId === null || subtotal === null) return null;
      return {
        order_id: orderId,
        "Experiment key": trigger.experimentKey,
        "Variant key": trigger.variantKey,
        "Order subtotal": subtotal / 10 ** currencyMinorUnits(trigger.currencyCode),
      };
    }
  }
}

/**
 * One send. A retryable failure (HTTP 5xx, throttling, a network error, a timeout, an unreadable
 * answer) is tried again after a backoff. The rest are permanent and go straight to dead letter,
 * where a lead can replay them once the cause is fixed: `no_session` (no installed shop to send
 * as), `user_errors` (Flow refused the trigger, for example a handle the app does not declare),
 * and HTTP 4xx or GraphQL errors, which a retry would repeat.
 */
export type FlowSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly retryable: boolean };

const RETRYABLE_CODES: ReadonlySet<string> = new Set(["throttled", "invalid_response"]);

function sendFailure(error: unknown): Extract<FlowSendResult, { ok: false }> {
  if (!(error instanceof HostAdapterError)) {
    return { ok: false, code: "network_error", retryable: true };
  }
  const status = (error.details as { status?: unknown } | undefined)?.status;
  const retryable =
    error.throttled ||
    RETRYABLE_CODES.has(error.code) ||
    (error.code === "http_error" && typeof status === "number" && status >= 500);
  return { ok: false, code: error.code, retryable };
}

export interface ShopifyFlowSenderDeps {
  readonly resolveShopSession: ResolveShopSession;
  readonly fetchImpl?: typeof fetch;
  readonly apiVersion?: string;
  readonly shadowMode?: boolean;
  readonly shadowSinkUrl?: string;
  readonly shadowFetch?: typeof fetch;
  readonly shadowLog?: (line: string) => void;
}

/** What a send goes out as: the shop's Admin API session, or shadow mode, which needs none. */
export type FlowSendSession =
  { readonly shadow: true } | { readonly shadow: false; readonly session: HostShopSession };

/**
 * Sends one `flowTriggerReceive` in two steps, so a caller can check erasure between them: find the
 * session to send as, which may wait on the network, then send with it, which starts the request
 * before it awaits anything. Neither throws. In shadow mode a send only records the action.
 */
export function createShopifyFlowSender(deps: ShopifyFlowSenderDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;

  async function post(
    as: FlowSendSession,
    tenantId: string,
    handle: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (as.shadow) {
      await recordShadowAction({
        ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
        ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
        ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
        action: "shopify_flow",
        payload: { tenantId, handle, payload },
      });
      return;
    }
    const data = await postAdminGraphql<FlowTriggerReceiveData>(
      fetchImpl,
      as.session,
      apiVersion,
      FLOW_TRIGGER_RECEIVE_MUTATION,
      { handle, payload },
    );
    const result = data.flowTriggerReceive;
    if (!result) {
      throw new HostAdapterError("invalid_response", "flowTriggerReceive returned no payload");
    }
    if (result.userErrors && result.userErrors.length > 0) {
      throw new HostAdapterError("user_errors", "flowTriggerReceive failed", result.userErrors);
    }
  }

  async function sendWithSession(
    as: FlowSendSession,
    tenantId: string,
    handle: string,
    payload: Record<string, unknown>,
  ): Promise<FlowSendResult> {
    try {
      await post(as, tenantId, handle, payload);
      return { ok: true };
    } catch (error) {
      return sendFailure(error);
    }
  }

  /** The session to send as. `no_session` when the shop has none installed. */
  async function resolveSession(
    tenantId: string,
  ): Promise<
    { readonly ok: true; readonly as: FlowSendSession } | Extract<FlowSendResult, { ok: false }>
  > {
    if (deps.shadowMode) return { ok: true, as: { shadow: true } };
    try {
      const session = await deps.resolveShopSession(tenantId);
      if (!session) throw new HostAdapterError("no_session", "No host session for tenant");
      return { ok: true, as: { shadow: false, session } };
    } catch (error) {
      return sendFailure(error);
    }
  }

  return {
    resolveSession,
    sendWithSession,
    /** Both steps at once, for a caller with no check between them. */
    async send(
      tenantId: string,
      handle: string,
      payload: Record<string, unknown>,
    ): Promise<FlowSendResult> {
      const found = await resolveSession(tenantId);
      return found.ok ? sendWithSession(found.as, tenantId, handle, payload) : found;
    },
  };
}

/**
 * What became of a dispatched event. `duplicate` when its `eventId` was recorded before, `erased`
 * when its review, customer or order was erased or is being redacted, so nothing is kept or sent,
 * and `superseded` when another sender took the delivery over or settled it first.
 */
export type FlowDispatchResult =
  | "delivered"
  | "failed"
  | "dead_letter"
  | "skipped_missing_fields"
  | "duplicate"
  | "erased"
  | "superseded";

export interface FlowTriggerEvent {
  readonly eventId: string;
  readonly trigger: ShopifyFlowTrigger;
}

export interface ShopifyFlowDispatcher {
  /**
   * Records the event in the delivery outbox inside the caller's transaction, so it commits with
   * the change it reports or not at all. Returns the row leased to the caller, who sends it with
   * `sendLeased` after the commit; if that never happens the worker sends it once the lease ends.
   * Null for a repeat `eventId` or an erased subject. A trigger missing a declared field is
   * recorded as `skipped_missing_fields`, never sent.
   */
  enqueueInTx(
    db: Db,
    tenantId: string,
    event: FlowTriggerEvent,
  ): Promise<LeasedFlowDelivery | null>;
  /** Sends a row `enqueueInTx` returned, once its transaction committed. Never throws. */
  sendLeased(tenantId: string, delivery: LeasedFlowDelivery): Promise<FlowDispatchResult>;
  /**
   * Records the event in the delivery outbox, then sends it once right away. `eventId` is stable
   * per event, so a repeat never sends twice. A failed send is retried by `drainDue`. Rejects only
   * when the outbox write fails.
   */
  dispatch(tenantId: string, event: FlowTriggerEvent): Promise<FlowDispatchResult>;
  /**
   * Records the publishes of the last hour that have no delivery yet, then sends the tenant's due
   * pending and failed deliveries, up to `limit`.
   */
  drainDue(
    tenantId: string,
    options?: { readonly limit?: number },
  ): Promise<{ readonly claimed: number; readonly delivered: number }>;
  /** Newest first, at most 200. */
  listDeliveries(
    tenantId: string,
    options: { readonly limit?: number; readonly status?: FlowDeliveryStatus },
  ): Promise<FlowDelivery[]>;
  /**
   * Makes a failed or dead-lettered delivery due now. `not_found` when there is no such delivery,
   * and for one whose subject was erased, which it deletes. `actively_leased` while a sender holds
   * it.
   */
  replay(tenantId: string, id: string): Promise<FlowDeliveryReplay>;
}

const DRAIN_LIMIT = 20;
/**
 * How far back the drain looks for a publish with no delivery, and how old one must be first, so
 * the post-commit send of a publish just made records it instead.
 */
export const FLOW_PUBLISH_RECOVERY_WINDOW_MS = 60 * 60_000;
export const FLOW_PUBLISH_RECOVERY_GRACE_MS = 60_000;

/** Records one trigger unless its subject is erased. Null for a repeat or an erased subject. */
async function recordTrigger(
  db: Db,
  tenantId: string,
  { eventId, trigger }: FlowTriggerEvent,
  now: Date,
): Promise<LeasedFlowDelivery | null> {
  const subject = flowDeliverySubject(trigger);
  if (await isFlowDeliverySubjectErased(db, tenantId, subject)) return null;
  const payload = buildFlowTriggerPayload(trigger);
  return enqueueFlowDelivery(db, tenantId, {
    eventId,
    handle: trigger.handle,
    payload: payload ?? {},
    subject,
    status: payload ? "pending" : "skipped_missing_fields",
    lastError: payload ? null : "required_field_missing",
    now,
  });
}

/** Read and replay access to a tenant's Shopify Flow trigger outbox, even before Shopify is wired. */
export function createShopifyFlowDeliveryOutbox(deps: {
  readonly pool: pg.Pool;
  readonly clock: Clock;
}): Pick<ShopifyFlowDispatcher, "listDeliveries" | "replay"> {
  return {
    listDeliveries(tenantId, options) {
      const limit = Math.min(200, Math.max(1, options.limit ?? 50));
      return withTenantTransaction(deps.pool, tenantId, (db) =>
        listFlowDeliveries(db, tenantId, {
          limit,
          ...(options.status ? { status: options.status } : {}),
        }),
      );
    },

    replay(tenantId, id) {
      return withTenantTransaction(deps.pool, tenantId, async (db) => {
        const delivery = await lockFlowDelivery(db, tenantId, id);
        if (!delivery) return "not_found";
        if (await isFlowDeliverySubjectErased(db, tenantId, delivery)) {
          await db.query("delete from shopify_flow_delivery where tenant_id = $1 and id = $2", [
            tenantId,
            id,
          ]);
          return "not_found";
        }
        return replayFlowDelivery(db, tenantId, id, deps.clock.now());
      });
    },
  };
}

export function createShopifyFlowDispatcher(
  deps: ShopifyFlowSenderDeps & {
    readonly pool: pg.Pool;
    readonly clock: Clock;
    /** One JSON line per trigger not sent, with its code. Defaults to `console.warn`. */
    readonly log?: (line: string) => void;
  },
): ShopifyFlowDispatcher {
  const { pool, clock } = deps;
  const sender = createShopifyFlowSender(deps);
  const outbox = createShopifyFlowDeliveryOutbox({ pool, clock });
  const log = deps.log ?? ((line: string) => console.warn(line));
  const logFailure = (tenantId: string, handle: string, code: string) =>
    log(JSON.stringify({ event: "shopify_flow.trigger_failed", tenantId, handle, code }));
  const tx = <T>(tenantId: string, fn: (db: Db) => Promise<T>) =>
    withTenantTransaction(pool, tenantId, fn);

  /**
   * Sends a leased row and records the outcome under its lease. It finds the shop session first,
   * then, in one short transaction, locks the row under its lease and checks its subject is not
   * erased: an erasure that finished during the session lookup deleted the row or left its mark,
   * so the row is not sent, and an erased row still there is deleted. The request starts right
   * after that commit, with nothing awaited in between. A failed session lookup is recorded as a
   * failed send.
   */
  async function attempt(
    tenantId: string,
    delivery: LeasedFlowDelivery,
  ): Promise<FlowDispatchResult> {
    const { leaseToken } = delivery;
    if (delivery.status === "skipped_missing_fields") return "skipped_missing_fields";
    if (leaseToken === null) return "superseded";
    const found = await sender.resolveSession(tenantId);
    const ready = await tx(tenantId, async (db) => {
      const held = await lockLeasedFlowDelivery(db, tenantId, delivery.id, leaseToken);
      if (!held) return "superseded" as const;
      if (await isFlowDeliverySubjectErased(db, tenantId, held)) {
        await db.query("delete from shopify_flow_delivery where tenant_id = $1 and id = $2", [
          tenantId,
          held.id,
        ]);
        return "erased" as const;
      }
      return held;
    });
    if (typeof ready === "string") return ready;
    const sent = found.ok
      ? await sender.sendWithSession(found.as, tenantId, ready.handle, ready.payload)
      : found;
    if (sent.ok) {
      const marked = await tx(tenantId, (db) =>
        markFlowDeliveryDelivered(db, tenantId, ready.id, leaseToken, clock.now()),
      );
      return marked ? "delivered" : "superseded";
    }
    logFailure(tenantId, ready.handle, sent.code);
    const status = await tx(tenantId, (db) =>
      markFlowDeliveryFailed(db, tenantId, ready.id, leaseToken, sent, clock.now()),
    );
    return status ?? "superseded";
  }

  async function enqueueInTx(
    db: Db,
    tenantId: string,
    event: FlowTriggerEvent,
  ): Promise<LeasedFlowDelivery | null> {
    const delivery = await recordTrigger(db, tenantId, event, clock.now());
    if (delivery?.status === "skipped_missing_fields") {
      logFailure(tenantId, delivery.handle, "required_field_missing");
    }
    return delivery;
  }

  /** The publishes a crash after their commit left without a delivery, recorded now. */
  async function recoverPublishes(tenantId: string): Promise<LeasedFlowDelivery[]> {
    const now = clock.now();
    return tx(tenantId, async (db) => {
      const missing = await listPublishDecisionsMissingFlowDelivery(db, tenantId, {
        since: new Date(now.getTime() - FLOW_PUBLISH_RECOVERY_WINDOW_MS),
        until: new Date(now.getTime() - FLOW_PUBLISH_RECOVERY_GRACE_MS),
        limit: DRAIN_LIMIT,
      });
      const recorded: LeasedFlowDelivery[] = [];
      for (const publish of missing) {
        const delivery = await enqueueInTx(db, tenantId, {
          eventId: `review-published:${publish.decisionId}`,
          trigger: {
            handle: "review-published",
            productId: publish.productId,
            customerId: publish.customerId,
            reviewId: publish.reviewId,
            verifiedBuyer: publish.verifiedBuyer,
            incentiveDisclosed: publish.incentiveDisclosed,
            hasMedia: publish.hasMedia,
          },
        });
        if (delivery) recorded.push(delivery);
      }
      return recorded;
    });
  }

  return {
    enqueueInTx,
    sendLeased: (tenantId, delivery) =>
      attempt(tenantId, delivery).catch((): FlowDispatchResult => "failed"),

    async dispatch(tenantId, event) {
      const delivery = await tx(tenantId, (db) => enqueueInTx(db, tenantId, event));
      if (!delivery) {
        const erased = await tx(tenantId, (db) =>
          isFlowDeliverySubjectErased(db, tenantId, flowDeliverySubject(event.trigger)),
        );
        return erased ? "erased" : "duplicate";
      }
      return attempt(tenantId, delivery);
    },

    async drainDue(tenantId, options) {
      const recovered = await recoverPublishes(tenantId);
      const claimed = await tx(tenantId, (db) =>
        claimDueFlowDeliveries(db, tenantId, clock.now(), options?.limit ?? DRAIN_LIMIT),
      );
      let delivered = 0;
      const due = [...recovered, ...claimed].filter((d) => d.status !== "skipped_missing_fields");
      for (const delivery of due) {
        if ((await attempt(tenantId, delivery)) === "delivered") delivered++;
      }
      return { claimed: due.length, delivered };
    },

    listDeliveries: outbox.listDeliveries,
    replay: outbox.replay,
  };
}
