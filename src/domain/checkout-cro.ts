import { createHmac, timingSafeEqual } from "node:crypto";
import { isSafeKey } from "./content.ts";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import {
  CHECKOUT_BLOCK_SLOTS,
  type BuiltinTrustIcon,
  type CheckoutBlockSlot,
  type CheckoutCroBlockSpec,
  type HexColor,
  type RatingBannerBlockSpec,
} from "./reviews-profile.ts";

export interface CheckoutBlockExperimentMeta {
  readonly experimentId: string;
  readonly variantKey: string;
  readonly sourceApp: "archway-reviews";
}

export interface RenderedRatingBannerBlock {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly type: "rating_banner";
  readonly score: string;
  readonly maxStars: 5;
  readonly starStyle: "trustpilot" | "stars";
  readonly starColor: HexColor;
  readonly label: string;
  readonly backgroundColor: HexColor;
  readonly backgroundEndColor?: HexColor;
  readonly borderColor?: HexColor;
  readonly textColor?: HexColor;
  readonly experiment?: CheckoutBlockExperimentMeta;
}

export interface RenderedTrustGridBlock {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly type: "trust_grid";
  readonly columns: 1 | 2;
  readonly items: readonly {
    readonly icon: BuiltinTrustIcon | { readonly url: string; readonly alt: string };
    readonly title: string;
    readonly subtitle: string;
  }[];
  readonly experiment?: CheckoutBlockExperimentMeta;
}

export interface RenderedQuoteCardBlock {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly type: "quote_card";
  readonly heading?: string;
  readonly quote: string;
  readonly rating: number;
  readonly authorName: string;
  readonly verifiedBuyer: boolean;
  readonly incentiveDisclosed: boolean;
  readonly insiderLabel: string | null;
  readonly matchedProductId: string | null;
  readonly reviewId: string;
  readonly backgroundColor?: HexColor;
  readonly borderColor?: HexColor;
  readonly textColor?: HexColor;
  readonly experiment?: CheckoutBlockExperimentMeta;
}

export interface RenderedCalloutBannerBlock {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly type: "callout_banner";
  readonly tone: "info" | "success" | "warning" | "neutral";
  readonly title: string;
  readonly body: string;
  readonly experiment?: CheckoutBlockExperimentMeta;
}

export interface RenderedControlHoldoutBlock {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly type: "control_holdout";
  readonly experiment?: CheckoutBlockExperimentMeta;
}

export type RenderedCheckoutBlock =
  | RenderedRatingBannerBlock
  | RenderedTrustGridBlock
  | RenderedQuoteCardBlock
  | RenderedCalloutBannerBlock
  | RenderedControlHoldoutBlock;

export interface CheckoutCartLine {
  readonly productId: string;
  readonly variantId?: string;
  readonly quantity: number;
}

export interface CheckoutBlockRenderRequest {
  readonly slot: CheckoutBlockSlot;
  readonly cartToken: string;
  readonly clientId?: string;
  readonly cartLines: readonly CheckoutCartLine[];
  readonly subtotal: number;
  readonly currencyCode: string;
  readonly countryCode?: string;
}

export interface StoreSummarySnapshot {
  readonly publishedCount: number;
  readonly verifiedCount: number;
  readonly averageRating: number | null;
  readonly verifiedAverageRating: number | null;
}

export interface QuoteCandidate {
  readonly reviewId: string;
  readonly productId: string | null;
  readonly rating: number;
  readonly body: string;
  readonly authorName: string | null;
  readonly verifiedBuyer: boolean;
  readonly incentiveDisclosed: boolean;
  readonly affiliation: "none" | "employee" | "affiliated";
}

export interface CanonicalCroEvent {
  readonly protocol_version: "archway.event.v1";
  readonly event_id: string;
  readonly tenant_id: string;
  readonly type: "track";
  readonly event_name: "checkout_block_viewed" | "checkout_experiment_converted";
  readonly occurred_at: string;
  readonly source: "server";
  readonly identity: {
    readonly instance_id: null;
    readonly session_id: string | null;
    readonly user_id: null;
  };
  readonly properties: Record<string, unknown>;
}

const INSIDER_LABELS = {
  employee: "Employee of this brand",
  affiliated: "Affiliated with this brand",
} as const;

function checkoutDigest(rawBody: string | Uint8Array, secret: string, timestamp?: string | number) {
  const mac = createHmac("sha256", secret);
  if (timestamp !== undefined) mac.update(`${timestamp}.`);
  return mac.update(rawBody).digest();
}

/** Signs raw request bytes using Commerce's `X-Archway-Signature` (`v1=<hex>`) format. */
export function signCheckoutBlockPayload(
  rawBody: string | Uint8Array,
  secret: string,
  timestamp?: string | number,
): string {
  const hex = checkoutDigest(rawBody, secret, timestamp).toString("hex");
  return `v1=${hex}`;
}

/** Verifies `X-Archway-Signature: v1=<hex>` in constant time. Fails closed on any mismatch. */
export function verifyCheckoutBlockSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
  timestamp?: string | number,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("v1=")) return false;
  const providedHex = signatureHeader.slice(3);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expected = checkoutDigest(rawBody, secret, timestamp);
  const provided = Buffer.from(providedHex, "hex");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export function assertCheckoutExperimentInputs(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): void {
  for (const value of [tenantSecret, tenantId, experimentId, subjectToken]) {
    if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
      throw new ReviewError("invalid_command", {
        reason: "empty or NUL-containing experiment input",
      });
    }
  }
}

function checkoutExperimentDigest(
  purpose: "bucket" | "exposure",
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): Buffer {
  assertCheckoutExperimentInputs(tenantSecret, tenantId, experimentId, subjectToken);
  return createHmac("sha256", tenantSecret)
    .update(`${purpose}\0${tenantId}\0${experimentId}\0${subjectToken}`, "utf8")
    .digest();
}

export function computeCheckoutBucket(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): number {
  const digest = checkoutExperimentDigest(
    "bucket",
    tenantSecret,
    tenantId,
    experimentId,
    subjectToken,
  );
  return Number(digest.readBigUInt64BE(0) % 100n);
}

export function computeCheckoutExposureHash(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  subjectToken: string,
): string {
  return checkoutExperimentDigest(
    "exposure",
    tenantSecret,
    tenantId,
    experimentId,
    subjectToken,
  ).toString("hex");
}

export function assignExperimentVariant<
  T extends { readonly variantKey: string; readonly weight: number },
>(
  tenantSecret: string,
  tenantId: string,
  experimentId: string,
  cartToken: string,
  variants: readonly T[],
  kernel: { readonly computeBucket: typeof computeCheckoutBucket } = {
    computeBucket: computeCheckoutBucket,
  },
): string {
  if (variants.length === 0) {
    throw new ReviewError("profile_invalid", { issues: ["experiment has no variants"] });
  }
  const bucket = kernel.computeBucket(tenantSecret, tenantId, experimentId, cartToken);
  let cumulative = 0;
  for (const variant of variants) {
    cumulative += variant.weight;
    if (bucket < cumulative) return variant.variantKey;
  }
  return variants.at(-1)!.variantKey;
}

export function formatReviewCount(
  count: number,
  format: RatingBannerBlockSpec["countFormat"],
  floorStep = 1000,
): string {
  const safeCount = Math.max(0, Math.floor(count));
  if (format === "rounded_floor_plus" && floorStep > 0 && safeCount >= floorStep) {
    const floored = Math.floor(safeCount / floorStep) * floorStep;
    return `${floored.toLocaleString("en-US")}+`;
  }
  return safeCount.toLocaleString("en-US");
}

export function truncateQuote(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  const sliced = collapsed.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxChars * 0.6) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[.,;:!?\s]+$/, "")}…`;
}

export function renderCheckoutBlockSpec(params: {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
  readonly spec: CheckoutCroBlockSpec;
  readonly summary: StoreSummarySnapshot;
  readonly quote: QuoteCandidate | null;
  readonly experiment?: CheckoutBlockExperimentMeta;
}): RenderedCheckoutBlock | null {
  const { id, slot, order, spec, summary, quote, experiment } = params;
  const expPart = experiment ? { experiment } : {};

  switch (spec.type) {
    case "control_holdout":
      return { id, slot, order, type: "control_holdout", ...expPart };
    case "trust_grid":
      return {
        id,
        slot,
        order,
        type: "trust_grid",
        columns: spec.columns,
        items: spec.items,
        ...expPart,
      };
    case "callout_banner":
      return {
        id,
        slot,
        order,
        type: "callout_banner",
        tone: spec.tone,
        title: spec.title,
        body: spec.body,
        ...expPart,
      };
    case "rating_banner": {
      const useVerified = spec.verifiedOnly || summary.verifiedCount > 0;
      const activeCount = useVerified ? summary.verifiedCount : summary.publishedCount;
      const activeAvg = useVerified ? summary.verifiedAverageRating : summary.averageRating;
      if ((spec.verifiedOnly || spec.scoreMode === "live") && activeCount < spec.minReviewsToShow)
        return null;
      const score =
        spec.scoreMode === "fixed"
          ? (spec.fallbackScore ?? (activeAvg !== null ? activeAvg.toFixed(1) : "5.0"))
          : activeAvg !== null
            ? activeAvg.toFixed(1)
            : (spec.fallbackScore ?? "5.0");
      const countLabel = formatReviewCount(activeCount, spec.countFormat, spec.countFloorStep);
      const template =
        !useVerified && /verified/i.test(spec.labelTemplate)
          ? "{count} Customer Reviews"
          : spec.labelTemplate;
      const label = template
        .replaceAll("{count}", countLabel)
        .replaceAll("{score}", score)
        .slice(0, 120);
      return {
        id,
        slot,
        order,
        type: "rating_banner",
        score,
        maxStars: 5,
        starStyle: spec.starStyle,
        starColor: spec.starColor,
        label,
        backgroundColor: spec.backgroundColor,
        ...(spec.backgroundEndColor ? { backgroundEndColor: spec.backgroundEndColor } : {}),
        ...(spec.borderColor ? { borderColor: spec.borderColor } : {}),
        ...(spec.textColor ? { textColor: spec.textColor } : {}),
        ...expPart,
      };
    }
    case "quote_card": {
      if (!quote) return null;
      return {
        id,
        slot,
        order,
        type: "quote_card",
        ...(spec.heading ? { heading: spec.heading } : {}),
        quote: truncateQuote(quote.body, spec.maxBodyChars),
        rating: quote.rating,
        authorName:
          quote.authorName?.trim() || (quote.verifiedBuyer ? "Verified Customer" : "Anonymous"),
        incentiveDisclosed: quote.incentiveDisclosed,
        verifiedBuyer: quote.verifiedBuyer,
        insiderLabel: quote.affiliation === "none" ? null : INSIDER_LABELS[quote.affiliation],
        matchedProductId: quote.productId,
        reviewId: quote.reviewId,
        ...(spec.backgroundColor ? { backgroundColor: spec.backgroundColor } : {}),
        ...(spec.borderColor ? { borderColor: spec.borderColor } : {}),
        ...(spec.textColor ? { textColor: spec.textColor } : {}),
        ...expPart,
      };
    }
  }
}

export function parseCheckoutBlockRenderRequest(raw: unknown): CheckoutBlockRenderRequest {
  if (!isRecord(raw)) {
    throw new ReviewError("invalid_command", { reason: "expected JSON object" });
  }
  const slot = raw.slot;
  if (typeof slot !== "string" || !(CHECKOUT_BLOCK_SLOTS as readonly string[]).includes(slot)) {
    throw new ReviewError("invalid_command", { field: "slot" });
  }
  const cartToken = raw.cartToken;
  if (typeof cartToken !== "string" || cartToken.trim().length === 0 || cartToken.length > 200) {
    throw new ReviewError("invalid_command", { field: "cartToken" });
  }
  const currencyCode = raw.currencyCode;
  if (typeof currencyCode !== "string" || !/^[A-Z]{3}$/.test(currencyCode)) {
    throw new ReviewError("invalid_command", { field: "currencyCode" });
  }
  const subtotal = raw.subtotal;
  if (typeof subtotal !== "number" || !Number.isFinite(subtotal) || subtotal < 0) {
    throw new ReviewError("invalid_command", { field: "subtotal" });
  }
  const rawLines = raw.cartLines ?? [];
  if (!Array.isArray(rawLines) || rawLines.length > 100) {
    throw new ReviewError("invalid_command", { field: "cartLines" });
  }
  const cartLines: CheckoutCartLine[] = [];
  for (const item of rawLines) {
    if (!isRecord(item) || typeof item.productId !== "string" || !isSafeKey(item.productId)) {
      throw new ReviewError("invalid_command", { field: "cartLines.productId" });
    }
    const quantity =
      typeof item.quantity === "number" && Number.isInteger(item.quantity) && item.quantity > 0
        ? item.quantity
        : 1;
    const variantId =
      typeof item.variantId === "string" && isSafeKey(item.variantId) ? item.variantId : undefined;
    cartLines.push({
      productId: item.productId,
      ...(variantId ? { variantId } : {}),
      quantity,
    });
  }
  const clientId =
    typeof raw.clientId === "string" && raw.clientId.length <= 200 ? raw.clientId : undefined;
  const countryCode =
    typeof raw.countryCode === "string" && /^[A-Z]{2}$/.test(raw.countryCode)
      ? raw.countryCode
      : undefined;

  return {
    slot: slot as CheckoutBlockSlot,
    cartToken: cartToken.trim(),
    ...(clientId ? { clientId } : {}),
    cartLines,
    subtotal,
    currencyCode,
    ...(countryCode ? { countryCode } : {}),
  };
}

export function buildCheckoutBlockViewedEvent(params: {
  readonly tenantId: string;
  readonly slot: CheckoutBlockSlot;
  readonly cartToken: string;
  readonly blockIds: readonly string[];
  readonly currencyCode: string;
  readonly subtotalCents: number;
  readonly experiment?: CheckoutBlockExperimentMeta;
  readonly occurredAt: Date;
}): CanonicalCroEvent {
  const idPart = params.experiment
    ? `${params.experiment.experimentId}:${params.experiment.variantKey}`
    : params.slot;
  return {
    protocol_version: "archway.event.v1",
    event_id: `rev_cbv_${createHmac("sha256", params.tenantId).update(`${idPart}:${params.cartToken}`).digest("hex").slice(0, 32)}`,
    tenant_id: params.tenantId,
    type: "track",
    event_name: "checkout_block_viewed",
    occurred_at: params.occurredAt.toISOString(),
    source: "server",
    identity: {
      instance_id: null,
      session_id: params.cartToken,
      user_id: null,
    },
    properties: {
      slot: params.slot,
      source_app: "archway-reviews",
      block_ids: params.blockIds,
      currency_code: params.currencyCode,
      subtotal_cents: params.subtotalCents,
      ...(params.experiment
        ? {
            experiment_id: params.experiment.experimentId,
            variant_key: params.experiment.variantKey,
          }
        : {}),
    },
  };
}

export function buildCheckoutExperimentConvertedEvent(params: {
  readonly tenantId: string;
  readonly experimentId: string;
  readonly variantKey: string;
  readonly orderId: string;
  readonly cartToken: string | null;
  readonly currencyCode: string;
  readonly orderTotalCents: number;
  readonly occurredAt: Date;
}): CanonicalCroEvent {
  return {
    protocol_version: "archway.event.v1",
    event_id: `rev_cec_${createHmac("sha256", params.tenantId).update(`${params.experimentId}:${params.orderId}`).digest("hex").slice(0, 32)}`,
    tenant_id: params.tenantId,
    type: "track",
    event_name: "checkout_experiment_converted",
    occurred_at: params.occurredAt.toISOString(),
    source: "server",
    identity: {
      instance_id: null,
      session_id: params.cartToken,
      user_id: null,
    },
    properties: {
      source_app: "archway-reviews",
      experiment_id: params.experimentId,
      variant_key: params.variantKey,
      order_id: params.orderId,
      currency_code: params.currencyCode,
      order_total_cents: params.orderTotalCents,
    },
  };
}
