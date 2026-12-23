import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { hasCapability, type TenantEntitlements } from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  DEFAULT_INCENTIVE_DISCLOSURE_TEXT,
  generateCouponCode,
  validateIncentiveProgramInput,
  type IncentiveProgram,
  type IssuedCouponResult,
  type RewardType,
} from "../domain/incentives.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { lockTenantConfig } from "../store/config-v1.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";
import * as store from "../store/incentives.ts";
import { assertTenantConfigWithinLimitsInTx } from "./config-limits.ts";
import {
  DEFAULT_ADMIN_API_VERSION,
  postAdminGraphql,
  type ResolveShopSession,
} from "./host-rating-adapters.ts";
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
          const program = await store.getProgram(db, tenantId);
          if (!program?.enabled) {
            return { done: true, result: { issued: false, reason: "program_disabled" } };
          }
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
            // Existing `pending` reservation: retry remote creation with the SAME reserved code.
            if (existing.couponCode) {
              return {
                done: false,
                reservation: {
                  couponCode: existing.couponCode,
                  rewardType: existing.rewardType,
                  rewardValue: existing.rewardValue,
                  currencyCode: existing.currencyCode,
                  minOrderCents: program.minOrderCents,
                  startsAt: existing.issuedAt,
                  expiresAt: existing.expiresAt,
                },
              };
            }
          }
          if (program.requireMedia && !(await store.hasMedia(db, tenantId, reviewId))) {
            return { done: true, result: { issued: false, reason: "media_required" } };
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

        if (prep.done) return prep.result;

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
          >(pool, tenantId, async (db) => {
            const review = await store.lockReview(db, tenantId, reviewId);
            const current = await store.getIssuance(db, tenantId, reviewId);
            if (!review || review.state === "erased" || current?.state === "erased") {
              await store.markErasedWithPendingRevocation(
                db,
                tenantId,
                reviewId,
                externalDiscountId,
                clock.now(),
              );
              return { outcome: "erased" };
            }
            if (current?.state === "issued") {
              return { outcome: "already_issued", issuance: current };
            }
            const issuance = await store.finalizeIssuance(db, tenantId, {
              reviewId,
              productId: review.productId,
              reviewState: review.state,
              externalDiscountId,
              now: clock.now(),
            });
            return { outcome: "issued", issuance };
          });

          if (finalized.outcome === "erased") {
            if (await tryRevokeRemote(tenantId, externalDiscountId)) {
              await withTenantTransaction(pool, tenantId, (db) =>
                store.markRevocationConfirmed(db, tenantId, reviewId, clock.now()),
              ).catch(() => {});
            }
            return { issued: false, reason: "erased" };
          }
          if (finalized.outcome === "issued" && onCouponIssued) {
            await Promise.resolve(
              onCouponIssued({
                tenantId,
                reviewId,
                issuanceId: finalized.issuance.id,
                rewardType: finalized.issuance.rewardType,
                rewardValue: finalized.issuance.rewardValue,
                currencyCode: finalized.issuance.currencyCode,
              }),
            ).catch(() => {});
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
