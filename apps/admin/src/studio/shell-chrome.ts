import type { ConsoleFrameStore } from "@archwayai/console-kit/frame";
import type { AdminSetupStatus } from "../client.ts";
import { extractOidcDisplayName, readJwtDisplayClaims } from "./auth.ts";
import type { ConsoleFrameState } from "./console-frame.ts";
import type { TenantBinding } from "./runtime.tsx";
import {
  CONNECTED_STORE_NAME,
  DEFAULT_OPERATOR_NAME,
  initialsOf,
  isShopifyShopDomain,
} from "./session.ts";

const COUNT_FORMATTER = new Intl.NumberFormat("en-US");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_PLACEHOLDER_RE = /^Tenant\s+[0-9a-f]{6,}$/i;
const LEGACY_PLACEHOLDER_OPERATOR = "store operator";

export const SHADOW_MODE_DESCRIPTION =
  "Shadow mode is active. Outbound buyer emails and storefront mutations are fenced.";

export interface ActiveStoreDisplay {
  readonly name: string;
  readonly host: "archway" | "shopify";
}

/** Formats integer counts with locale grouping (e.g. `1,250`). */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return COUNT_FORMATTER.format(Math.trunc(value));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyDisplay(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 320 && !/\p{Cc}/u.test(trimmed) ? trimmed : null;
}

/** True when `value` is a human-friendly store name rather than a raw UUID, Shopify handle, or generic placeholder. */
export function isFriendlyStoreName(value: string | null | undefined): value is string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === CONNECTED_STORE_NAME.toLowerCase()) return false;
  if (UUID_RE.test(trimmed)) return false;
  if (TENANT_PLACEHOLDER_RE.test(trimmed)) return false;
  if (isShopifyShopDomain(trimmed.toLowerCase())) return false;
  return true;
}

/**
 * Computes two-character avatar initials from a display name or email address.
 * Falls back to `"?"` when absent — never a hardcoded placeholder like `"SO"`.
 */
export function computeAccountInitials(name: string | null | undefined): string {
  return initialsOf(name ?? "");
}

/**
 * Resolves the operator display name for the shared shell account menu and avatar initials.
 * Prioritizes verified OIDC JWT `name` claims, then token-exchange profile name, then optional
 * Console frame user fields, then explicit non-placeholder session config, falling back cleanly.
 */
export function resolveOperatorDisplayName(input: {
  readonly accessToken?: string | null | undefined;
  readonly authOperatorName?: string | null | undefined;
  readonly consoleFrame?: ConsoleFrameState | undefined;
  readonly sessionOperatorName?: string | null | undefined;
}): string {
  const tokenClaims = readJwtDisplayClaims(input.accessToken);
  const fromToken = extractOidcDisplayName(tokenClaims);
  if (fromToken) return fromToken;

  const fromAuth = nonEmptyDisplay(input.authOperatorName);
  if (fromAuth) return fromAuth;

  if (input.consoleFrame && typeof input.consoleFrame === "object") {
    const frameRecord = asRecord(input.consoleFrame);
    const frameUser = asRecord(frameRecord["user"] ?? frameRecord["operator"]);
    const fromFrame = extractOidcDisplayName(frameUser);
    if (fromFrame) return fromFrame;
    const frameEmail = nonEmptyDisplay(frameUser["email"]);
    if (frameEmail) return frameEmail;
  }

  const tokenEmail = nonEmptyDisplay(tokenClaims["email"]);
  if (tokenEmail) return tokenEmail;

  const sessionName = nonEmptyDisplay(input.sessionOperatorName);
  if (
    sessionName &&
    sessionName.toLowerCase() !== LEGACY_PLACEHOLDER_OPERATOR &&
    sessionName.toLowerCase() !== DEFAULT_OPERATOR_NAME.toLowerCase()
  ) {
    return sessionName;
  }

  return DEFAULT_OPERATOR_NAME;
}

/** Finds the active store entry in `consoleFrame.stores` matching the token/URL store ID or Reviews app scope. */
export function findMatchedConsoleStore(
  consoleFrame: ConsoleFrameState | undefined,
  storeId: string | null | undefined,
): ConsoleFrameStore | null {
  if (!consoleFrame || typeof consoleFrame !== "object") return null;
  const normalizedId = storeId?.trim().toLowerCase() ?? "";
  if (normalizedId) {
    const exact = consoleFrame.stores.find(
      (store) => store.id.trim().toLowerCase() === normalizedId,
    );
    if (exact) return exact;
  }
  const reviewsApp = consoleFrame.apps.find((app) => app.slug === "reviews");
  if (reviewsApp && reviewsApp.storeIds.length === 1) {
    const onlyId = reviewsApp.storeIds[0]?.trim().toLowerCase() ?? "";
    const byApp = consoleFrame.stores.find((store) => store.id.trim().toLowerCase() === onlyId);
    if (byApp) return byApp;
  }
  if (consoleFrame.stores.length === 1) {
    return consoleFrame.stores[0] ?? null;
  }
  return null;
}

/**
 * Resolves the store display name and host icon for the shell chrome.
 * Prefers the friendly store name from Console frame (`consoleFrame.stores`) over raw Shopify
 * handles (`*.myshopify.com`) or `"Connected store"`, while preserving verified store identity
 * before Console responds.
 */
export function resolveActiveStoreDisplay(input: {
  readonly consoleFrame: ConsoleFrameState;
  readonly tenant: TenantBinding;
  readonly tokenStoreId?: string | null | undefined;
  readonly setupHostKind?: "shopify" | "commerce" | null | undefined;
}): ActiveStoreDisplay {
  const defaultHost: "archway" | "shopify" =
    input.setupHostKind === "commerce" ? "archway" : "shopify";

  const matchedStore = findMatchedConsoleStore(input.consoleFrame, input.tokenStoreId);
  if (matchedStore) {
    const label = matchedStore.name.trim();
    if (label && !UUID_RE.test(label)) {
      return {
        name: label,
        host: matchedStore.host === "archway" ? "archway" : "shopify",
      };
    }
  }

  if (isFriendlyStoreName(input.tenant.store.name)) {
    return { name: input.tenant.store.name.trim(), host: defaultHost };
  }

  if (typeof input.consoleFrame === "object" && input.consoleFrame !== null) {
    const orgName = input.consoleFrame.org.name.trim();
    if (isFriendlyStoreName(orgName)) {
      return { name: orgName, host: defaultHost };
    }
  }

  return { name: input.tenant.store.name, host: defaultHost };
}

function hasShadowFlag(record: Record<string, unknown>): boolean {
  return (
    record["shadowMode"] === true ||
    record["shadow_mode"] === true ||
    record["shadow"] === true ||
    record["mode"] === "shadow" ||
    record["environment"] === "shadow"
  );
}

/** True when shadow mode is active via Studio env config or a shadow store/frame flag from Console. */
export function isShadowModeActive(input: {
  readonly sessionShadowMode?: boolean | undefined;
  readonly consoleFrame?: ConsoleFrameState | undefined;
  readonly storeId?: string | null | undefined;
}): boolean {
  if (input.sessionShadowMode === true) return true;
  if (!input.consoleFrame || typeof input.consoleFrame !== "object") return false;
  if (hasShadowFlag(asRecord(input.consoleFrame))) return true;
  const matched = findMatchedConsoleStore(input.consoleFrame, input.storeId);
  if (matched && hasShadowFlag(asRecord(matched))) return true;
  return false;
}

/**
 * Picks the default `/reviews` tab when no explicit `?tab=` query is present:
 * opens on `Decided` (`published`) when the moderation queue is empty and published reviews exist.
 */
export function defaultReviewsTab(
  counts:
    Pick<AdminSetupStatus["counts"], "pendingModeration" | "publishedReviews"> | null | undefined,
): "queue" | "published" {
  if (!counts) return "queue";
  return counts.pendingModeration === 0 && counts.publishedReviews > 0 ? "published" : "queue";
}

/**
 * Quiet Day-0 -> Active lifecycle: collapses the large Overview onboarding checklist into a quiet
 * single-line active summary strip once published reviews exist or while shadow mode is active.
 */
export function shouldCollapseOverviewSetup(input: {
  readonly publishedReviews: number;
  readonly shadowMode: boolean;
}): boolean {
  return input.publishedReviews > 0 || input.shadowMode;
}
