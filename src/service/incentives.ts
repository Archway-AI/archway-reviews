import { deriveWorkspaceEmailHmac, type SenderPort } from "@archwayai/sender-port";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { hasCapability, type TenantEntitlements } from "../domain/billing.ts";
import { systemClock, type Clock } from "../domain/deadline.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
} from "../domain/email-template.ts";
import { emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  capStoredRewardOnDisable,
  couponEmail,
  formatMinorUnitAmount,
  isProgramOfferable,
  maxRewardValue,
  needsAmountReconciliation,
  sameMonetaryTerms,
  withRewardValue,
  withinRewardCap,
  type AmountUnitScale,
} from "../domain/incentive-program.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  generateCouponCode,
  invitationOffer,
  matchesInvitationOffer,
  validateIncentiveProgramInput,
  type IncentiveIssuance,
  type IncentiveProgram,
  type IssuedCouponResult,
  type RewardType,
} from "../domain/incentives.ts";
import type { LoyaltySettings } from "../domain/ecosystem-integrations.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
import { assembledSmsCopyIsRatingGated } from "../domain/sms-settings.ts";
import { isUuid } from "../domain/uuid.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { withTenantTransaction, workflowSqlClient, type Db } from "../store/db.ts";
import { enqueueDeliveries, getConnector } from "../store/ecosystem-integrations.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import { isSuppressedInDb, readRequestOrder } from "../store/requests.ts";
import { assertTenantActive, lockTenantLifecycle, lockTenantState } from "../store/tenants.ts";
import * as store from "../store/incentives.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
import { archwayContextHeaders } from "./mail-providers.ts";
import { UNCONFIGURED_SENDER_DOMAIN } from "./requests.ts";
import { loyaltyConnectorReadiness } from "./loyalty-incentives.ts";
import { createShadowCouponProvider } from "./shadow-fence.ts";

/**
 * Refuses a coupon whose amounts were saved in hundredths for a currency with other than 2
 * decimals: JPY 10000 meant ¥100.00 when it was saved and would issue as ¥10,000. It throws before
 * any reservation or provider call. Saving the program again confirms the amount in minor units.
 */
function requireReconciledAmounts(
  ...rows: readonly {
    readonly amountUnitScale?: AmountUnitScale;
    readonly currencyCode: string | null;
  }[]
): void {
  for (const { amountUnitScale, currencyCode } of rows) {
    if (needsAmountReconciliation(amountUnitScale, currencyCode)) {
      throw new ReviewError("command_conflict", {
        reason: "legacy_currency_amount_reconciliation_required",
        currencyCode,
      });
    }
  }
}

interface CouponInput {
  tenantId: string;
  code: string;
  rewardType: RewardType;
  rewardValue: number;
  currencyCode: string | null;
  minOrderCents: number | null;
  startsAt: Date;
  expiresAt: Date;
}

interface RevokeInput {
  tenantId: string;
  externalDiscountId: string;
}

/** Why a coupon provider cannot create the coupon a program promises. */
export type CouponIncompatibility = "coupon_provider_unavailable" | "discount_currency_mismatch";

export type CouponCompatibility =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: CouponIncompatibility;
      readonly shopCurrency?: string;
    };

const COMPATIBLE: CouponCompatibility = { ok: true };

/**
 * A coupon the provider refused before it sent any request that creates a discount. Nothing
 * exists remotely, so the reservation's create attempt is settled at once.
 */
export class CouponPreDispatchError extends ReviewError {
  constructor(
    reason: CouponIncompatibility | "coupon_expired",
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(reason === "coupon_expired" ? "command_conflict" : "invalid_command", {
      reason,
      ...detail,
    });
    this.name = "CouponPreDispatchError";
  }
}

/**
 * A create that failed, for a reason that may pass, before it sent any request that creates a
 * discount. Nothing exists remotely, so the attempt is settled, and `cause` is rethrown for the
 * caller to retry.
 */
export class CouponNotDispatchedError extends Error {
  constructor(cause: unknown) {
    super("Coupon create failed before its discount request", { cause });
    this.name = "CouponNotDispatchedError";
  }
}

/** Runs the steps a create takes before its discount request. A refusal stays a refusal. */
async function beforeDiscountRequest<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof CouponPreDispatchError) throw error;
    throw new CouponNotDispatchedError(error);
  }
}

export interface CouponProvider {
  readonly name: string;
  /** False on a provider that never creates a coupon. Absent means it can. */
  readonly available?: boolean;
  createSingleUseCoupon(input: CouponInput): Promise<{ externalDiscountId: string | null }>;
  revokeCoupon?(input: RevokeInput): Promise<void>;
  /** Whether it can create this tenant's coupons of this reward type and currency. */
  checkProgramCompatibility?(input: {
    readonly tenantId: string;
    readonly rewardType: RewardType;
    readonly currencyCode: string | null;
  }): Promise<CouponCompatibility>;
}

/** An amount off must be in the shop's currency: Shopify applies the amount in it. */
function shopCurrencyCompatibility(
  shopCurrency: unknown,
  currencyCode: string | null,
): CouponCompatibility {
  if (currencyCode !== null && shopCurrency === currencyCode) return COMPATIBLE;
  return {
    ok: false,
    reason: "discount_currency_mismatch",
    ...(typeof shopCurrency === "string" ? { shopCurrency } : {}),
  };
}

function requireShopCurrency(shopCurrency: unknown, currencyCode: string | null): void {
  const compatibility = shopCurrencyCompatibility(shopCurrency, currencyCode);
  if (!compatibility.ok) {
    throw new CouponPreDispatchError(compatibility.reason, {
      ...(compatibility.shopCurrency ? { shopCurrency: compatibility.shopCurrency } : {}),
      currencyCode,
    });
  }
}

export function createMemoryCouponProvider() {
  const issued: CouponInput[] = [];
  const revoked: RevokeInput[] = [];
  return {
    name: "memory",
    issued,
    revoked,
    async createSingleUseCoupon(input: CouponInput) {
      issued.push(input);
      return { externalDiscountId: `memory:${issued.length}` };
    },
    async revokeCoupon(input: RevokeInput) {
      revoked.push(input);
    },
  };
}

function requireUnexpiredCoupon(expiresAt: Date, clock: Clock) {
  if (expiresAt <= clock.now()) throw new CouponPreDispatchError("coupon_expired");
}

function validateShopDomain(domain: string): string {
  const match = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com)\/?$/i.exec(
    domain,
  );
  if (!match) throw new Error("Invalid Shopify shop domain");
  return match[1]!.toLowerCase();
}

export function createShopifyDiscountCouponProvider(deps: {
  shopDomain: string;
  clock?: Clock;
  accessToken: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
}): CouponProvider {
  const host = validateShopDomain(deps.shopDomain);
  const version = deps.apiVersion ?? "2026-10";
  if (!/^\d{4}-(01|04|07|10)$/.test(version) || !deps.accessToken.trim()) {
    throw new Error("Invalid Shopify configuration");
  }
  const endpoint = `https://${host}/admin/api/${version}/graphql.json`;
  async function request(query: string, variables: Record<string, unknown>) {
    const response = await (deps.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": deps.accessToken },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) throw new Error("Shopify discount request failed");
    const result: unknown = await response.json();
    if (
      !isRecord(result) ||
      (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length)) ||
      !isRecord(result.data)
    ) {
      throw new Error("Shopify discount mutation failed");
    }
    return result.data;
  }
  async function mutate(field: string, query: string, variables: Record<string, unknown>) {
    const payload = (await request(query, variables))[field];
    if (
      !isRecord(payload) ||
      !Array.isArray(payload.userErrors) ||
      payload.userErrors.length ||
      !isRecord(payload.codeDiscountNode) ||
      typeof payload.codeDiscountNode.id !== "string" ||
      !payload.codeDiscountNode.id.trim()
    ) {
      throw new Error("Shopify did not confirm discount");
    }
    return payload.codeDiscountNode.id;
  }
  const selection = "{ codeDiscountNode { id } userErrors { field message } }";
  async function shopCurrency(): Promise<unknown> {
    const { shop } = await request("query ShopCurrency { shop { currencyCode } }", {});
    return isRecord(shop) ? shop.currencyCode : undefined;
  }
  return {
    name: "shopify",
    async checkProgramCompatibility({ rewardType, currencyCode }) {
      if (rewardType !== "fixed_amount_off") return COMPATIBLE;
      return shopCurrencyCompatibility(await shopCurrency(), currencyCode);
    },
    async createSingleUseCoupon(input) {
      await beforeDiscountRequest(async () => {
        if (input.rewardType === "fixed_amount_off") {
          requireShopCurrency(await shopCurrency(), input.currencyCode);
        }
        requireUnexpiredCoupon(input.expiresAt, deps.clock ?? systemClock);
      });
      const base = {
        title: `Review thank-you ${input.code}`,
        code: input.code,
        context: { all: "ALL" },
        usageLimit: 1,
        appliesOncePerCustomer: true,
        startsAt: input.startsAt.toISOString(),
        endsAt: input.expiresAt.toISOString(),
        ...(input.minOrderCents
          ? {
              minimumRequirement: {
                subtotal: {
                  greaterThanOrEqualToSubtotal: formatMinorUnitAmount(
                    input.minOrderCents,
                    input.currencyCode,
                  ),
                },
              },
            }
          : {}),
      };
      if (input.rewardType === "free_shipping") {
        const externalDiscountId = await mutate(
          "discountCodeFreeShippingCreate",
          `mutation CreateShipping($input: DiscountCodeFreeShippingInput!) {
            discountCodeFreeShippingCreate(freeShippingCodeDiscount: $input) ${selection}
          }`,
          { input: { ...base, destination: { all: true } } },
        );
        return { externalDiscountId };
      }
      const value =
        input.rewardType === "percentage_off"
          ? { percentage: input.rewardValue / 100 }
          : {
              discountAmount: {
                amount: formatMinorUnitAmount(input.rewardValue, input.currencyCode),
                appliesOnEachItem: false,
              },
            };
      const externalDiscountId = await mutate(
        "discountCodeBasicCreate",
        `mutation CreateBasic($input: DiscountCodeBasicInput!) {
          discountCodeBasicCreate(basicCodeDiscount: $input) ${selection}
        }`,
        { input: { ...base, customerGets: { items: { all: true }, value } } },
      );
      return { externalDiscountId };
    },
    async revokeCoupon({ externalDiscountId }) {
      await mutate(
        "discountCodeDeactivate",
        `mutation Deactivate($id: ID!) { discountCodeDeactivate(id: $id) ${selection} }`,
        { id: externalDiscountId },
      );
    },
  };
}

/** Fail-closed coupon provider used in production when no live shop coupon integration exists. */
export function createUnavailableCouponProvider(): CouponProvider {
  return {
    name: "unavailable",
    available: false,
    async checkProgramCompatibility({ rewardType }) {
      return rewardType === "loyalty_points"
        ? COMPATIBLE
        : { ok: false, reason: "coupon_provider_unavailable" };
    },
    async createSingleUseCoupon() {
      throw new CouponPreDispatchError("coupon_provider_unavailable");
    },
    async revokeCoupon() {
      throw new ReviewError("invalid_command", { reason: "coupon_provider_unavailable" });
    },
  };
}

/** Tenant-session-backed Shopify Admin GraphQL discount coupon provider. */
export function createSessionShopifyCouponProvider(deps: {
  readonly resolveShopSession: ResolveShopSession;
  readonly clock?: Clock;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
}): CouponProvider {
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const selection = "{ codeDiscountNode { id } userErrors { field message } }";

  async function requireSession(tenantId: string) {
    const session = await deps.resolveShopSession(tenantId);
    if (!session) throw new CouponPreDispatchError("coupon_provider_unavailable");
    return session;
  }

  async function shopCurrency(session: Awaited<ReturnType<typeof requireSession>>) {
    const data = await postAdminGraphql<{ shop?: { currencyCode?: unknown } }>(
      fetchImpl,
      session,
      apiVersion,
      "query ShopCurrency { shop { currencyCode } }",
      {},
    );
    return data.shop?.currencyCode;
  }

  async function mutate(
    session: Awaited<ReturnType<typeof requireSession>>,
    field: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<string> {
    const data = await postAdminGraphql<Record<string, unknown>>(
      fetchImpl,
      session,
      apiVersion,
      query,
      variables,
    );
    const payload = data[field];
    if (
      !isRecord(payload) ||
      !Array.isArray(payload.userErrors) ||
      payload.userErrors.length ||
      !isRecord(payload.codeDiscountNode) ||
      typeof payload.codeDiscountNode.id !== "string" ||
      !payload.codeDiscountNode.id.trim()
    ) {
      throw new Error("Shopify did not confirm discount");
    }
    return payload.codeDiscountNode.id;
  }

  return {
    name: "shopify",
    async checkProgramCompatibility({ tenantId, rewardType, currencyCode }) {
      if (rewardType === "loyalty_points") return COMPATIBLE;
      const session = await deps.resolveShopSession(tenantId);
      if (!session) return { ok: false, reason: "coupon_provider_unavailable" };
      if (rewardType !== "fixed_amount_off") return COMPATIBLE;
      return shopCurrencyCompatibility(await shopCurrency(session), currencyCode);
    },
    async createSingleUseCoupon(input) {
      const session = await beforeDiscountRequest(async () => {
        const resolved = await requireSession(input.tenantId);
        if (input.rewardType === "fixed_amount_off") {
          requireShopCurrency(await shopCurrency(resolved), input.currencyCode);
        }
        requireUnexpiredCoupon(input.expiresAt, deps.clock ?? systemClock);
        return resolved;
      });
      const base = {
        title: `Review thank-you ${input.code}`,
        code: input.code,
        context: { all: "ALL" },
        usageLimit: 1,
        appliesOncePerCustomer: true,
        startsAt: input.startsAt.toISOString(),
        endsAt: input.expiresAt.toISOString(),
        ...(input.minOrderCents
          ? {
              minimumRequirement: {
                subtotal: {
                  greaterThanOrEqualToSubtotal: formatMinorUnitAmount(
                    input.minOrderCents,
                    input.currencyCode,
                  ),
                },
              },
            }
          : {}),
      };
      if (input.rewardType === "free_shipping") {
        const externalDiscountId = await mutate(
          session,
          "discountCodeFreeShippingCreate",
          `mutation CreateShipping($input: DiscountCodeFreeShippingInput!) {
            discountCodeFreeShippingCreate(freeShippingCodeDiscount: $input) ${selection}
          }`,
          { input: { ...base, destination: { all: true } } },
        );
        return { externalDiscountId };
      }
      const value =
        input.rewardType === "percentage_off"
          ? { percentage: input.rewardValue / 100 }
          : {
              discountAmount: {
                amount: formatMinorUnitAmount(input.rewardValue, input.currencyCode),
                appliesOnEachItem: false,
              },
            };
      const externalDiscountId = await mutate(
        session,
        "discountCodeBasicCreate",
        `mutation CreateBasic($input: DiscountCodeBasicInput!) {
          discountCodeBasicCreate(basicCodeDiscount: $input) ${selection}
        }`,
        { input: { ...base, customerGets: { items: { all: true }, value } } },
      );
      return { externalDiscountId };
    },
    async revokeCoupon({ tenantId, externalDiscountId }) {
      await mutate(
        await requireSession(tenantId),
        "discountCodeDeactivate",
        `mutation Deactivate($id: ID!) { discountCodeDeactivate(id: $id) ${selection} }`,
        { id: externalDiscountId },
      );
    },
  };
}

function requirePerson(actor: Actor) {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

export type IncentiveService = ReturnType<typeof createIncentiveService>;

/** Give the original worker time to finish. A retry must keep the original code and expiry. */
const ORDER_RETRY_DELAY_MS = 60_000;
const MAX_REVOCATION_ATTEMPTS = 10;
const MAX_OFFSET = 10_000;

function nextRevocationRetryAt(attemptsAfterFailure: number, now: Date): Date | null {
  if (attemptsAfterFailure >= MAX_REVOCATION_ATTEMPTS) return null;
  const delaySec = Math.min(60 * 2 ** (attemptsAfterFailure - 1), 86_400);
  return new Date(now.getTime() + delaySec * 1000);
}

/** The loyalty connector that can award points: enabled, and able to send the award. */
async function readyLoyaltyConnector(db: Db, keyring: Keyring | undefined, tenantId: string) {
  const connector = await getConnector(db, tenantId, "loyalty");
  if (!connector?.enabled) return null;
  const settings = connector.settings as LoyaltySettings;
  const readiness = await loyaltyConnectorReadiness(db, keyring, tenantId, settings);
  return readiness.ready ? connector : null;
}

export function createIncentiveService(deps: {
  pool: pg.Pool;
  clock: Clock;
  keyring?: Keyring;
  couponProvider?: CouponProvider;
  shadowMode?: boolean;
  shadowSinkUrl?: string;
  shadowFetch?: typeof fetch;
  shadowLog?: (line: string) => void;
  getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  onCouponIssued?: (event: {
    readonly tenantId: string;
    readonly reviewId: string;
    readonly issuanceId: string;
    readonly rewardType: RewardType;
    readonly rewardValue: number;
    readonly currencyCode: string | null;
  }) => void | Promise<void>;
}) {
  const { pool, clock, getEntitlements, onCouponIssued } = deps;
  const provider: CouponProvider = deps.shadowMode
    ? createShadowCouponProvider({
        ...(deps.shadowSinkUrl ? { sinkUrl: deps.shadowSinkUrl } : {}),
        ...(deps.shadowFetch ? { fetchImpl: deps.shadowFetch } : {}),
        ...(deps.shadowLog ? { log: deps.shadowLog } : {}),
      })
    : (deps.couponProvider ?? createMemoryCouponProvider());
  /** Per-(tenant, review) serialization tail so concurrent issuance calls never double-create remotely. */
  const reviewQueues = new Map<string, Promise<unknown>>();
  function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = reviewQueues.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch(() => {});
    reviewQueues.set(key, tail);
    void tail.then(() => {
      if (reviewQueues.get(key) === tail) reviewQueues.delete(key);
    });
    return run;
  }
  /**
   * Issues loyalty points in the caller's transaction: no coupon provider, so the issuance, the
   * FTC disclosure stamp and the queued award commit together or not at all. The award carries
   * references only; the delivery engine sends it to the merchant's loyalty platform later.
   */
  async function awardPoints(
    db: Db,
    tenantId: string,
    reviewId: string,
    review: { readonly state: string; readonly productId: string | null },
    program: IncentiveProgram,
  ): Promise<IssuedCouponResult> {
    const connector = await readyLoyaltyConnector(db, deps.keyring, tenantId);
    if (!connector) return { issued: false, reason: "loyalty_connector_missing" };
    const now = clock.now();
    await store.reserveIssuance(db, tenantId, {
      reviewId,
      rewardType: "loyalty_points",
      rewardValue: program.rewardValue,
      currencyCode: null,
      couponCode: null,
      provider: "loyalty",
      issuedAt: now,
      expiresAt: new Date(now.getTime() + program.expiresInDays * 86_400_000),
    });
    const issuance = await store.finalizeIssuance(db, tenantId, {
      reviewId,
      productId: review.productId,
      reviewState: review.state,
      externalDiscountId: null,
      disclosureKind: "points",
      now,
    });
    await enqueueDeliveries(
      db,
      tenantId,
      [
        {
          connectorId: connector.id,
          connectorKind: "loyalty",
          action: "loyalty.award",
          eventId: `loyalty.award:${issuance.id}`,
          payload: {
            issuanceId: issuance.id,
            points: issuance.rewardValue,
            productId: review.productId,
          },
          reviewId,
          questionId: null,
        },
      ],
      now,
    );
    return { issued: true, alreadyIssued: false, issuance };
  }
  async function requireAwardAccess(tenantId: string) {
    if (getEntitlements && !hasCapability(await getEntitlements(tenantId), "incentiveCoupons")) {
      throw new ReviewError("actor_not_allowed", {
        reason: "plan_entitlement_required",
        capability: "incentiveCoupons",
      });
    }
  }
  async function notifyIssued(tenantId: string, issuance: IncentiveIssuance): Promise<void> {
    if (!onCouponIssued) return;
    await Promise.resolve(
      onCouponIssued({
        tenantId,
        reviewId: issuance.reviewId,
        issuanceId: issuance.id,
        rewardType: issuance.rewardType,
        rewardValue: issuance.rewardValue,
        currencyCode: issuance.currencyCode,
      }),
    ).catch(() => {});
  }
  async function tryRevokeRemote(
    tenantId: string,
    externalDiscountId: string | null,
  ): Promise<boolean> {
    if (!externalDiscountId || !provider.revokeCoupon) return false;
    try {
      await provider.revokeCoupon({ tenantId, externalDiscountId });
      return true;
    } catch {
      return false;
    }
  }
  /** Whether the provider can create the coupon `program` promises. Points need no provider. */
  async function couponCompatibility(
    tenantId: string,
    program: Pick<IncentiveProgram, "rewardType" | "currencyCode">,
  ): Promise<CouponCompatibility> {
    if (program.rewardType === "loyalty_points") return COMPATIBLE;
    if (provider.available === false) return { ok: false, reason: "coupon_provider_unavailable" };
    return (
      (await provider.checkProgramCompatibility?.({
        tenantId,
        rewardType: program.rewardType,
        currencyCode: program.currencyCode,
      })) ?? COMPATIBLE
    );
  }
  async function revokePending(row: store.RevocationReceipt) {
    if (!row.revocationPending || row.provider !== provider.name || !provider.revokeCoupon)
      return "skipped";
    if (!(await tryRevokeRemote(row.tenantId, row.externalDiscountId))) return "failed";
    const confirmed = await withTenantTransaction(pool, row.tenantId, (db) =>
      store.markRevocationConfirmed(db, row, clock.now()),
    );
    return confirmed ? "confirmed" : "skipped";
  }
  return {
    /**
     * Whether a buyer may be promised `program` now: it is offerable, and the coupon provider can
     * create its coupon or, for points, the loyalty connector can award them. A check that cannot
     * answer counts as refusing, so no invitation, form or page promises a reward that would not
     * be given.
     */
    async canOfferProgram(tenantId: string, program: IncentiveProgram | null): Promise<boolean> {
      if (!isProgramOfferable(program)) return false;
      try {
        if (program.rewardType === "loyalty_points") {
          const connector = await withTenantTransaction(pool, tenantId, (db) =>
            readyLoyaltyConnector(db, deps.keyring, tenantId),
          );
          return connector !== null;
        }
        return (await couponCompatibility(tenantId, program)).ok;
      } catch {
        return false;
      }
    },
    /** Whether the coupon provider can create what `program` promises, as a save asks it. */
    checkProgramCompatibility: couponCompatibility,
    async getProgram(tenantId: string): Promise<IncentiveProgram> {
      const program = await withTenantTransaction(pool, tenantId, (db) =>
        store.getProgram(db, tenantId),
      );
      return (
        program ?? {
          tenantId,
          enabled: false,
          rewardType: "percentage_off",
          rewardValue: 10,
          currencyCode: null,
          minOrderCents: null,
          codePrefix: "THANKS",
          expiresInDays: 30,
          requireMedia: false,
          disclosureText: DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
          updatedAt: new Date(0),
        }
      );
    },
    async upsertProgram(tenantId: string, rawInput: unknown, actor: Actor) {
      requireLead(actor);
      const stored =
        isRecord(rawInput) && rawInput.enabled === false
          ? await withTenantTransaction(pool, tenantId, (db) => store.getRawProgram(db, tenantId))
          : null;
      // Turning off a program saved under an older, higher cap sends back its stored value.
      const program = validateIncentiveProgramInput(capStoredRewardOnDisable(rawInput, stored));
      // Turning off a legacy program with its stored amounts confirms nothing: they stay in
      // hundredths, uncapped, until the merchant saves an amount in the currency's own unit.
      const legacy =
        stored &&
        !program.enabled &&
        needsAmountReconciliation(stored.amountUnitScale, stored.currencyCode) &&
        sameMonetaryTerms(program, withinRewardCap(stored))
          ? stored
          : null;
      const saving = legacy ? withRewardValue(program, legacy.rewardValue) : program;
      // Asked before the transaction: the provider can need its own connection and the network.
      if (program.enabled) {
        const compatibility = await couponCompatibility(tenantId, program);
        if (!compatibility.ok) {
          throw new ReviewError("invalid_command", {
            reason: compatibility.reason,
            ...(compatibility.shopCurrency ? { shopCurrency: compatibility.shopCurrency } : {}),
          });
        }
      }
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        if (program.enabled) {
          const activePolicy = (await activeRequestPolicy(db, tenantId))?.config;
          const profilePolicy = (await activeProfileRevision(db, tenantId))?.profile.requestPolicy;
          const policies = [profilePolicy, activePolicy].filter(
            (p): p is NonNullable<typeof p> => p !== undefined,
          );
          if (policies.length === 0) policies.push(DEFAULT_REQUEST_POLICY);
          for (const policy of policies) {
            const emailTpl = policy.emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
            if (
              assembledEmailCopyIsRatingGated(
                emailTpl,
                policy.senderName,
                null,
                program.disclosureText,
                policy.postalAddress,
              ) ||
              (policy.sms?.messageTemplate !== undefined &&
                assembledSmsCopyIsRatingGated(
                  policy.sms.messageTemplate,
                  policy.senderName,
                  program.disclosureText,
                ))
            ) {
              throw new ReviewError("invalid_command", {
                reason: "rating_gated_incentive_forbidden",
              });
            }
          }
        }
        const saved = await store.upsertProgram(
          db,
          tenantId,
          saving,
          clock.now(),
          legacy ? { amountUnitScale: "legacy_hundredths" } : {},
        );
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return saved;
      });
    },
    async pendingReservations(tenantId: string, actor: Actor, after: string | null, limit: number) {
      requireLead(actor);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        (after !== null && !isUuid(after))
      )
        throw new ReviewError("invalid_command", { reason: "invalid_pagination" });
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertTenantActive(db, tenantId);
        return store.pendingReservations(db, tenantId, after, limit, clock.now());
      });
    },
    async listIssuances(
      tenantId: string,
      { limit = 50, offset = 0 }: { limit?: number; offset?: number },
      actor: Actor,
    ) {
      requirePerson(actor);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > MAX_OFFSET
      ) {
        throw new ReviewError("invalid_command", { reason: "invalid_pagination" });
      }
      return withTenantTransaction(pool, tenantId, (db) =>
        store.listIssuances(db, tenantId, limit, offset),
      );
    },
    async issueForReview(
      tenantId: string,
      reviewId: string,
      trigger?: IncentiveTrigger | "flow",
    ): Promise<IssuedCouponResult> {
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      return serialized(`${tenantId}\0${reviewId}`, async () => {
        await requireAwardAccess(tenantId);
        // Step 1: Durably reserve the intended coupon code before calling the external provider so
        // crashes or timeouts can retry against the exact same reservation without minting duplicates.
        const prep = await withTenantTransaction<
          | { readonly done: true; readonly result: IssuedCouponResult }
          | {
              readonly done: false;
              readonly reservation: {
                readonly programRef: string;
                readonly couponCode: string;
                readonly rewardType: RewardType;
                readonly rewardValue: number;
                readonly currencyCode: string | null;
                readonly minOrderCents: number | null;
                readonly startsAt: Date;
                readonly expiresAt: Date;
              };
            }
        >(pool, tenantId, async (db) => {
          await assertTenantActive(db, tenantId);
          const review = await store.lockReview(db, tenantId, reviewId);
          if (!review || review.state === "erased") throw new ReviewError("not_found");
          // 16 CFR 465.5: a free-product review keeps its own disclosure. A coupon would overwrite it.
          if (review.incentiveKind === "free_product") {
            return { done: true, result: { issued: false, reason: "free_product_review" } };
          }
          const program = await store.getProgram(db, tenantId);
          if (!program?.enabled) {
            return { done: true, result: { issued: false, reason: "program_disabled" } };
          }
          // Even submission and photo jobs may run after the merchant enables
          // or changes a program. Only a manual award can omit the original terms.
          if (trigger !== undefined && !matchesInvitationOffer(review.offerRef, program)) {
            return { done: true, result: { issued: false, reason: "offer_changed" } };
          }
          // Optional uploads cannot revive a refused job or mail a manually issued code.
          if (trigger === "media_attached" && !program.requireMedia)
            throw new ReviewError("invalid_command", { reason: "media_not_required" });
          const refuseSecondReward = async () => {
            if (review.orderId === null) return null;
            const status = await store.orderRewardStatus(
              db,
              tenantId,
              review.orderId,
              reviewId,
              deps.keyring,
            );
            if (status === "available") return null;
            if (status === "unknown") {
              return { done: true, result: { issued: false, reason: "order_inactive" } } as const;
            }
            await store.discloseOffer(db, tenantId, {
              reviewId,
              productId: review.productId,
              reviewState: review.state,
              disclosureKind: program.rewardType === "loyalty_points" ? "points" : "coupon",
              now: clock.now(),
            });
            return {
              done: true,
              result: { issued: false, reason: "order_already_rewarded" },
            } as const;
          };
          const existing = await store.getIssuance(db, tenantId, reviewId);
          if (existing) {
            if (existing.state === "erased") {
              return { done: true, result: { issued: false, reason: "erased" } };
            }
            if (existing.state === "revoked") throw new ReviewError("command_conflict");
            if (existing.state === "issued") {
              return {
                done: true,
                result: { issued: true, alreadyIssued: true, issuance: existing },
              };
            }
          }
          if (
            review.awardBlocked ||
            (review.offerRef !== null && !matchesInvitationOffer(review.offerRef, program))
          ) {
            return { done: true, result: { issued: false, reason: "offer_changed" } };
          }
          if (!review.orderActive)
            return { done: true, result: { issued: false, reason: "order_inactive" } };
          if (!review.passedChecks) {
            return { done: true, result: { issued: false, reason: "checks_not_passed" } };
          }
          // Existing `pending` reservation: retry remote creation with the SAME reserved code.
          if (existing?.couponCode) {
            const refused = await refuseSecondReward();
            if (refused) return refused;
            if (existing.provider !== provider.name)
              throw new ReviewError("command_conflict", { reason: "reservation_changed" });
            if (existing.externalDiscountId !== null)
              throw new ReviewError("command_conflict", { reason: "coupon_expired" });
            requireReconciledAmounts(program, existing);
            // A reservation saved under an older, higher cap (100% off, an amount off over
            // 100000) waits for a person: issuing it breaks today's cap, and lowering it breaks
            // the promise it was reserved with.
            if (existing.rewardValue > maxRewardValue(existing.rewardType))
              throw new ReviewError("command_conflict", {
                reason: "legacy_reward_cap_reconciliation_required",
              });
            // A reservation written without its minimum, such as one made before 0078, has none.
            if (existing.minOrderSnapshotted === false)
              throw new ReviewError("command_conflict", { reason: "reservation_terms_incomplete" });
            return {
              done: false,
              reservation: {
                programRef: invitationOffer(program).ref,
                couponCode: existing.couponCode,
                rewardType: existing.rewardType,
                rewardValue: existing.rewardValue,
                currencyCode: existing.currencyCode,
                minOrderCents: existing.minOrderCents ?? null,
                startsAt: existing.issuedAt,
                expiresAt: existing.expiresAt,
              },
            };
          }
          if (program.requireMedia && !(await store.hasMedia(db, tenantId, reviewId))) {
            return { done: true, result: { issued: false, reason: "media_required" } };
          }
          const refused = await refuseSecondReward();
          if (refused) return refused;
          if (program.rewardType === "loyalty_points") {
            return {
              done: true,
              result: await awardPoints(db, tenantId, reviewId, review, program),
            };
          }
          requireReconciledAmounts(program);
          const startsAt = clock.now();
          const expiresAt = new Date(startsAt.getTime() + program.expiresInDays * 86_400_000);
          const code = generateCouponCode(program.codePrefix);
          const reserved = await store.reserveIssuance(db, tenantId, {
            reviewId,
            rewardType: program.rewardType,
            rewardValue: program.rewardValue,
            currencyCode: program.currencyCode,
            amountUnitScale: program.amountUnitScale ?? "iso4217_minor",
            minOrderCents: program.minOrderCents,
            couponCode: code,
            provider: provider.name,
            issuedAt: startsAt,
            expiresAt,
          });
          return {
            done: false,
            reservation: {
              programRef: invitationOffer(program).ref,
              couponCode: reserved.couponCode ?? code,
              rewardType: reserved.rewardType,
              rewardValue: reserved.rewardValue,
              currencyCode: reserved.currencyCode,
              minOrderCents: reserved.minOrderCents ?? null,
              startsAt: reserved.issuedAt,
              expiresAt: reserved.expiresAt,
            },
          };
        });

        if (prep.done) {
          if (prep.result.issued && !prep.result.alreadyIssued) {
            await notifyIssued(tenantId, prep.result.issuance);
          }
          return prep.result;
        }

        // A reservation can wait behind other work. Recheck billing before the provider call.
        await requireAwardAccess(tenantId);
        const claim = await withTenantTransaction(pool, tenantId, async (db) => {
          const creation = await store.beginCouponCreation(
            db,
            tenantId,
            reviewId,
            prep.reservation.couponCode,
            provider.name,
          );
          if (!creation) return null;
          // Take the eligibility snapshot after any wait for the reservation lock.
          const dispatch = await store.pendingCouponForDispatch(
            db,
            tenantId,
            reviewId,
            prep.reservation.couponCode,
          );
          let reason:
            | "tenant_inactive"
            | "order_inactive"
            | "program_disabled"
            | "offer_changed"
            | "checks_not_passed"
            | undefined;
          if (dispatch) {
            if (!dispatch.active) reason = "tenant_inactive";
            else if (!dispatch.orderActive) reason = "order_inactive";
            else if (!isProgramOfferable(dispatch)) reason = "program_disabled";
            else if (!dispatch.passedChecks) reason = "checks_not_passed";
            else if (
              (trigger !== undefined && dispatch.offerRef === null) ||
              invitationOffer(dispatch).ref !== prep.reservation.programRef ||
              (dispatch.offerRef !== null && !matchesInvitationOffer(dispatch.offerRef, dispatch))
            )
              reason = "offer_changed";
          }
          if (!dispatch || reason) {
            await store.settleCouponCreation(db, tenantId, reviewId, creation.id);
            return reason ? { reason } : null;
          }
          requireUnexpiredCoupon(prep.reservation.expiresAt, clock);
          return creation;
        });
        if (!claim) {
          // Another worker may have completed this reservation while billing resolved.
          const existing = await withTenantTransaction(pool, tenantId, async (db) => {
            await assertTenantActive(db, tenantId);
            const review = await store.lockReview(db, tenantId, reviewId);
            if (!review || review.state === "erased") return null;
            return store.getIssuance(db, tenantId, reviewId);
          });
          if (existing?.state === "issued")
            return { issued: true, alreadyIssued: true, issuance: existing };
          if (!existing || existing.state === "erased") return { issued: false, reason: "erased" };
          throw new ReviewError("command_conflict", { reason: "reservation_changed" });
        }
        if ("reason" in claim) return { issued: false, reason: claim.reason };
        // A slow commit can cross the cutoff. No provider call has started.
        if (prep.reservation.expiresAt <= clock.now()) {
          await withTenantTransaction(pool, tenantId, (db) =>
            store.settleCouponCreation(db, tenantId, reviewId, claim.id),
          );
          throw new ReviewError("command_conflict", { reason: "coupon_expired" });
        }
        // Step 2: Create the single-use remote coupon outside the DB lock using the reserved code.
        let externalDiscountId: string | null;
        try {
          ({ externalDiscountId } = await provider.createSingleUseCoupon({
            tenantId,
            code: prep.reservation.couponCode,
            rewardType: prep.reservation.rewardType,
            rewardValue: prep.reservation.rewardValue,
            currencyCode: prep.reservation.currencyCode,
            minOrderCents: prep.reservation.minOrderCents,
            startsAt: prep.reservation.startsAt,
            expiresAt: prep.reservation.expiresAt,
          }));
        } catch (error) {
          // Failed before any request that creates a discount: no coupon can exist remotely.
          // Any other failure may follow a create the provider received, so it stays unresolved.
          const notSent = error instanceof CouponNotDispatchedError;
          if (notSent || error instanceof CouponPreDispatchError) {
            await withTenantTransaction(pool, tenantId, (db) =>
              store.settleCouponCreation(db, tenantId, reviewId, claim.id),
            );
          }
          throw notSent ? error.cause : error;
        }

        // Step 3: Finalize the issuance, stamp FTC disclosure, and enqueue propagation if published.
        let finalized;
        try {
          finalized = await withTenantTransaction<
            | {
                readonly outcome: "issued";
                readonly issuance: Awaited<ReturnType<typeof store.finalizeIssuance>>;
              }
            | {
                readonly outcome: "already_issued";
                readonly issuance: Awaited<ReturnType<typeof store.finalizeIssuance>>;
              }
            | {
                readonly outcome: "erased" | "tenant_inactive";
                readonly erased: store.RevocationReceipt | null;
                readonly retryScheduled: boolean;
              }
            | { readonly outcome: "coupon_expired" }
          >(pool, tenantId, async (db) => {
            // The tenant row first, as shop/redact does. A shop that ended during step 2 gets no
            // coupon: the remote one is withdrawn as for an erased review.
            const lifecycle = await lockTenantLifecycle(db, tenantId);
            const review = await store.lockReview(db, tenantId, reviewId);
            const { current, retryScheduled } = await store.settleCouponCreation(
              db,
              tenantId,
              reviewId,
              claim.id,
            );
            if (
              lifecycle !== "active" ||
              !review ||
              review.state === "erased" ||
              current?.state === "erased"
            ) {
              const issuance =
                current?.state === "erased"
                  ? current
                  : await store.eraseIssuance(db, tenantId, reviewId, clock.now());
              const erased = issuance
                ? await store.recordCouponReceipt(db, issuance, externalDiscountId)
                : null;
              return {
                outcome: lifecycle === "active" ? "erased" : "tenant_inactive",
                erased,
                retryScheduled:
                  retryScheduled && current?.externalDiscountId === erased?.externalDiscountId,
              };
            }
            if (current?.state === "issued") {
              const issuance = await store.recordCouponReceipt(db, current, externalDiscountId);
              return { outcome: "already_issued", issuance };
            }
            // A provider response or a row lock can outlast the coupon. Keep the receipt
            // without stamping a new disclosure, issuing an award or sending a message.
            const now = clock.now();
            if (
              current?.state === "pending" &&
              (current.expiresAt <= now || current.externalDiscountId !== null)
            ) {
              await store.recordCouponReceipt(db, current, externalDiscountId);
              return { outcome: "coupon_expired" };
            }
            const issuance = await store.finalizeIssuance(db, tenantId, {
              reviewId,
              productId: review.productId,
              reviewState: review.state,
              externalDiscountId,
              disclosureKind: "coupon",
              now,
            });
            return { outcome: "issued", issuance };
          });
        } catch (error) {
          await tryRevokeRemote(tenantId, externalDiscountId);
          throw error;
        }
        if (finalized.outcome === "coupon_expired")
          throw new ReviewError("command_conflict", { reason: "coupon_expired" });
        if ("erased" in finalized) {
          if (!finalized.erased) await tryRevokeRemote(tenantId, externalDiscountId);
          else if (!finalized.retryScheduled) await revokePending(finalized.erased).catch(() => {});
          return { issued: false, reason: finalized.outcome };
        }
        if (finalized.outcome === "issued") await notifyIssued(tenantId, finalized.issuance);
        return {
          issued: true,
          alreadyIssued: finalized.outcome === "already_issued",
          issuance: finalized.issuance,
        };
      });
    },
    async eraseForReview(tenantId: string, reviewId: string) {
      const erased = await withTenantTransaction(pool, tenantId, async (db) => {
        await store.lockReview(db, tenantId, reviewId);
        return store.eraseIssuance(db, tenantId, reviewId, clock.now());
      });
      if (erased) await revokePending(erased).catch(() => {});
    },
    async retryPendingRevocations(tenantId: string, limit = 50): Promise<number> {
      if (!provider.revokeCoupon) return 0;
      const pending = await withTenantTransaction(pool, tenantId, (db) =>
        store.listPendingRevocations(db, tenantId, clock.now(), provider.name, limit),
      );
      let confirmed = 0;
      for (const row of pending) {
        const result = await revokePending(row);
        if (result === "confirmed") confirmed++;
        if (result === "failed") {
          const nextAttemptAt = nextRevocationRetryAt(row.revocationAttempts + 1, clock.now());
          await withTenantTransaction(pool, tenantId, (db) =>
            store.markRevocationFailed(db, row, nextAttemptAt),
          ).catch(() => {});
        }
      }
      return confirmed;
    },
  };
}

export const WORKFLOW_ISSUE_INCENTIVE = "reviews.issue_incentive";

/**
 * What starts an automatic issuance: the review itself, its first photo or video, passing the checks
 * after it was held back, or another review of its order that waits for its unfinished reward.
 */
export type IncentiveTrigger =
  "submitted" | "media_attached" | "published" | `revised:${number}` | `order:${string}`;

export interface IncentiveAutomationDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly senderHmacSecret: string;
  readonly incentives: Pick<IncentiveService, "issueForReview">;
  readonly getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  /**
   * The tenant-guarded sender (suppression, shadow fence, `senderAdapter` check). Without one,
   * coupons are still issued and stay visible to the merchant, but no email goes out.
   */
  readonly sender?: Pick<SenderPort, "send"> & {
    readonly forCouponDispatch?: (expiresAt: Date) => Pick<SenderPort, "send">;
  };
  /** True when the transactional provider reads Archway context headers (Klaviyo). */
  readonly contextHeaders?: boolean;
  /** `DEFAULT_SENDER_DOMAIN`. Defaults to `UNCONFIGURED_SENDER_DOMAIN`. */
  readonly defaultSenderDomain?: string;
}

export interface IncentiveAutomation {
  /** Queues a durable, idempotent issuance attempt. Never throws for an ineligible review. */
  enqueue(tenantId: string, reviewId: string, trigger: IncentiveTrigger): Promise<void>;
  /**
   * Call after a review is published or edited. Queues an attempt only when that is how a held-back
   * review passed the checks.
   */
  enqueueLatePass(tenantId: string, reviewId: string): Promise<void>;
  /**
   * Runs up to `maxRuns` due issuance jobs. The automation has its own runner, so the worker drains
   * it on every tick, with or without a mail provider. Returns the number run.
   */
  processDueJobs(workerId: string, maxRuns?: number): Promise<number>;
}

type IssueStepResult =
  | { readonly issued: true; readonly issuanceId: string; readonly alreadyIssued: boolean }
  | { readonly issued: false; readonly reason: string };

type EmailStepResult =
  | { readonly emailed: true; readonly alreadyEmailed: boolean }
  | { readonly emailed: false; readonly reason: string };

function reviewErrorReason(error: ReviewError): string {
  const detail = error.detail;
  return isRecord(detail) && typeof detail.reason === "string" ? detail.reason : error.code;
}

/**
 * Issues the incentive coupon and mails it, after the review commits and outside its transaction,
 * so a slow or failing coupon provider never blocks a submission. Eligibility is the program,
 * a verified buyer, passed automatic checks and, when the program asks, a photo or video. It never
 * reads the rating, the text or a rejection (16 CFR 465.4). `issueForReview` keeps one reward per
 * order (per review without one), and the email is stamped `emailed_at` once, so repeated triggers
 * converge on one coupon and one email.
 */
export function createIncentiveAutomation(deps: IncentiveAutomationDeps): IncentiveAutomation {
  const { pool, clock, keyring, senderHmacSecret, incentives, sender } = deps;
  const runner = new PostgresWorkflowRunner({
    sql: workflowSqlClient(pool),
    now: () => clock.now(),
    leaseRenewalIntervalMs: 0,
  });

  function needsMediaAward(tenantId: string, reviewId: string) {
    return withTenantTransaction(pool, tenantId, async (db) => {
      const result = await db.query(
        `select 1 from incentive_program p
         where p.tenant_id=$1 and p.enabled and p.require_media
           and not exists (
             select 1 from incentive_issuance i where i.tenant_id=p.tenant_id and i.review_id=$2
           )`,
        [tenantId, reviewId],
      );
      return result.rowCount === 1;
    });
  }

  async function issue(
    tenantId: string,
    reviewId: string,
    trigger: IncentiveTrigger,
  ): Promise<IssueStepResult> {
    const verified = await withTenantTransaction(pool, tenantId, async (db) => {
      const { rows } = await db.query<{ verified: boolean }>(
        `select app_verification_status = 'verified_buyer' as verified
         from review where tenant_id = $1 and id = $2 and state <> 'erased'`,
        [tenantId, reviewId],
      );
      return rows[0]?.verified;
    });
    if (verified === undefined) return { issued: false, reason: "not_found" };
    if (!verified) return { issued: false, reason: "not_verified_buyer" };
    try {
      const result = await incentives.issueForReview(tenantId, reviewId, trigger);
      if (!result.issued) {
        if (result.reason === "order_already_rewarded") {
          // A provider that was down may have used up the tries of the order's one reward.
          const runAt = new Date(clock.now().getTime() + ORDER_RETRY_DELAY_MS);
          const unfinished = await withTenantTransaction(pool, tenantId, (db) =>
            store.unfinishedOrderReward(db, tenantId, reviewId, runAt),
          );
          if (unfinished) {
            await enqueue(tenantId, unfinished, `order:${reviewId}`, runAt);
          }
        }
        return { issued: false, reason: result.reason };
      }
      return {
        issued: true,
        issuanceId: result.issuance.id,
        alreadyIssued: result.alreadyIssued,
      };
    } catch (error) {
      // A plan without coupons, a store with no coupon integration (an Archway Commerce store
      // today), or a revoked issuance: record why and stop. The review is untouched.
      if (error instanceof ReviewError) return { issued: false, reason: reviewErrorReason(error) };
      throw error;
    }
  }

  async function deliver(
    tenantId: string,
    reviewId: string,
    trigger: IncentiveTrigger,
  ): Promise<EmailStepResult> {
    if (
      deps.getEntitlements &&
      !hasCapability(await deps.getEntitlements(tenantId), "incentiveCoupons")
    ) {
      return { emailed: false, reason: "plan_entitlement_required" };
    }
    const prepared = await withTenantTransaction(pool, tenantId, async (db) => {
      // Before the buyer's address is decrypted: a shop that ended after the issue step gets no
      // email.
      if ((await lockTenantLifecycle(db, tenantId)) !== "active") {
        return { reason: "tenant_inactive" } as const;
      }
      const { rows } = await db.query<{
        issuanceId: string;
        couponCode: string | null;
        rewardType: RewardType;
        rewardValue: number;
        currencyCode: string | null;
        minOrderCents: number | null;
        minOrderSnapshotted: boolean;
        expiresAt: Date;
        emailedAt: Date | null;
        offerRef: string | null;
        orderId: string | null;
        authorCustomerId: string | null;
        authorEmailHmac: string | null;
      }>(
        `select i.id as "issuanceId", i.coupon_code as "couponCode", i.reward_type as "rewardType",
           i.reward_value as "rewardValue", i.currency_code as "currencyCode",
           i.min_order_cents as "minOrderCents", i.min_order_snapshotted as "minOrderSnapshotted",
           i.expires_at as "expiresAt", i.emailed_at as "emailedAt",
           r.incentive ->> 'offerRef' as "offerRef", r.order_id as "orderId",
           r.author_customer_id as "authorCustomerId", r.author_email_hmac as "authorEmailHmac"
         from incentive_issuance i
         join review r on r.tenant_id = i.tenant_id and r.id = i.review_id
         where i.tenant_id = $1 and i.review_id = $2 and i.state = 'issued'
           and r.state <> 'erased'`,
        [tenantId, reviewId],
      );
      const issuance = rows[0];
      // Points land in the buyer's loyalty account through the connector; there is no code to mail.
      if (issuance?.rewardType === "loyalty_points") return { reason: "points_reward" } as const;
      if (!issuance?.couponCode) return { reason: "not_issued" } as const;
      if (issuance.emailedAt) return { reason: "already_emailed" } as const;
      if (issuance.offerRef === null) return { reason: "offer_changed" } as const;
      if (issuance.expiresAt <= clock.now()) return { reason: "coupon_expired" } as const;
      const order = issuance.orderId
        ? await readRequestOrder(db, tenantId, issuance.orderId)
        : undefined;
      if (
        !order ||
        order.revokedAt ||
        order.cancelledAt ||
        order.isTestOrder ||
        !order.recipientEmailEnc ||
        !order.recipientEmailEncKeyId
      ) {
        return { reason: "no_recipient" } as const;
      }
      const program = await store.getProgram(db, tenantId);
      // A workflow may resume an issue step completed before the program changed.
      if (trigger === "media_attached" && (!isProgramOfferable(program) || !program.requireMedia))
        return { reason: "media_not_required" } as const;
      if (!isProgramOfferable(program) || !matchesInvitationOffer(issuance.offerRef, program)) {
        return { reason: "offer_changed" } as const;
      }
      const toEmail = decryptTenantText(
        keyring,
        tenantId,
        "order_pii",
        order.recipientEmailEncKeyId,
        order.recipientEmailEnc,
      );
      if (!isSingleEmailAddress(toEmail)) return { reason: "no_recipient" } as const;
      const senderHash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, toEmail);
      const allKeyHmacs = [
        ...new Set([
          ...(order.emailHmac ? [order.emailHmac] : []),
          ...emailHmacsForAllKeys(keyring, tenantId, toEmail).map((entry) => entry.hmac),
        ]),
      ];
      if (
        order.customerId !== issuance.authorCustomerId ||
        !issuance.authorEmailHmac ||
        !allKeyHmacs.includes(issuance.authorEmailHmac)
      ) {
        return { reason: "no_recipient" } as const;
      }
      if (await isSuppressedInDb(db, tenantId, allKeyHmacs, order.customerId, senderHash)) {
        return { reason: "suppressed" } as const;
      }
      const policy =
        (await activeRequestPolicy(db, tenantId))?.config ??
        (await activeProfileRevision(db, tenantId))?.profile.requestPolicy ??
        DEFAULT_REQUEST_POLICY;
      const { minOrderSnapshotted, ...issued } = issuance;
      return {
        issuance: {
          ...issued,
          couponCode: issuance.couponCode,
          // The minimum reserved with the coupon. Only a reservation from before 0078 has none.
          minOrderCents: minOrderSnapshotted ? issuance.minOrderCents : program.minOrderCents,
        },
        toEmail,
        policy,
      };
    });
    if ("reason" in prepared) {
      return prepared.reason === "already_emailed"
        ? { emailed: true, alreadyEmailed: true }
        : { emailed: false, reason: prepared.reason };
    }
    if (!sender) return { emailed: false, reason: "no_mail_provider" };

    const { issuance, toEmail, policy } = prepared;
    if (issuance.expiresAt <= clock.now()) return { emailed: false, reason: "coupon_expired" };
    const storeName = policy.senderName ?? "our store";
    const email = couponEmail({ storeName, ...issuance });
    const dispatch = sender.forCouponDispatch?.(issuance.expiresAt) ?? sender;
    const result = await dispatch.send({
      idempotencyKey: `incentive:${issuance.issuanceId}:email`,
      workspaceId: tenantId,
      tenantKey: tenantId,
      stream: "transactional",
      toEmail,
      fromName: storeName,
      fromEmail: `reviews@${policy.senderDomain ?? deps.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN}`,
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(deps.contextHeaders
        ? { headers: archwayContextHeaders("coupon_issued", email.properties) }
        : {}),
      metadata: { sourceApp: "reviews" },
    });
    if (!result.ok || (result.status !== "sent" && result.status !== "queued")) {
      if ("couponExpired" in result && result.couponExpired === true)
        return { emailed: false, reason: "coupon_expired" };
      return { emailed: false, reason: result.suppressReason ?? result.status };
    }
    await withTenantTransaction(pool, tenantId, async (db) => {
      // The tenant row first, as shop/redact does. A redacting shop's issuance is being deleted.
      if ((await lockTenantState(db, tenantId)) === "redacting") return;
      await db.query(
        `update incentive_issuance set emailed_at = $3
         where tenant_id = $1 and review_id = $2 and emailed_at is null`,
        [tenantId, reviewId, clock.now()],
      );
    });
    return { emailed: true, alreadyEmailed: false };
  }

  runner.register<{ tenantId: string; reviewId: string; trigger: IncentiveTrigger }>(
    WORKFLOW_ISSUE_INCENTIVE,
    async ({ tenantId, reviewId, trigger = "submitted" }, ctx) => {
      // A queued job with no trigger must never become a manual award.
      // Remember admission across provider retries, including a pending
      // reservation created by this same workflow on its first attempt.
      if (
        trigger === "media_attached" &&
        !(await ctx.step("mediaAdmission", () => needsMediaAward(tenantId, reviewId)))
      ) {
        return { issued: false, reason: "media_award_not_needed" };
      }
      const issued = await ctx.step("issue", () => issue(tenantId, reviewId, trigger));
      if (!issued.issued) return issued;
      const emailed = await ctx.step("email", () => deliver(tenantId, reviewId, trigger), {
        sideEffect: true,
      });
      return { ...issued, ...emailed };
    },
  );

  async function enqueue(
    tenantId: string,
    reviewId: string,
    trigger: IncentiveTrigger,
    runAt = clock.now(),
  ) {
    if (!isUuid(tenantId) || !isUuid(reviewId)) return;
    if (trigger === "media_attached" && !(await needsMediaAward(tenantId, reviewId))) return;
    await runner.start({
      workspaceId: tenantId,
      workflowName: WORKFLOW_ISSUE_INCENTIVE,
      idempotencyKey: `incentive:${reviewId}:${trigger}`,
      input: { tenantId, reviewId, trigger },
      runAt,
    });
  }

  return {
    enqueue,

    async enqueueLatePass(tenantId, reviewId) {
      if (!isUuid(tenantId) || !isUuid(reviewId)) return;
      const trigger = await withTenantTransaction(pool, tenantId, (db) =>
        store.latePass(db, tenantId, reviewId, clock.now()),
      );
      if (trigger) await enqueue(tenantId, reviewId, trigger);
    },

    async processDueJobs(workerId, maxRuns = 50) {
      await runner.reclaimExpiredLeases();
      let processed = 0;
      while (processed < maxRuns && (await runner.claimAndProcessOne(workerId))) processed++;
      return processed;
    },
  };
}
