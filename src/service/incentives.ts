import { deriveWorkspaceEmailHmac, type SenderPort } from "@archwayai/sender-port";
import { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { hasCapability, type TenantEntitlements } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { couponEmail } from "../domain/incentive-program.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  generateCouponCode,
  validateIncentiveProgramInput,
  type IncentiveIssuance,
  type IncentiveProgram,
  type IssuedCouponResult,
  type RewardType,
} from "../domain/incentives.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { DEFAULT_REQUEST_POLICY } from "../domain/reviews-profile.ts";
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
import { createShadowCouponProvider } from "./shadow-fence.ts";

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

export interface CouponProvider {
  readonly name: string;
  createSingleUseCoupon(input: CouponInput): Promise<{ externalDiscountId: string | null }>;
  revokeCoupon?(input: RevokeInput): Promise<void>;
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

function validateShopDomain(domain: string): string {
  const match = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com)\/?$/i.exec(
    domain,
  );
  if (!match) throw new Error("Invalid Shopify shop domain");
  return match[1]!.toLowerCase();
}

export function createShopifyDiscountCouponProvider(deps: {
  shopDomain: string;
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
  return {
    name: "shopify",
    async createSingleUseCoupon(input) {
      if (input.rewardType === "fixed_amount_off") {
        const { shop } = await request("query ShopCurrency { shop { currencyCode } }", {});
        if (!input.currencyCode || !isRecord(shop) || shop.currencyCode !== input.currencyCode) {
          throw new Error("Discount currency must match the shop currency");
        }
      }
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
                subtotal: { greaterThanOrEqualToSubtotal: (input.minOrderCents / 100).toFixed(2) },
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
                amount: (input.rewardValue / 100).toFixed(2),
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
    async createSingleUseCoupon() {
      throw new ReviewError("invalid_command", { reason: "coupon_provider_unavailable" });
    },
    async revokeCoupon() {
      throw new ReviewError("invalid_command", { reason: "coupon_provider_unavailable" });
    },
  };
}

/** Tenant-session-backed Shopify Admin GraphQL discount coupon provider. */
export function createSessionShopifyCouponProvider(deps: {
  readonly resolveShopSession: ResolveShopSession;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
}): CouponProvider {
  const apiVersion = deps.apiVersion ?? DEFAULT_ADMIN_API_VERSION;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const selection = "{ codeDiscountNode { id } userErrors { field message } }";

  async function requireSession(tenantId: string) {
    const session = await deps.resolveShopSession(tenantId);
    if (!session) {
      throw new ReviewError("invalid_command", { reason: "coupon_provider_unavailable" });
    }
    return session;
  }

  async function mutate(
    tenantId: string,
    field: string,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<string> {
    const session = await requireSession(tenantId);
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
    async createSingleUseCoupon(input) {
      if (input.rewardType === "fixed_amount_off") {
        const session = await requireSession(input.tenantId);
        const data = await postAdminGraphql<{ shop?: { currencyCode?: string } }>(
          fetchImpl,
          session,
          apiVersion,
          "query ShopCurrency { shop { currencyCode } }",
          {},
        );
        if (!input.currencyCode || data.shop?.currencyCode !== input.currencyCode) {
          throw new Error("Discount currency must match the shop currency");
        }
      }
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
                subtotal: { greaterThanOrEqualToSubtotal: (input.minOrderCents / 100).toFixed(2) },
              },
            }
          : {}),
      };
      if (input.rewardType === "free_shipping") {
        const externalDiscountId = await mutate(
          input.tenantId,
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
                amount: (input.rewardValue / 100).toFixed(2),
                appliesOnEachItem: false,
              },
            };
      const externalDiscountId = await mutate(
        input.tenantId,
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
        tenantId,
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

/** No call that uses a reserved code is still running by then: the provider's stop after 10 seconds. */
const STALE_RESERVATION_MS = 60_000;
const MAX_REVOCATION_ATTEMPTS = 10;
const MAX_OFFSET = 10_000;

function nextRevocationRetryAt(attemptsAfterFailure: number, now: Date): Date | null {
  if (attemptsAfterFailure >= MAX_REVOCATION_ATTEMPTS) return null;
  const delaySec = Math.min(60 * 2 ** (attemptsAfterFailure - 1), 86_400);
  return new Date(now.getTime() + delaySec * 1000);
}

export function createIncentiveService(deps: {
  pool: pg.Pool;
  clock: Clock;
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
    const connector = await getConnector(db, tenantId, "loyalty");
    if (!connector?.enabled || !connector.hasCredential) {
      return { issued: false, reason: "loyalty_connector_missing" };
    }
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
    if (!externalDiscountId || !provider.revokeCoupon) return true;
    try {
      await provider.revokeCoupon({ tenantId, externalDiscountId });
      return true;
    } catch {
      return false;
    }
  }
  return {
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
      const program = validateIncentiveProgramInput(rawInput);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantConfig(db, tenantId);
        await assertTenantActive(db, tenantId);
        const saved = await store.upsertProgram(db, tenantId, program, clock.now());
        await assertTenantConfigWithinLimitsInTx(db, tenantId, { errorCode: "invalid_command" });
        return saved;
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
    async issueForReview(tenantId: string, reviewId: string): Promise<IssuedCouponResult> {
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      if (getEntitlements) {
        const entitlements = await getEntitlements(tenantId);
        if (!hasCapability(entitlements, "incentiveCoupons")) {
          throw new ReviewError("actor_not_allowed", {
            reason: "plan_entitlement_required",
            capability: "incentiveCoupons",
          });
        }
      }
      return serialized(`${tenantId}\0${reviewId}`, async () => {
        // Step 1: Durably reserve the intended coupon code before calling the external provider so
        // crashes or timeouts can retry against the exact same reservation without minting duplicates.
        const prep = await withTenantTransaction<
          | { readonly done: true; readonly result: IssuedCouponResult }
          | {
              readonly done: false;
              readonly reservation: {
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
          const refuseSecondReward = async () => {
            if (
              !review.orderId ||
              !(await store.orderHasReward(db, tenantId, review.orderId, reviewId))
            ) {
              return null;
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
            // Existing `pending` reservation: retry remote creation with the SAME reserved code while
            // another call may still be making it. After that the provider may hold the code although
            // its answer was lost, and it makes a code only once. Nobody has seen the old code.
            if (existing.couponCode) {
              const refused = await refuseSecondReward();
              if (refused) return refused;
              const now = clock.now();
              const stale = now.getTime() - existing.issuedAt.getTime() >= STALE_RESERVATION_MS;
              return {
                done: false,
                reservation: {
                  couponCode: stale ? generateCouponCode(program.codePrefix) : existing.couponCode,
                  rewardType: existing.rewardType,
                  rewardValue: existing.rewardValue,
                  currencyCode: existing.currencyCode,
                  minOrderCents: program.minOrderCents,
                  startsAt: stale ? now : existing.issuedAt,
                  expiresAt: stale
                    ? new Date(now.getTime() + program.expiresInDays * 86_400_000)
                    : existing.expiresAt,
                },
              };
            }
          }
          if (!(await store.passedChecks(db, tenantId, reviewId))) {
            return { done: true, result: { issued: false, reason: "checks_not_passed" } };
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
          const startsAt = clock.now();
          const expiresAt = new Date(startsAt.getTime() + program.expiresInDays * 86_400_000);
          const code = generateCouponCode(program.codePrefix);
          const reserved = await store.reserveIssuance(db, tenantId, {
            reviewId,
            rewardType: program.rewardType,
            rewardValue: program.rewardValue,
            currencyCode: program.currencyCode,
            couponCode: code,
            provider: provider.name,
            issuedAt: startsAt,
            expiresAt,
          });
          return {
            done: false,
            reservation: {
              couponCode: reserved.couponCode ?? code,
              rewardType: reserved.rewardType,
              rewardValue: reserved.rewardValue,
              currencyCode: reserved.currencyCode,
              minOrderCents: program.minOrderCents,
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

        // Step 2: Create the single-use remote coupon outside the DB lock using the reserved code.
        const { externalDiscountId } = await provider.createSingleUseCoupon({
          tenantId,
          code: prep.reservation.couponCode,
          rewardType: prep.reservation.rewardType,
          rewardValue: prep.reservation.rewardValue,
          currencyCode: prep.reservation.currencyCode,
          minOrderCents: prep.reservation.minOrderCents,
          startsAt: prep.reservation.startsAt,
          expiresAt: prep.reservation.expiresAt,
        });

        // Step 3: Finalize the issuance, stamp FTC disclosure, and enqueue propagation if published.
        try {
          const finalized = await withTenantTransaction<
            | {
                readonly outcome: "issued";
                readonly issuance: Awaited<ReturnType<typeof store.finalizeIssuance>>;
              }
            | {
                readonly outcome: "already_issued";
                readonly issuance: Awaited<ReturnType<typeof store.finalizeIssuance>>;
              }
            | { readonly outcome: "erased" }
            | { readonly outcome: "tenant_inactive" }
          >(pool, tenantId, async (db) => {
            // The tenant row first, as shop/redact does. A shop that ended during step 2 gets no
            // coupon: the remote one is withdrawn as for an erased review.
            const lifecycle = await lockTenantLifecycle(db, tenantId);
            const review = await store.lockReview(db, tenantId, reviewId);
            const current = await store.getIssuance(db, tenantId, reviewId);
            if (
              lifecycle !== "active" ||
              !review ||
              review.state === "erased" ||
              current?.state === "erased"
            ) {
              await store.markErasedWithPendingRevocation(
                db,
                tenantId,
                reviewId,
                externalDiscountId,
                clock.now(),
              );
              return lifecycle === "active"
                ? { outcome: "erased" }
                : { outcome: "tenant_inactive" };
            }
            if (current?.state === "issued") {
              return { outcome: "already_issued", issuance: current };
            }
            const issuance = await store.finalizeIssuance(db, tenantId, {
              reviewId,
              productId: review.productId,
              reviewState: review.state,
              externalDiscountId,
              made: prep.reservation,
              disclosureKind: "coupon",
              now: clock.now(),
            });
            return { outcome: "issued", issuance };
          });

          if (finalized.outcome === "erased" || finalized.outcome === "tenant_inactive") {
            if (await tryRevokeRemote(tenantId, externalDiscountId)) {
              await withTenantTransaction(pool, tenantId, (db) =>
                store.markRevocationConfirmed(db, tenantId, reviewId, clock.now()),
              ).catch(() => {});
            }
            return { issued: false, reason: finalized.outcome };
          }
          if (finalized.outcome === "issued") await notifyIssued(tenantId, finalized.issuance);
          // Another process finished first with its own code, so nobody will ever see this one.
          else if (finalized.issuance.couponCode !== prep.reservation.couponCode) {
            await tryRevokeRemote(tenantId, externalDiscountId);
          }
          return {
            issued: true,
            alreadyIssued: finalized.outcome === "already_issued",
            issuance: finalized.issuance,
          };
        } catch (error) {
          await tryRevokeRemote(tenantId, externalDiscountId);
          throw error;
        }
      });
    },
    async eraseForReview(tenantId: string, reviewId: string) {
      const erased = await withTenantTransaction(pool, tenantId, async (db) => {
        await store.lockReview(db, tenantId, reviewId);
        return store.eraseIssuance(db, tenantId, reviewId, clock.now());
      });
      if (
        erased?.revocationPending &&
        erased.externalDiscountId &&
        erased.provider === provider.name
      ) {
        if (await tryRevokeRemote(tenantId, erased.externalDiscountId)) {
          await withTenantTransaction(pool, tenantId, (db) =>
            store.markRevocationConfirmed(db, tenantId, reviewId, clock.now()),
          ).catch(() => {});
        }
      }
    },
    async retryPendingRevocations(tenantId: string, limit = 50): Promise<number> {
      const now = clock.now();
      const pending = await withTenantTransaction(pool, tenantId, (db) =>
        store.listPendingRevocations(db, tenantId, now, limit),
      );
      let confirmed = 0;
      for (const row of pending) {
        if (row.provider !== provider.name || !row.externalDiscountId) continue;
        if (await tryRevokeRemote(tenantId, row.externalDiscountId)) {
          await withTenantTransaction(pool, tenantId, (db) =>
            store.markRevocationConfirmed(db, tenantId, row.reviewId, clock.now()),
          );
          confirmed++;
        } else {
          const nextAttemptAt = nextRevocationRetryAt(row.revocationAttempts + 1, clock.now());
          await withTenantTransaction(pool, tenantId, (db) =>
            store.markRevocationFailed(db, tenantId, row.reviewId, nextAttemptAt),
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
  /**
   * The tenant-guarded sender (suppression, shadow fence, `senderAdapter` check). Without one,
   * coupons are still issued and stay visible to the merchant, but no email goes out.
   */
  readonly sender?: Pick<SenderPort, "send">;
  /** True when the transactional provider reads Archway context headers (Klaviyo). */
  readonly contextHeaders?: boolean;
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

  async function issue(tenantId: string, reviewId: string): Promise<IssueStepResult> {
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
      const result = await incentives.issueForReview(tenantId, reviewId);
      if (!result.issued) {
        if (result.reason === "order_already_rewarded") {
          // A provider that was down may have used up the tries of the order's one reward.
          const unfinished = await withTenantTransaction(pool, tenantId, (db) =>
            store.unfinishedOrderReward(db, tenantId, reviewId),
          );
          if (unfinished) {
            const runAt = new Date(clock.now().getTime() + STALE_RESERVATION_MS);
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

  async function deliver(tenantId: string, reviewId: string): Promise<EmailStepResult> {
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
        expiresAt: Date;
        emailedAt: Date | null;
        minOrderCents: number | null;
        orderId: string | null;
      }>(
        `select i.id as "issuanceId", i.coupon_code as "couponCode", i.reward_type as "rewardType",
           i.reward_value as "rewardValue", i.currency_code as "currencyCode",
           i.expires_at as "expiresAt", i.emailed_at as "emailedAt",
           p.min_order_cents as "minOrderCents", r.order_id as "orderId"
         from incentive_issuance i
         join review r on r.tenant_id = i.tenant_id and r.id = i.review_id
         left join incentive_program p on p.tenant_id = i.tenant_id
         where i.tenant_id = $1 and i.review_id = $2 and i.state = 'issued'
           and r.state <> 'erased'`,
        [tenantId, reviewId],
      );
      const issuance = rows[0];
      // Points land in the buyer's loyalty account through the connector; there is no code to mail.
      if (issuance?.rewardType === "loyalty_points") return { reason: "points_reward" } as const;
      if (!issuance?.couponCode) return { reason: "not_issued" } as const;
      if (issuance.emailedAt) return { reason: "already_emailed" } as const;
      const order = issuance.orderId
        ? await readRequestOrder(db, tenantId, issuance.orderId)
        : undefined;
      if (!order || order.revokedAt || !order.recipientEmailEnc || !order.recipientEmailEncKeyId) {
        return { reason: "no_recipient" } as const;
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
      if (await isSuppressedInDb(db, tenantId, allKeyHmacs, order.customerId, senderHash)) {
        return { reason: "suppressed" } as const;
      }
      const policy =
        (await activeRequestPolicy(db, tenantId))?.config ??
        (await activeProfileRevision(db, tenantId))?.profile.requestPolicy ??
        DEFAULT_REQUEST_POLICY;
      return { issuance: { ...issuance, couponCode: issuance.couponCode }, toEmail, policy };
    });
    if ("reason" in prepared) {
      return prepared.reason === "already_emailed"
        ? { emailed: true, alreadyEmailed: true }
        : { emailed: false, reason: prepared.reason };
    }
    if (!sender) return { emailed: false, reason: "no_mail_provider" };

    const { issuance, toEmail, policy } = prepared;
    const storeName = policy.senderName ?? "our store";
    const email = couponEmail({ storeName, ...issuance });
    const result = await sender.send({
      idempotencyKey: `incentive:${issuance.issuanceId}:email`,
      workspaceId: tenantId,
      tenantKey: tenantId,
      stream: "transactional",
      toEmail,
      fromName: storeName,
      fromEmail: `reviews@${policy.senderDomain ?? "reviews.archwayai.com"}`,
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(deps.contextHeaders
        ? { headers: archwayContextHeaders("coupon_issued", email.properties) }
        : {}),
      metadata: { sourceApp: "reviews" },
    });
    if (!result.ok || (result.status !== "sent" && result.status !== "queued")) {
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
    async ({ tenantId, reviewId }, ctx) => {
      const issued = await ctx.step("issue", () => issue(tenantId, reviewId));
      if (!issued.issued) return issued;
      const emailed = await ctx.step("email", () => deliver(tenantId, reviewId), {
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
        store.latePass(db, tenantId, reviewId),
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
