// Day-1 migration parity on Shopify: historical orders become purchase evidence (Verified Buyer
// for imported reviews) and, on request, review flows; plus one-off merchant review requests.
// Every order write goes through `RequestService`, which owns consent, suppression and dedup.
import { createHash } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { requestStepEnabled } from "../domain/request.ts";
import { requestItems } from "../domain/request-preview.ts";
import { isSafeKey } from "../domain/safe-key.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { storedProductNames } from "../store/product-names.ts";
import {
  findRequestByOrderStep,
  hasExistingReviewForProducts,
  hasRecentSentRequest,
  readRequestOrder,
} from "../store/requests.ts";
import { lockTenantLifecycle, lockTenantRedactionGateShared } from "../store/tenants.ts";
import {
  postAdminGraphqlWithBackoff,
  shopifySearchValue,
  type Sleep,
} from "./catalog-and-media-import.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  HostAdapterError,
  toProductGid,
  type HostShopSession,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import type { ImportServiceDeps } from "./importers.ts";
import { parseOrderLineItems } from "./order-webhook-payload.ts";
import { readPolicy, type OrderCreatedInput, type RequestService } from "./requests.ts";

const DAY_MS = 86_400_000;

export type BackfillMode = "evidence_only" | "schedule_requests";

export interface BackfillResult {
  readonly ordersScanned: number;
  /** Orders this run added to the order ledger. A re-run of the same window stores none. */
  readonly ordersStored: number;
  /** First review requests this run moved to `scheduled`. A re-run schedules none. */
  readonly requestsScheduled: number;
  /** Pass back as `cursor` to continue. `null` when the window is exhausted. */
  readonly nextCursor: string | null;
  /**
   * The window reaches back more than 60 days but the app lacks `read_all_orders`, so Shopify
   * returned only the last 60 days of it.
   */
  readonly windowTruncated: boolean;
  /** Orders in this run with more than 250 line items: stored with the first 250, no quantities. */
  readonly truncatedOrders: number;
}

export interface HistoricalOrderBackfill {
  /** Parses the untrusted JSON body itself (`{ mode, lookbackDays?, since?, cursor?, maxOrders? }`). Throws `ReviewError("invalid_command")` on a bad body. */
  run(tenantId: string, body: unknown, actor: Actor): Promise<BackfillResult>;
}

export interface HistoricalOrderBackfillDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly requests: Pick<RequestService, "recordOrderCreated" | "handleOrderFulfilled">;
  readonly resolveShopSession: ResolveShopSession;
  readonly apiVersion: string;
  readonly fetchImpl?: typeof fetch;
  /** Waits between throttled Shopify calls. Tests pass one that resolves at once. */
  readonly sleep?: Sleep;
}

export const DEFAULT_EVIDENCE_WINDOW_DAYS = 730;
export const DEFAULT_SCHEDULE_LOOKBACK_DAYS = 90;
export const MAX_SCHEDULE_LOOKBACK_DAYS = 365;
/** Small enough that one Studio HTTP call finishes; the merchant continues from `nextCursor`. */
export const DEFAULT_BACKFILL_MAX_ORDERS = 50;
export const MAX_BACKFILL_MAX_ORDERS = 250;
/**
 * Orders per Admin GraphQL page. Shopify refuses a query whose requested cost exceeds 1000
 * points, and a page costs about orders × (line items × 4 + fulfillments), so 4 × (50 × 4 + 10)
 * stays under.
 */
export const BACKFILL_PAGE_SIZE = 4;
export const BACKFILL_LINE_ITEMS_PER_ORDER = 50;
/** An order with more line items than this is truncated: its quantities are not trusted. */
export const BACKFILL_MAX_LINE_ITEMS_PER_ORDER = 250;
const FULFILLMENTS_PER_ORDER = 10;
/** Without `read_all_orders`, Shopify answers only orders from the last 60 days. */
const SHOPIFY_RECENT_ORDER_DAYS = 60;
const MAX_CURSOR_LENGTH = 4096;

const BACKFILL_KEYS = new Set(["mode", "lookbackDays", "since", "cursor", "maxOrders"]);

interface BackfillCommand {
  readonly mode: BackfillMode;
  /** Orders created at or after this are scanned and stored. */
  readonly since: Date;
  /** `schedule_requests` only: fulfilled orders created at or after this get a review flow. */
  readonly scheduleSince: Date | null;
  readonly after: string | null;
  readonly maxOrders: number;
}

function invalid(field: string): never {
  throw new ReviewError("invalid_command", { field });
}

function intIn(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalid(field);
  }
  return value;
}

const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function parseSince(value: unknown, now: Date): Date {
  if (typeof value !== "string" || !ISO_DATE.test(value)) invalid("since");
  const date = new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value);
  // `2026-02-31` parses to March; a date-only value must round-trip.
  if (
    Number.isNaN(date.getTime()) ||
    (value.length === 10 && date.toISOString().slice(0, 10) !== value)
  ) {
    invalid("since");
  }
  if (date.getTime() > now.getTime()) invalid("since");
  return date;
}

/** Our cursor carries the window start, so a continuation scans the same window. */
function encodeCursor(since: Date, after: string): string {
  return Buffer.from(JSON.stringify({ v: 1, since: since.toISOString(), after })).toString(
    "base64url",
  );
}

function decodeCursor(value: string): { since: Date; after: string } {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(value)) {
    invalid("cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    invalid("cursor");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.since !== "string" ||
    typeof parsed.after !== "string" ||
    parsed.after.length === 0
  ) {
    invalid("cursor");
  }
  const since = new Date(parsed.since);
  if (Number.isNaN(since.getTime()) || since.toISOString() !== parsed.since) invalid("cursor");
  return { since, after: parsed.after };
}

function parseBackfillBody(body: unknown, now: Date): BackfillCommand {
  if (!isRecord(body)) invalid("body");
  for (const key of Object.keys(body)) if (!BACKFILL_KEYS.has(key)) invalid(key);
  const mode = body.mode;
  if (mode !== "evidence_only" && mode !== "schedule_requests") invalid("mode");
  if (mode === "evidence_only" && body.lookbackDays !== undefined) invalid("lookbackDays");
  const lookbackDays =
    body.lookbackDays === undefined
      ? DEFAULT_SCHEDULE_LOOKBACK_DAYS
      : intIn(body.lookbackDays, 1, MAX_SCHEDULE_LOOKBACK_DAYS, "lookbackDays");
  const maxOrders =
    body.maxOrders === undefined
      ? DEFAULT_BACKFILL_MAX_ORDERS
      : intIn(body.maxOrders, 1, MAX_BACKFILL_MAX_ORDERS, "maxOrders");
  if (body.cursor !== undefined && body.cursor !== null && typeof body.cursor !== "string") {
    invalid("cursor");
  }
  const cursor = typeof body.cursor === "string" ? decodeCursor(body.cursor) : null;
  if (cursor && body.since !== undefined) invalid("since");

  const scheduleSince =
    mode === "schedule_requests" ? new Date(now.getTime() - lookbackDays * DAY_MS) : null;
  const defaultSince =
    scheduleSince ?? new Date(now.getTime() - DEFAULT_EVIDENCE_WINDOW_DAYS * DAY_MS);
  const since =
    cursor?.since ?? (body.since === undefined ? defaultSince : parseSince(body.since, now));
  return { mode, since, scheduleSince, after: cursor?.after ?? null, maxOrders };
}

export const BACKFILL_ORDERS_QUERY = `query ReviewsBackfillOrders($first: Int!, $after: String, $query: String!) {
  orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      createdAt
      test
      cancelledAt
      email
      customerAcceptsMarketing
      displayFulfillmentStatus
      customer { id firstName }
      fulfillments(first: ${FULFILLMENTS_PER_ORDER}) { createdAt status }
      lineItems(first: ${BACKFILL_LINE_ITEMS_PER_ORDER}) {
        pageInfo { hasNextPage endCursor }
        nodes { id quantity title product { id } variant { id } image { url } }
      }
    }
  }
}`;

export const BACKFILL_ORDER_LINE_ITEMS_QUERY = `query ReviewsBackfillOrderLineItems($id: ID!, $after: String) {
  order(id: $id) {
    lineItems(first: ${BACKFILL_LINE_ITEMS_PER_ORDER}, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { id quantity title product { id } variant { id } image { url } }
    }
  }
}`;

interface ShopifyOrderNode {
  readonly id?: string;
  readonly createdAt?: string;
  readonly test?: boolean;
  readonly cancelledAt?: string | null;
  readonly email?: string | null;
  readonly customerAcceptsMarketing?: boolean;
  readonly displayFulfillmentStatus?: string;
  readonly customer?: { readonly id?: string; readonly firstName?: string | null } | null;
  readonly fulfillments?: readonly { readonly createdAt?: string; readonly status?: string }[];
  readonly lineItems?: LineItemConnection;
}

interface ShopifyLineItem {
  readonly id?: string;
  readonly quantity?: number;
  readonly title?: string;
  readonly product?: { readonly id?: string } | null;
  readonly variant?: { readonly id?: string } | null;
  readonly image?: { readonly url?: string } | null;
}

interface LineItemConnection {
  readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
  readonly nodes?: readonly ShopifyLineItem[];
}

interface OrderLineItemsPage {
  readonly order?: { readonly lineItems?: LineItemConnection } | null;
}

interface OrdersPage {
  readonly orders?: {
    readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
    readonly nodes?: readonly ShopifyOrderNode[];
  };
}

/** The numeric ID webhooks store, from a Shopify GID. */
function legacyId(gid: string | undefined | null): string | null {
  const match = gid ? /^gid:\/\/shopify\/[A-Za-z]+\/([0-9]{1,20})$/.exec(gid) : null;
  return match ? match[1]! : null;
}

function validDate(value: string | undefined | null): Date | null {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/** The earliest successful fulfillment of a fully fulfilled order; `null` means no evidence. */
function fulfilledAt(node: {
  readonly displayFulfillmentStatus?: string;
  readonly fulfillments?: readonly { readonly createdAt?: string; readonly status?: string }[];
}): Date | null {
  if (node.displayFulfillmentStatus !== "FULFILLED") return null;
  return (
    (node.fulfillments ?? [])
      .filter((f) => f.status === "SUCCESS")
      .map((f) => validDate(f.createdAt))
      .filter((d): d is Date => d !== null)
      .toSorted((a, b) => a.getTime() - b.getTime())[0] ?? null
  );
}

interface BackfillOrder {
  readonly input: OrderCreatedInput;
  readonly createdAt: Date;
  /** Earliest successful fulfillment of a fully fulfilled order; `null` means no evidence yet. */
  readonly fulfilledAt: Date | null;
}

/**
 * The same `OrderCreatedInput` an `orders/create` webhook gives, so a backfilled order and a live
 * one share a row. Test, cancelled, email-less and product-less orders are not evidence: `null`.
 */
function toBackfillOrder(node: ShopifyOrderNode): BackfillOrder | null {
  const orderId = legacyId(node.id);
  const createdAt = validDate(node.createdAt);
  const email = node.email?.trim();
  if (!orderId || !createdAt || node.test !== false || node.cancelledAt) return null;
  if (!email || !isSingleEmailAddress(email)) return null;
  const lines = node.lineItems?.nodes ?? [];
  const parsed = parseOrderLineItems({
    line_items: lines.map((line) => ({
      id: legacyId(line.id),
      product_id: legacyId(line.product?.id),
      variant_id: legacyId(line.variant?.id),
      quantity: line.quantity,
      title: line.title,
      image_url: line.image?.url ?? null,
    })),
  });
  // A cut-off line list can never prove a shipment covered the whole order.
  const items =
    node.lineItems?.pageInfo?.hasNextPage === true
      ? parsed.map((item) => ({ ...item, quantity: null }))
      : parsed;
  if (items.length === 0) return null;
  const firstName = node.customer?.firstName?.trim();
  return {
    createdAt,
    fulfilledAt: fulfilledAt(node),
    input: {
      orderId,
      customerId: legacyId(node.customer?.id),
      email,
      displayName: firstName ? firstName : null,
      hasMarketingConsent: node.customerAcceptsMarketing === true,
      isTestOrder: false,
      items,
    },
  };
}

function orderSearchQuery(since: Date): string {
  return `created_at:>='${since.toISOString()}' AND (financial_status:paid OR financial_status:partially_refunded)`;
}

/** Completes an order's line items, up to the ceiling, with follow-up pages. */
function lineItemFetcher(
  fetchImpl: typeof fetch,
  session: HostShopSession,
  apiVersion: string,
  backoff: { readonly sleep?: Sleep },
) {
  return async (node: ShopifyOrderNode): Promise<ShopifyOrderNode> => {
    const first = node.lineItems;
    const collected: ShopifyLineItem[] = [...(first?.nodes ?? [])];
    let hasNext = first?.pageInfo?.hasNextPage === true;
    let cursor = first?.pageInfo?.endCursor ?? null;
    while (hasNext && cursor && node.id && collected.length < BACKFILL_MAX_LINE_ITEMS_PER_ORDER) {
      const more = await postAdminGraphqlWithBackoff<OrderLineItemsPage>(
        fetchImpl,
        session,
        apiVersion,
        BACKFILL_ORDER_LINE_ITEMS_QUERY,
        { id: node.id, after: cursor },
        backoff,
      );
      const connection = more.order?.lineItems;
      const nodes = connection?.nodes ?? [];
      collected.push(...nodes.slice(0, BACKFILL_MAX_LINE_ITEMS_PER_ORDER - collected.length));
      hasNext = connection?.pageInfo?.hasNextPage === true;
      cursor = connection?.pageInfo?.endCursor ?? null;
      if (nodes.length === 0) break;
    }
    if (!first || first.pageInfo?.hasNextPage !== true) return node;
    // Still more after the ceiling (or no way to continue): quantities stay untrusted.
    return { ...node, lineItems: { pageInfo: { hasNextPage: hasNext }, nodes: collected } };
  };
}

export const ORDER_FOR_LEDGER_QUERY = `query ReviewsOrderForLedger($id: ID!) {
  order(id: $id) {
    id
    createdAt
    test
    cancelledAt
    email
    customerAcceptsMarketing
    displayFulfillmentStatus
    customer { id firstName }
    fulfillments(first: ${FULFILLMENTS_PER_ORDER}) { createdAt status }
    lineItems(first: ${BACKFILL_LINE_ITEMS_PER_ORDER}) {
      pageInfo { hasNextPage endCursor }
      nodes { id quantity title product { id } variant { id } image { url } }
    }
  }
}`;

/**
 * One Shopify order read back as `orders/create` would have delivered it. `missing`: the shop has
 * no such order. `cancelled`: a real order Shopify says was cancelled, which must never get a
 * request. `not_evidence`: a test, email-less or product-less order, which the ledger never holds.
 */
export type LedgerOrderLookup =
  | { readonly kind: "found"; readonly input: OrderCreatedInput }
  | { readonly kind: "missing" }
  | { readonly kind: "cancelled"; readonly orderId: string; readonly cancelledAt: Date }
  | { readonly kind: "not_evidence" };

export async function fetchShopifyOrderForLedger(
  deps: {
    readonly session: HostShopSession;
    readonly apiVersion: string;
    readonly fetchImpl?: typeof fetch;
    readonly sleep?: Sleep;
  },
  orderId: string,
): Promise<LedgerOrderLookup> {
  if (!/^[1-9]\d{0,19}$/.test(orderId)) return { kind: "missing" };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const backoff = deps.sleep ? { sleep: deps.sleep } : {};
  const id = `gid://shopify/Order/${orderId}`;
  const data = await postAdminGraphqlWithBackoff<{ readonly order?: ShopifyOrderNode | null }>(
    fetchImpl,
    deps.session,
    deps.apiVersion,
    ORDER_FOR_LEDGER_QUERY,
    { id },
    backoff,
  );
  if (!data.order || data.order.id !== id) return { kind: "missing" };
  const cancelledAt = validDate(data.order.cancelledAt);
  if (data.order.test === false && cancelledAt) return { kind: "cancelled", orderId, cancelledAt };
  const node = await lineItemFetcher(fetchImpl, deps.session, deps.apiVersion, backoff)(data.order);
  const order = toBackfillOrder(node);
  return order ? { kind: "found", input: order.input } : { kind: "not_evidence" };
}

async function requireSession(
  resolveShopSession: ResolveShopSession,
  tenantId: string,
): Promise<HostShopSession> {
  const session = await resolveShopSession(tenantId);
  if (!session) throw new ReviewError("not_found", { reason: "no_host_session" });
  return session;
}

async function firstRequestStates(
  pool: pg.Pool,
  tenantId: string,
  orderIds: readonly string[],
): Promise<Map<string, { orderExists: boolean; requestState: string | null }>> {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{ orderId: string; requestState: string | null }>(
      `select o.order_id as "orderId", r.state::text as "requestState"
       from review_request_order o
       left join request r on r.tenant_id = o.tenant_id and r.order_id = o.order_id and r.step = 'first'
       where o.tenant_id = $1 and o.order_id = any($2::text[])`,
      [tenantId, orderIds],
    );
    return new Map(
      rows.map((row) => [row.orderId, { orderExists: true, requestState: row.requestState }]),
    );
  });
}

/**
 * Records when Shopify fulfilled an order, so imported reviews written after it count as
 * purchase evidence (`confirmImportPurchases` compares this to the review date). The earlier
 * timestamp wins. Takes the same tenant and redaction-gate locks as scheduling and never touches
 * a revoked (redacted) order. Writes only the row version `recordOrderCreated` returned, and
 * returns the new version for `handleOrderFulfilled`; `null` when a newer snapshot got there first.
 */
async function recordHistoricalFulfillment(
  pool: pg.Pool,
  tenantId: string,
  orderId: string,
  version: string,
  fulfilledAt: Date,
  now: Date,
): Promise<string | null> {
  return withTenantTransaction(pool, tenantId, async (db) => {
    if ((await lockTenantLifecycle(db, tenantId)) !== "active") return null;
    await lockTenantRedactionGateShared(db, tenantId);
    const { rows } = await db.query<{ version: string }>(
      `update review_request_order
       set fulfilled_at = least(fulfilled_at, $3), updated_at = $4
       where tenant_id = $1 and order_id = $2 and revoked_at is null and xmin::text = $5
       returning xmin::text as version`,
      [tenantId, orderId, fulfilledAt, now, version],
    );
    return rows[0]?.version ?? null;
  });
}

const ACCESS_SCOPES_QUERY = `query ReviewsAccessScopes {
  currentAppInstallation { accessScopes { handle } }
}`;

interface AccessScopesPage {
  readonly currentAppInstallation?: {
    readonly accessScopes?: readonly { readonly handle?: string }[];
  } | null;
}

export function createHistoricalOrderBackfill(
  deps: HistoricalOrderBackfillDeps,
): HistoricalOrderBackfill {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const backoff = deps.sleep ? { sleep: deps.sleep } : {};
  return {
    async run(tenantId, body, actor) {
      requireLead(actor);
      const now = deps.clock.now();
      const command = parseBackfillBody(body, now);
      const session = await requireSession(deps.resolveShopSession, tenantId);
      const query = orderSearchQuery(command.since);
      const windowTruncated =
        command.since.getTime() < now.getTime() - SHOPIFY_RECENT_ORDER_DAYS * DAY_MS &&
        !(
          await postAdminGraphqlWithBackoff<AccessScopesPage>(
            fetchImpl,
            session,
            deps.apiVersion,
            ACCESS_SCOPES_QUERY,
            {},
            backoff,
          )
        ).currentAppInstallation?.accessScopes?.some((s) => s.handle === "read_all_orders");

      let after = command.after;
      let ordersScanned = 0;
      let ordersStored = 0;
      let requestsScheduled = 0;
      let truncatedOrders = 0;
      let exhausted = false;
      const fetchLineItems = lineItemFetcher(fetchImpl, session, deps.apiVersion, backoff);
      while (ordersScanned < command.maxOrders) {
        let page: OrdersPage;
        let nodes: readonly ShopifyOrderNode[];
        let pageTruncated = 0;
        try {
          page = await postAdminGraphqlWithBackoff<OrdersPage>(
            fetchImpl,
            session,
            deps.apiVersion,
            BACKFILL_ORDERS_QUERY,
            {
              first: Math.min(BACKFILL_PAGE_SIZE, command.maxOrders - ordersScanned),
              after,
              query,
            },
            backoff,
          );
          nodes = [];
          for (const node of page.orders?.nodes ?? []) {
            const complete = await fetchLineItems(node);
            if (complete.lineItems?.pageInfo?.hasNextPage === true) pageTruncated++;
            nodes = [...nodes, complete];
          }
        } catch (error) {
          // Still throttled after the retries: hand back what is done and where to resume.
          // Nothing of this page is stored yet, so the cursor still points before it.
          if (error instanceof HostAdapterError && error.throttled && ordersScanned > 0) break;
          throw error;
        }
        truncatedOrders += pageTruncated;
        ordersScanned += nodes.length;
        const orders = nodes
          .map(toBackfillOrder)
          .filter((order): order is BackfillOrder => order !== null);
        const orderIds = orders.map((order) => order.input.orderId);
        const before = orderIds.length
          ? await firstRequestStates(deps.pool, tenantId, orderIds)
          : new Map();

        const scheduled: string[] = [];
        for (const order of orders) {
          const { orderId } = order.input;
          const version = await deps.requests.recordOrderCreated(tenantId, order.input);
          if (version === null) continue;
          if (!before.get(orderId)?.orderExists) ordersStored++;
          if (!order.fulfilledAt) continue;
          const fulfilledVersion = await recordHistoricalFulfillment(
            deps.pool,
            tenantId,
            orderId,
            version,
            order.fulfilledAt,
            now,
          );
          if (fulfilledVersion === null) continue;
          if (
            command.scheduleSince &&
            order.createdAt.getTime() >= command.scheduleSince.getTime()
          ) {
            await deps.requests.handleOrderFulfilled(tenantId, orderId, fulfilledVersion);
            scheduled.push(orderId);
          }
        }
        if (scheduled.length) {
          const afterRun = await firstRequestStates(deps.pool, tenantId, scheduled);
          for (const orderId of scheduled) {
            const was = before.get(orderId)?.requestState ?? null;
            const is = afterRun.get(orderId)?.requestState ?? null;
            if (is === "scheduled" && (was === null || was === "waiting_for_trigger")) {
              requestsScheduled++;
            }
          }
        }

        const pageInfo = page.orders?.pageInfo;
        const endCursor = pageInfo?.endCursor ?? null;
        if (!pageInfo?.hasNextPage || !endCursor || nodes.length === 0) {
          exhausted = true;
          break;
        }
        after = endCursor;
      }
      return {
        ordersScanned,
        ordersStored,
        requestsScheduled,
        nextCursor: exhausted || !after ? null : encodeCursor(command.since, after),
        windowTruncated,
        truncatedOrders,
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// One-off merchant review requests
// ---------------------------------------------------------------------------------------------

export interface ManualReviewRequestResult {
  readonly requestId: string;
  /**
   * `"queued"`, or a non-empty reason id such as `"mail_not_configured"`, `"no_consent"`,
   * `"suppressed"`, `"opted_out"`, `"duplicate"`.
   */
  readonly status: string;
  readonly queued: boolean;
}

export interface ManualReviewRequester {
  /** Parses the untrusted JSON body itself (`{ to, productId, orderId? }`). Throws `ReviewError("invalid_command")` on a bad body. */
  request(tenantId: string, body: unknown, actor: Actor): Promise<ManualReviewRequestResult>;
}

export interface ManualReviewRequesterDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly requests: Pick<
    RequestService,
    "recordOrderCreated" | "handleOrderFulfilled" | "senderConfigured" | "isRecipientSuppressed"
  >;
  /**
   * Keys the synthetic order ID and the read-back checks to the recipient without putting the
   * address in the ID. Required: optional in the type only so a caller that builds the requester
   * lazily still compiles; building one without it throws.
   */
  readonly keyring?: Keyring;
}

/** Synthetic order IDs start with this, so nothing mistakes a merchant's request for a purchase. */
export const MANUAL_ORDER_PREFIX = "manual:";
const MANUAL_KEYS = new Set(["to", "productId", "orderId"]);
const MAX_ORDER_KEY_LENGTH = 128;

interface ManualCommand {
  readonly to: string;
  readonly productId: string;
  readonly orderId: string | null;
}

function parseManualBody(body: unknown): ManualCommand {
  if (!isRecord(body)) invalid("body");
  for (const key of Object.keys(body)) if (!MANUAL_KEYS.has(key)) invalid(key);
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (to.length > 254 || !isSingleEmailAddress(to)) invalid("to");
  const rawProduct = typeof body.productId === "string" ? body.productId.trim() : "";
  if (!isSafeKey(rawProduct)) invalid("productId");
  // Reviews store Shopify's plain product number, as webhooks write it.
  const productId = legacyId(rawProduct) ?? rawProduct;
  let orderId: string | null = null;
  if (body.orderId !== undefined) {
    // Shopify shows order numbers as `#1001`; the `#` is display only.
    const raw = typeof body.orderId === "string" ? body.orderId.trim().replace(/^#/, "") : "";
    if (!isSafeKey(raw)) invalid("orderId");
    orderId = raw;
  }
  return { to, productId, orderId };
}

/**
 * One order per order number and product, or per recipient and product without an order number.
 * The recipient part is a digest of the keyed email HMAC, never the address. The result is a safe
 * key of at most 128 characters, as every stored order ID must be.
 */
function manualOrderId(keyring: Keyring, tenantId: string, command: ManualCommand): string {
  if (command.orderId) {
    const id = `${MANUAL_ORDER_PREFIX}${command.orderId}/${command.productId}`;
    if (id.length > MAX_ORDER_KEY_LENGTH) invalid("orderId");
    return id;
  }
  const { hmac } = emailHmac(keyring, tenantId, command.to);
  const digest = createHash("sha256").update(`${hmac}\0${command.productId}`).digest("hex");
  return `${MANUAL_ORDER_PREFIX}${digest.slice(0, 32)}`;
}

/**
 * Why the scheduled first request will not be sent, checked in the order the send workflow in
 * `requests.ts` checks it, with the same store queries. The workflow stays the authority: a
 * request this calls blocked is still exited by the workflow, with its own reason, at send time.
 */
async function forecastBlock(
  db: Db,
  requests: ManualReviewRequesterDeps["requests"],
  keyring: Keyring,
  tenantId: string,
  orderId: string,
  to: string,
  now: Date,
): Promise<string | null> {
  const { config: policy } = await readPolicy(db, tenantId);
  if (!requestStepEnabled(policy, "first")) return "paused";
  if (!requests.senderConfigured(policy)) return "mail_not_configured";
  const order = await readRequestOrder(db, tenantId, orderId);
  if (!order) return "not_requested";
  if (order.cancelledAt !== null) return "order_cancelled";
  if (order.revokedAt !== null) return "suppressed";
  if (!order.emailHmac) return "no_email";
  const items = requestItems(policy, order.items);
  if (items.length === 0) return "product_excluded";
  if (policy.consentMode === "subscribed_only" && !order.hasMarketingConsent) return "no_consent";
  if (await requests.isRecipientSuppressed(db, tenantId, order, to)) {
    const hmacs = [
      order.emailHmac,
      ...emailHmacsForAllKeys(keyring, tenantId, to).map((e) => e.hmac),
    ];
    const { rows } = await db.query<{ optedOut: boolean }>(
      `select exists (
         select 1 from suppression
         where tenant_id = $1 and email_hmac = any($2::text[])
           and reason in ('unsubscribe', 'host_consent')
       ) as "optedOut"`,
      [tenantId, hmacs],
    );
    return rows[0]?.optedOut ? "opted_out" : "suppressed";
  }
  const productIds = items.map((item) => item.productId);
  if (
    await hasExistingReviewForProducts(db, tenantId, order.emailHmac, order.customerId, productIds)
  ) {
    return "already_reviewed";
  }
  const dedupSince = new Date(now.getTime() - policy.dedupWindowDays * DAY_MS);
  if (await hasRecentSentRequest(db, tenantId, order.emailHmac, dedupSince, orderId)) {
    return "recent_request";
  }
  return null;
}

/**
 * Schedules one review request through `RequestService` exactly as a fulfilled order would be,
 * so its consent, suppression, dedup and existing-review rules apply, then reads the outcome back.
 * The merchant's word is not the buyer's marketing consent: the synthetic order carries none, so
 * under `subscribed_only` the answer is `no_consent`, and under `existing_customer_optout` it goes
 * out unless the recipient opted out. The email is the normal request template, never chosen by
 * rating.
 */
export function createManualReviewRequester(
  deps: ManualReviewRequesterDeps,
): ManualReviewRequester {
  const { keyring } = deps;
  if (!keyring) throw new Error("createManualReviewRequester needs deps.keyring");
  return {
    async request(tenantId, body, actor) {
      requireLead(actor);
      const command = parseManualBody(body);
      const orderId = manualOrderId(keyring, tenantId, command);

      const prior = await withTenantTransaction(deps.pool, tenantId, async (db) => ({
        request: await findRequestByOrderStep(db, tenantId, orderId, "first"),
        names: await storedProductNames(db, tenantId, [command.productId]),
      }));
      if (prior.request) return { requestId: prior.request.id, status: "duplicate", queued: false };

      await deps.requests.recordOrderCreated(tenantId, {
        orderId,
        customerId: null,
        email: command.to,
        displayName: null,
        hasMarketingConsent: false,
        isTestOrder: false,
        items: [
          {
            lineItemId: command.productId,
            productId: command.productId,
            quantity: 1,
            title: prior.names.get(command.productId) ?? "Product",
            imageUrl: null,
          },
        ],
      });
      await deps.requests.handleOrderFulfilled(tenantId, orderId, undefined, { sendNow: true });

      return withTenantTransaction(deps.pool, tenantId, async (db) => {
        const request = await findRequestByOrderStep(db, tenantId, orderId, "first");
        if (!request) return { requestId: orderId, status: "not_requested", queued: false };
        if (request.state === "not_requested") {
          return {
            requestId: request.id,
            status: request.exitReason ?? "not_requested",
            queued: false,
          };
        }
        if (request.state !== "scheduled") {
          return { requestId: request.id, status: request.state, queued: false };
        }
        const blocked = await forecastBlock(
          db,
          deps.requests,
          keyring,
          tenantId,
          orderId,
          command.to,
          deps.clock.now(),
        );
        return blocked
          ? { requestId: request.id, status: blocked, queued: false }
          : { requestId: request.id, status: "queued", queued: true };
      });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Purchase verification for imported reviews
// ---------------------------------------------------------------------------------------------

export interface ShopifyOrderVerifierDeps {
  readonly resolveShopSession: ResolveShopSession;
  readonly apiVersion: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: Sleep;
  /** Where an abstaining lookup reports Shopify's error codes. Default: `console.error`. */
  readonly log?: (line: string) => void;
}

const VERIFY_ORDERS_PAGE_SIZE = 10;
const VERIFY_LINE_ITEMS_PER_ORDER = 25;

export const VERIFY_ORDERS_QUERY = `query ReviewsVerifyBuyer($query: String!) {
  orders(first: ${VERIFY_ORDERS_PAGE_SIZE}, query: $query, sortKey: CREATED_AT, reverse: true) {
    nodes {
      id
      name
      test
      cancelledAt
      displayFulfillmentStatus
      fulfillments(first: ${FULFILLMENTS_PER_ORDER}) { createdAt status }
      lineItems(first: ${VERIFY_LINE_ITEMS_PER_ORDER}) { nodes { product { id } } }
    }
  }
}`;

interface VerifyOrdersPage {
  readonly orders?: {
    readonly nodes?: readonly {
      readonly id?: string;
      readonly name?: string;
      readonly test?: boolean;
      readonly cancelledAt?: string | null;
      readonly displayFulfillmentStatus?: string;
      readonly fulfillments?: readonly { readonly createdAt?: string; readonly status?: string }[];
      readonly lineItems?: {
        readonly nodes?: readonly { readonly product?: { readonly id?: string } | null }[];
      };
    }[];
  };
}

interface BuyerOrder {
  readonly orderKeys: ReadonlySet<string>;
  readonly productGids: ReadonlySet<string>;
  readonly fulfilledAt: Date;
}

/** Shopify's error codes, never its messages, which can quote the query and so the address. */
function errorCodes(error: unknown): string {
  if (!(error instanceof HostAdapterError)) return "unknown";
  const codes = Array.isArray(error.details)
    ? error.details.flatMap((e) =>
        isRecord(e) && isRecord(e.extensions) && typeof e.extensions.code === "string"
          ? [e.extensions.code]
          : [],
      )
    : [];
  return [error.code, ...new Set(codes)].join(" ");
}

/**
 * Matches `ImportServiceDeps["verifyOrderMatch"]`, the fallback for claims no stored order
 * answers. One Shopify lookup per address; each claim is then judged on its own. A claim is
 * verified by a paid order of that address that is not a test or cancelled, holds the product,
 * is the claimed order when the row names one, and was fully fulfilled (earliest successful
 * fulfillment, as the backfill stores it) by the review date. Any Shopify failure abstains
 * (`false`) rather than failing the import, and logs Shopify's error codes.
 */
export function createShopifyOrderVerifier(
  deps: ShopifyOrderVerifierDeps,
): NonNullable<ImportServiceDeps["verifyOrderMatch"]> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const apiVersion = deps.apiVersion || DEFAULT_ADMIN_API_VERSION;
  const backoff = deps.sleep ? { sleep: deps.sleep } : {};
  const log = deps.log ?? console.error;

  async function buyerOrders(
    session: HostShopSession,
    email: string,
    writtenBy: Date,
  ): Promise<BuyerOrder[]> {
    const data = await postAdminGraphqlWithBackoff<VerifyOrdersPage>(
      fetchImpl,
      session,
      apiVersion,
      VERIFY_ORDERS_QUERY,
      {
        query: `email:${shopifySearchValue(email)} AND created_at:<='${writtenBy.toISOString()}' AND (financial_status:paid OR financial_status:partially_refunded)`,
      },
      backoff,
    );
    return (data.orders?.nodes ?? []).flatMap((order) => {
      const fulfilled = fulfilledAt(order);
      if (order.test !== false || order.cancelledAt || !fulfilled) return [];
      const orderKeys = [legacyId(order.id), order.name?.replace(/^#/, "")];
      return [
        {
          orderKeys: new Set(orderKeys.filter((k): k is string => Boolean(k))),
          productGids: new Set(
            (order.lineItems?.nodes ?? []).flatMap((line) =>
              line.product?.id ? [line.product.id] : [],
            ),
          ),
          fulfilledAt: fulfilled,
        },
      ];
    });
  }

  return async ({ tenantId, email, claims }) => {
    const unverified = claims.map(() => false);
    const address = email.trim();
    if (!isSingleEmailAddress(address) || claims.length === 0) return unverified;
    try {
      const session = await deps.resolveShopSession(tenantId);
      if (!session) return unverified;
      const writtenBy = new Date(Math.max(...claims.map((c) => c.writtenAt.getTime())));
      const orders = await buyerOrders(session, address, writtenBy);
      return claims.map((claim) => {
        const productGid = toProductGid(
          legacyId(claim.productId) ?? claim.productId,
          session.productGidPrefix,
        );
        const orderKey = claim.orderId?.trim().replace(/^#/, "") ?? null;
        return orders.some(
          (order) =>
            order.productGids.has(productGid) &&
            order.fulfilledAt.getTime() <= claim.writtenAt.getTime() &&
            (orderKey === null || order.orderKeys.has(orderKey)),
        );
      });
    } catch (error) {
      log(`Shopify buyer verification abstained: ${errorCodes(error)}`);
      return unverified;
    }
  };
}
