import type pg from "pg";
import type { Actor } from "../domain/actor.ts";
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
import { withTenantTransaction } from "../store/db.ts";
import * as store from "../store/incentives.ts";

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

function requirePerson(actor: Actor) {
  if (actor.kind !== "person") throw new ReviewError("actor_not_allowed");
}

export type IncentiveService = ReturnType<typeof createIncentiveService>;

export function createIncentiveService(deps: {
  pool: pg.Pool;
  clock: Clock;
  couponProvider?: CouponProvider;
}) {
  const { pool, clock, couponProvider: provider = createMemoryCouponProvider() } = deps;
  async function revokeBestEffort(tenantId: string, externalDiscountId: string | null) {
    if (!externalDiscountId) return;
    try {
      await provider.revokeCoupon?.({ tenantId, externalDiscountId });
    } catch {
      // Preserve the original database error or already committed erasure.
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
      requirePerson(actor);
      const program = validateIncentiveProgramInput(rawInput);
      return withTenantTransaction(pool, tenantId, (db) =>
        store.upsertProgram(db, tenantId, program, clock.now()),
      );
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
        offset < 0
      ) {
        throw new ReviewError("invalid_command", { reason: "invalid_pagination" });
      }
      return withTenantTransaction(pool, tenantId, (db) =>
        store.listIssuances(db, tenantId, limit, offset),
      );
    },
    async issueForReview(tenantId: string, reviewId: string): Promise<IssuedCouponResult> {
      if (!isUuid(reviewId)) throw new ReviewError("not_found");
      return withTenantTransaction<IssuedCouponResult>(pool, tenantId, async (db) => {
        const review = await store.lockReview(db, tenantId, reviewId);
        if (!review || review.state === "erased") throw new ReviewError("not_found");
        const program = await store.getProgram(db, tenantId);
        if (!program?.enabled) return { issued: false, reason: "program_disabled" };
        const existing = await store.getIssuance(db, tenantId, reviewId);
        if (existing) {
          if (existing.state === "erased") return { issued: false, reason: "erased" };
          if (existing.state === "revoked") throw new ReviewError("command_conflict");
          return { issued: true, alreadyIssued: true, issuance: existing };
        }
        if (program.requireMedia && !(await store.hasMedia(db, tenantId, reviewId))) {
          return { issued: false, reason: "media_required" };
        }
        const { rewardType, rewardValue, currencyCode, minOrderCents } = program;
        const code = generateCouponCode(program.codePrefix);
        const startsAt = clock.now();
        const expiresAt = new Date(startsAt.getTime() + program.expiresInDays * 86_400_000);
        const { externalDiscountId } = await provider.createSingleUseCoupon({
          tenantId,
          code,
          rewardType,
          rewardValue,
          currencyCode,
          minOrderCents,
          startsAt,
          expiresAt,
        });
        try {
          const issuance = await store.insertIssuance(db, tenantId, {
            reviewId,
            rewardType,
            rewardValue,
            currencyCode,
            couponCode: code,
            externalDiscountId,
            provider: provider.name,
            issuedAt: startsAt,
            expiresAt,
          });
          return { issued: true, alreadyIssued: false, issuance };
        } catch (error) {
          await revokeBestEffort(tenantId, externalDiscountId);
          throw error;
        }
      });
    },
    async eraseForReview(tenantId: string, reviewId: string) {
      const erased = await withTenantTransaction(pool, tenantId, async (db) => {
        await store.lockReview(db, tenantId, reviewId);
        return store.eraseIssuance(db, tenantId, reviewId, clock.now());
      });
      if (erased?.provider === provider.name)
        await revokeBestEffort(tenantId, erased.externalDiscountId);
    },
  };
}
