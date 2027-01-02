import { createCipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { isLead, type Actor } from "../domain/actor.ts";
import {
  MAX_CONFIG_RESPONSE_BYTES,
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  assertConfigDocumentWithinLimits,
  assertSafeJsonStructure,
  buildReviewsConfigDocument,
  diffReviewsConfigV1,
  incentiveProgramToDomain,
  isPlainObject,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
  revisionForConfigDocument,
  scanValueForRawSecrets,
  sha256Hex,
  toReviewsProfileV1,
  validateReviewsConfigV1,
  type EcosystemIntegrationConfigV1,
  type HostSecretsConfigV1,
  type IncentiveProgramConfigV1,
  type ProductReviewGroupConfigV1,
  type ReviewsConfigDiffPlan,
  type ReviewsConfigDocumentV1,
  type ReviewsConfigResourceSection,
  type ReviewsConfigResourcesV1,
  type ReviewsConfigValidationResult,
  type SecretRef,
} from "../domain/config-v1.ts";
import {
  INTEGRATION_CREDENTIAL_PURPOSE,
  integrationSettingsFromV1,
  isAcceptableIntegrationCredential,
  parseIntegrationSettings,
  type LoyaltySettings,
} from "../domain/ecosystem-integrations.ts";
import {
  requireCapability,
  requireSyndicationChannel,
  type BooleanCapability,
  type TenantEntitlements,
  type SyndicationChannel,
} from "../domain/billing.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import type { IncentiveProgram } from "../domain/incentives.ts";
import {
  needsAmountReconciliation,
  sameMonetaryTerms,
  withRewardValue,
} from "../domain/incentive-program.ts";
import { encryptTenantText, type Keyring } from "../domain/keyring.ts";
import {
  MAX_WEBHOOK_ENDPOINTS_PER_TENANT,
  generateWebhookSigningSecret,
} from "../domain/outbound-webhooks.ts";
import { canonicalJson } from "../domain/reviews-profile.ts";
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import { sameWidgetTheme } from "../domain/widget-theme.ts";
import * as configStore from "../store/config-v1.ts";
import { reconcileWidgetRefreshJob } from "../store/widget-refresh.ts";
import {
  withRepeatableReadTenantTransaction,
  withTenantTransaction,
  type Db,
} from "../store/db.ts";
import * as integrationStore from "../store/ecosystem-integrations.ts";
import * as incentiveStore from "../store/incentives.ts";
import { enqueueRatingSyncForRatedProducts, enqueueWidgetThemeRefresh } from "../store/outbox.ts";
import { insertRequestPolicy } from "../store/profiles.ts";
import { assertTenantActive, insertPolicy } from "../store/tenants.ts";
import * as webhookStore from "../store/webhooks-and-billing.ts";
import { integrationCustodySecretRef, readCurrentConfigInTx } from "./config-limits.ts";
import type { CouponCompatibility } from "./incentives.ts";
import { loyaltyConnectorReadiness } from "./loyalty-incentives.ts";
import { RETAIL_SYNDICATION_CREDENTIAL_INFO } from "./retail-syndication-delivery.ts";
import { OUTBOUND_WEBHOOK_SECRET_PURPOSE } from "./webhooks-and-billing.ts";

export class ConfigV1Error extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail: unknown;

  constructor(code: string, message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "ConfigV1Error";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

const PERSON_ONLY_SECTIONS = [
  "outbound_webhooks",
  "retail_syndication_targets",
  "ecosystem_integrations",
] as const satisfies readonly ReviewsConfigResourceSection[];
type PersonOnlySection = (typeof PERSON_ONLY_SECTIONS)[number];
const PERSON_ONLY_MESSAGE =
  "Outbound webhooks, retail syndication targets and ecosystem integrations require a person actor";

const DESTRUCTIVE_MESSAGE =
  "This apply removes settings. A signed-in lead must confirm it with authorize_destructive: true (CLI: --authorize-destructive).";

export interface ReviewsConfigExportResult {
  readonly revision: string;
  readonly content_sha256: string;
  readonly config: ReviewsConfigDocumentV1;
  readonly redacted_sections?: readonly PersonOnlySection[];
}

export interface ReviewsConfigApplyOptions {
  readonly overlay?: Record<string, unknown> | null;
  readonly dryRun?: boolean;
  readonly prune?: boolean;
  readonly expectedRevision?: unknown;
  readonly planHash?: unknown;
  readonly idempotencyKey?: unknown;
  readonly authorizeDestructive?: boolean;
  readonly canApplyDestructive?: boolean;
  readonly verifyReconstructedPlan?: (plan: ReviewsConfigDiffPlan) => void;
}

export interface ReviewsConfigApplyReceipt {
  readonly schema: typeof REVIEWS_CONFIG_SCHEMA_ID;
  readonly schema_version: typeof REVIEWS_CONFIG_SCHEMA_VERSION;
  readonly adapted_from: string | null;
  readonly dry_run: boolean;
  readonly applied: boolean;
  readonly idempotent_replay: boolean;
  readonly revision: string;
  readonly before_revision: string;
  readonly after_revision: string;
  readonly content_sha256: string;
  readonly plan: ReviewsConfigDiffPlan;
  readonly config: ReviewsConfigDocumentV1;
  readonly rollback_snapshot: ReviewsConfigDocumentV1;
}

export interface ReviewsConfigServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly resolveSecret?: (tenantId: string, ref: SecretRef) => string | undefined;
  readonly beforeCommit?: () => void | Promise<void>;
  /** Called with the apply transaction's client, so the plan check needs no second connection. */
  readonly getEntitlements?: (tenantId: string, db: Db) => Promise<TenantEntitlements>;
  /**
   * Whether the store's coupon provider can create a program's coupons, as a direct program save
   * asks. Without it, an apply enables a coupon program unchecked.
   */
  readonly checkIncentiveCompatibility?: (
    tenantId: string,
    program: Pick<IncentiveProgram, "rewardType" | "currencyCode">,
  ) => Promise<CouponCompatibility>;
}

export interface ReviewsConfigService {
  exportConfigV1(tenantId: string, actor?: Actor): Promise<ReviewsConfigExportResult>;
  validateConfigV1(
    raw: unknown,
    options?: { readonly overlay?: Record<string, unknown> | null },
  ): ReviewsConfigValidationResult;
  diffConfigV1(
    tenantId: string,
    raw: unknown,
    options?: {
      readonly overlay?: Record<string, unknown> | null;
      readonly prune?: boolean;
      readonly actor?: Actor;
    },
  ): Promise<ReviewsConfigDiffPlan>;
  applyConfigV1(
    tenantId: string,
    actor: Actor,
    raw: unknown,
    options?: ReviewsConfigApplyOptions,
  ): Promise<ReviewsConfigApplyReceipt>;
}

const MAX_SYNDICATION_CREDENTIAL_LENGTH = 4096;

function isHeaderValueSafe(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SYNDICATION_CREDENTIAL_LENGTH) return false;
  if (value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function redactPersonOnlySections(doc: ReviewsConfigDocumentV1): ReviewsConfigDocumentV1 {
  return buildReviewsConfigDocument({
    ...doc.resources,
    outbound_webhooks: [],
    retail_syndication_targets: [],
    ecosystem_integrations: [],
  });
}

function objectTouchesPersonOnlySection(obj: unknown): boolean {
  if (!isPlainObject(obj) || !isPlainObject(obj.resources)) return false;
  const resources = obj.resources;
  return PERSON_ONLY_SECTIONS.some(
    (section) => Object.hasOwn(resources, section) && resources[section] !== undefined,
  );
}

function rawTouchesPersonOnlySection(
  raw: unknown,
  overlay?: Record<string, unknown> | null,
): boolean {
  return objectTouchesPersonOnlySection(raw) || objectTouchesPersonOnlySection(overlay);
}

function sealSyndicationCredential(
  keyring: Keyring,
  tenantId: string,
  targetId: string,
  partner: string,
  plaintext: string,
) {
  const keyId = keyring.currentKeyId(tenantId);
  const tenantKey = keyring.tenantKey(tenantId, keyId, "feed_token");
  const key = Buffer.from(
    hkdfSync("sha256", tenantKey, Buffer.alloc(0), RETAIL_SYNDICATION_CREDENTIAL_INFO, 32),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${tenantId}\0${targetId}\0${partner}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { keyId, ciphertext, iv, tag: cipher.getAuthTag() };
}

/**
 * How a config apply changes one connector's credential. A resolvable `$secretRef` is sealed;
 * an unresolvable one keeps the stored credential only while its pointer is unchanged, so a
 * changed pointer can never silently keep sending the old secret.
 */
function integrationCredentialChange(
  keyring: Keyring,
  tenantId: string,
  entry: EcosystemIntegrationConfigV1,
  existing: integrationStore.StoredIntegrationConnector | undefined,
  resolveSecret: ReviewsConfigServiceDeps["resolveSecret"],
): integrationStore.CredentialChange {
  const ref = entry.credential_ref;
  if (ref === null) return { action: "clear" };
  const resolved = resolveSecret?.(tenantId, ref);
  if (resolved !== undefined) {
    if (!isAcceptableIntegrationCredential(resolved)) {
      throw new ConfigV1Error(
        "INVALID_CREDENTIAL",
        `Resolved credential for the ${entry.kind} integration is not a single printable line`,
        400,
        { kind: entry.kind },
      );
    }
    const sealed = encryptTenantText(keyring, tenantId, INTEGRATION_CREDENTIAL_PURPOSE, resolved);
    return { action: "replace", sealed, secretRef: ref.$secretRef };
  }
  if (existing?.hasCredential) {
    const existingRef = existing.credentialSecretRef ?? integrationCustodySecretRef(existing.kind);
    if (existingRef !== ref.$secretRef) {
      throw new ConfigV1Error(
        "CREDENTIAL_REQUIRED_ON_CHANGE",
        `The ${entry.kind} integration changed credential_ref without a resolvable credential`,
        400,
        { kind: entry.kind },
      );
    }
    return { action: "keep" };
  }
  return { action: "set_ref_only", secretRef: ref.$secretRef };
}

function hostSecretRefsRecord(
  secrets: HostSecretsConfigV1,
): Record<keyof HostSecretsConfigV1, string | null> {
  return {
    host_client_secret: secrets.host_client_secret?.$secretRef ?? null,
    checkout_signing_secret: secrets.checkout_signing_secret?.$secretRef ?? null,
    revalidate_secret: secrets.revalidate_secret?.$secretRef ?? null,
  };
}

interface ConfigIssueAnswer {
  readonly path: string;
  readonly code: string;
  readonly message?: string;
}

// Once more without dots and quotes: some keys are only found after a space.
const isClean = (text: unknown): text is string =>
  typeof text === "string" &&
  scanValueForRawSecrets([text, text.replace(/[."]/g, " ")]).length === 0;

/** What `validate` says about the same input, without any text that looks like a secret. */
function answerIssues(error: ReviewError): ConfigIssueAnswer[] {
  const issues =
    isPlainObject(error.detail) && Array.isArray(error.detail.issues) ? error.detail.issues : [];
  return issues.flatMap((issue: unknown) => {
    if (!isPlainObject(issue) || typeof issue.code !== "string") return [];
    const { path, code, message } = issue;
    return [{ path: isClean(path) ? path : "$", code, ...(isClean(message) ? { message } : {}) }];
  });
}

function mapValidationThrow(error: unknown): never {
  if (error instanceof ConfigV1Error) throw error;
  if (error instanceof ReviewError) {
    if (error.code === "profile_contains_secret") {
      throw new ConfigV1Error(
        "SECRET_DETECTED",
        "Plaintext secret or forbidden secret field detected; raw secret values are never echoed.",
        400,
        { issues: answerIssues(error) },
      );
    }
    if (error.code === "policy_names_forbidden_signal") {
      throw new ConfigV1Error(
        "FORBIDDEN_SIGNAL",
        "FTC 16 CFR 465 forbids rating- or sentiment-gated moderation/request/incentive rules",
        400,
        error.detail,
      );
    }
    const detailIssues =
      isPlainObject(error.detail) && Array.isArray(error.detail.issues)
        ? (error.detail.issues as readonly unknown[])
        : [];
    const hasUnsupportedSchema = detailIssues.some(
      (issue) =>
        isPlainObject(issue) &&
        (issue.code === "INVALID_SCHEMA" || issue.code === "INVALID_SCHEMA_VERSION"),
    );
    if (hasUnsupportedSchema) {
      throw new ConfigV1Error(
        "UNSUPPORTED_SCHEMA_VERSION",
        "Config schema or schema version is not supported by this adapter.",
        400,
      );
    }
    const hasStructureLimit = detailIssues.some(
      (issue) => isPlainObject(issue) && issue.code === "STRUCTURE_LIMIT_EXCEEDED",
    );
    if (hasStructureLimit) {
      throw new ConfigV1Error("CONFIG_INVALID", "Configuration exceeds structural limits.", 400);
    }
    throw new ConfigV1Error("VALIDATION_FAILED", "Config validation failed.", 400, {
      issues: answerIssues(error),
    });
  }
  throw error;
}

type PlanRequirement =
  { readonly capability: BooleanCapability } | { readonly channel: SyndicationChannel };

function addedOrLiveChanged<T>(
  current: readonly T[],
  target: readonly T[],
  keyOf: (item: T) => string,
  isLive: (item: T, prev: T) => boolean,
): T[] {
  const currentByKey = new Map(current.map((item) => [keyOf(item), item]));
  return target.filter((item) => {
    const prev = currentByKey.get(keyOf(item));
    return !prev || (canonicalJson(prev) !== canonicalJson(item) && isLive(item, prev));
  });
}

function onlyRemovesMembers(
  group: ProductReviewGroupConfigV1,
  prev: ProductReviewGroupConfigV1,
): boolean {
  const prevRoles = new Map(prev.members.map((member) => [member.product_id, member.role]));
  return (
    group.scope === prev.scope &&
    group.title === prev.title &&
    group.members.every((member) => prevRoles.get(member.product_id) === member.role)
  );
}

function planRequirementsForApply(
  current: ReviewsConfigResourcesV1,
  target: ReviewsConfigResourcesV1,
  specified: ReadonlySet<string>,
): PlanRequirement[] {
  const requirements: PlanRequirement[] = [];
  if (
    specified.has("product_review_groups") &&
    addedOrLiveChanged(
      current.product_review_groups,
      target.product_review_groups,
      (group) => group.group_key,
      (group, prev) => !onlyRemovesMembers(group, prev),
    ).length > 0
  ) {
    requirements.push({ capability: "productGroups" });
  }
  if (
    specified.has("outbound_webhooks") &&
    addedOrLiveChanged(
      current.outbound_webhooks,
      target.outbound_webhooks,
      (webhook) => webhook.key,
      (webhook) => webhook.enabled,
    ).length > 0
  ) {
    requirements.push({ capability: "outboundWebhooks" });
  }
  if (specified.has("retail_syndication_targets")) {
    for (const { channel } of addedOrLiveChanged(
      current.retail_syndication_targets,
      target.retail_syndication_targets,
      (syndicationTarget) => syndicationTarget.partner,
      (syndicationTarget) => syndicationTarget.enabled,
    )) {
      requirements.push({ channel });
    }
  }
  if (
    addedOrLiveChanged(
      current.checkout_cro.blocks,
      target.checkout_cro.blocks,
      (block) => block.id,
      (block) => block.enabled,
    ).length > 0 ||
    addedOrLiveChanged(
      current.checkout_cro.experiments,
      target.checkout_cro.experiments,
      (experiment) => experiment.experimentId,
      (experiment, prev) =>
        experiment.status === "running" ||
        (experiment.winnerVariantKey !== null &&
          (experiment.winnerVariantKey !== prev.winnerVariantKey ||
            (experiment.status === "concluded" && prev.status !== "concluded"))),
    ).length > 0
  ) {
    requirements.push({ capability: "checkoutCro" });
  }
  return requirements;
}

function normalizeTenantIdOrThrow(rawTenantId: string): string {
  if (!isUuid(rawTenantId)) {
    throw new ConfigV1Error("NOT_FOUND", "Tenant not found", 404);
  }
  return canonicalUuid(rawTenantId);
}

function cloneActorSnapshot(actor: Actor): Actor {
  switch (actor.kind) {
    case "person":
      return Object.freeze({ kind: "person", id: actor.id, role: actor.role });
    case "agent":
      return Object.freeze({ kind: "agent", id: actor.id });
    case "rule":
      return Object.freeze({
        kind: "rule",
        name: actor.name,
        policyVersion: actor.policyVersion,
      });
    case "import":
      return Object.freeze(
        actor.batchId !== undefined
          ? { kind: "import", batchId: actor.batchId }
          : { kind: "import" },
      );
    case "system":
      return Object.freeze({ kind: "system" });
    case "reviewer":
      return Object.freeze({ kind: "reviewer" });
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) {
      for (const item of value) deepFreeze(item);
    } else {
      for (const prop of Object.values(value as Record<string, unknown>)) {
        deepFreeze(prop);
      }
    }
    Object.freeze(value);
  }
  return value;
}

function safeCloneJsonValue<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    throw new ConfigV1Error("CONFIG_INVALID", "Configuration input cannot be cloned safely.", 400);
  }
}

/**
 * Amounts saved in hundredths before 0077 stay tied to the store that holds them. A section marked
 * `legacy_hundredths` applies only where the stored program is still in hundredths with the same
 * monetary terms, and a store whose program is still in hundredths accepts no section that
 * restates them. Returns the stored legacy program the target keeps, or null.
 */
function requireLegacyIncentiveProvenance(
  stored: IncentiveProgram | null,
  current: IncentiveProgramConfigV1,
  target: IncentiveProgramConfigV1,
): IncentiveProgram | null {
  const legacy =
    stored && needsAmountReconciliation(stored.amountUnitScale, stored.currencyCode)
      ? stored
      : null;
  const targetLegacy = target.amount_unit_scale === "legacy_hundredths";
  if (!legacy && !targetLegacy) return null;
  if (
    legacy &&
    targetLegacy &&
    current.amount_unit_scale === "legacy_hundredths" &&
    sameMonetaryTerms(incentiveProgramToDomain(current), incentiveProgramToDomain(target))
  )
    return legacy;
  throw new ConfigV1Error(
    "LEGACY_CURRENCY_RECONCILIATION_REQUIRED",
    legacy
      ? "Incentive program amounts were saved in pre-0077 hundredths and must be confirmed in Studio or via PUT /v1/admin/incentives/program before changing monetary terms through Config v1."
      : "This incentive_program carries amounts saved in pre-0077 hundredths by another store or an earlier state of this one. Confirm them in minor units and drop amount_unit_scale before applying.",
    409,
    { currencyCode: legacy?.currencyCode ?? target.currency_code },
  );
}

/**
 * Raised inside an apply transaction that would write an enabled coupon program the provider was
 * not asked about. The provider can need its own connection and the network, so the apply rolls
 * back, asks it outside any transaction, and runs again.
 */
class UncheckedCouponProgram extends Error {
  readonly program: IncentiveProgramConfigV1;
  constructor(program: IncentiveProgramConfigV1) {
    super("The coupon provider has not checked this incentive program");
    this.program = program;
  }
}

function incompatibleCouponProgram(
  target: IncentiveProgramConfigV1,
  compatibility: Extract<CouponCompatibility, { ok: false }>,
): ConfigV1Error {
  return new ConfigV1Error(
    "INCENTIVE_PROGRAM_INCOMPATIBLE",
    compatibility.reason === "discount_currency_mismatch"
      ? `The incentive program's amount off is in ${target.currency_code ?? "no currency"}, but the shop's currency is ${compatibility.shopCurrency ?? "unknown"}. Shopify applies an amount off in the shop's currency.`
      : "This store has no coupon provider that can create the incentive program's coupons. Disable the program or reward loyalty points.",
    400,
    {
      reason: compatibility.reason,
      ...(compatibility.shopCurrency ? { shopCurrency: compatibility.shopCurrency } : {}),
    },
  );
}

export function createReviewsConfigService(deps: ReviewsConfigServiceDeps): ReviewsConfigService {
  const { pool, clock, keyring, resolveSecret, beforeCommit, getEntitlements } = deps;
  const { checkIncentiveCompatibility } = deps;

  /** Refuses coupons the store's provider cannot create, as a direct program save does. */
  async function requireCreatableCoupons(tenantId: string, target: IncentiveProgramConfigV1) {
    const compatibility = await checkIncentiveCompatibility!(tenantId, {
      rewardType: target.reward_type,
      currencyCode: target.currency_code,
    });
    if (!compatibility.ok) throw incompatibleCouponProgram(target, compatibility);
  }

  return {
    async exportConfigV1(rawTenantId, actor) {
      const tenantId = normalizeTenantIdOrThrow(rawTenantId);
      return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
        const tenantHost = await configStore.readTenantHost(db, tenantId);
        if (!tenantHost) throw new ConfigV1Error("NOT_FOUND", "Tenant not found", 404);
        const { doc } = await readCurrentConfigInTx(db, tenantId, tenantHost);
        if (actor && actor.kind !== "person") {
          const redacted = redactPersonOnlySections(doc);
          return {
            revision: revisionForConfigDocument(redacted),
            content_sha256: redacted.content_sha256,
            config: redacted,
            redacted_sections: PERSON_ONLY_SECTIONS,
          };
        }
        return {
          revision: revisionForConfigDocument(doc),
          content_sha256: doc.content_sha256,
          config: doc,
        };
      });
    },

    validateConfigV1(raw, options = {}) {
      return validateReviewsConfigV1(
        raw,
        options.overlay !== undefined ? { overlay: options.overlay } : {},
      );
    },

    async diffConfigV1(rawTenantId, raw, options = {}) {
      const tenantId = normalizeTenantIdOrThrow(rawTenantId);
      const rawSafe = assertSafeJsonStructure(raw);
      if (!rawSafe.ok) {
        throw new ConfigV1Error("CONFIG_INVALID", rawSafe.issue.message, 400, {
          issues: [rawSafe.issue],
        });
      }
      if (options.overlay !== undefined && options.overlay !== null) {
        const overlaySafe = assertSafeJsonStructure(options.overlay);
        if (!overlaySafe.ok) {
          throw new ConfigV1Error("CONFIG_INVALID", overlaySafe.issue.message, 400, {
            issues: [overlaySafe.issue],
          });
        }
      }
      const isNonPerson = Boolean(options.actor && options.actor.kind !== "person");
      if (isNonPerson && rawTouchesPersonOnlySection(raw, options.overlay)) {
        throw new ConfigV1Error("ACTOR_NOT_ALLOWED", PERSON_ONLY_MESSAGE, 403);
      }
      return withRepeatableReadTenantTransaction(pool, tenantId, async (db) => {
        const tenantHost = await configStore.readTenantHost(db, tenantId);
        if (!tenantHost) throw new ConfigV1Error("NOT_FOUND", "Tenant not found", 404);
        const { doc, storedIncentiveProgram } = await readCurrentConfigInTx(
          db,
          tenantId,
          tenantHost,
        );
        const baseDoc = isNonPerson ? redactPersonOnlySections(doc) : doc;
        let plan: ReviewsConfigDiffPlan;
        try {
          plan = diffReviewsConfigV1(baseDoc, raw, {
            tenantId,
            prune: options.prune === true,
            ...(options.overlay !== undefined ? { overlay: options.overlay } : {}),
          });
        } catch (error) {
          mapValidationThrow(error);
        }
        requireLegacyIncentiveProvenance(
          storedIncentiveProgram,
          baseDoc.resources.incentive_program,
          plan.effective_desired.resources.incentive_program,
        );
        return plan;
      });
    },

    async applyConfigV1(rawTenantId, actor, raw, options = {}) {
      // REV-7K-P1-03: Snapshot tenantId, actor, scalar preconditions, inputs, and verifier
      // callback synchronously into immutable local bindings BEFORE the first await.
      const tenantId = normalizeTenantIdOrThrow(rawTenantId);
      const actorSnapshot = cloneActorSnapshot(actor);
      const dryRun = options.dryRun !== false;
      const prune = options.prune === true;
      const authorizeDestructive = options.authorizeDestructive === true;
      const canApplyDestructiveOption = options.canApplyDestructive;
      const expectedRevisionRaw = options.expectedRevision;
      const planHashRaw = options.planHash;
      const idempotencyKeyRaw = options.idempotencyKey;
      const overlayRaw = options.overlay;
      const verifyReconstructedPlanSnapshot =
        typeof options.verifyReconstructedPlan === "function"
          ? options.verifyReconstructedPlan
          : undefined;

      // REV-7K-P1-01 / REV-7K-P1-03: Unconditional live write auth check strictly from
      // actorSnapshot (NEVER bypassed by verifyReconstructedPlan!).
      if (!dryRun && !isLead(actorSnapshot)) {
        throw new ConfigV1Error(
          "ACTOR_NOT_ALLOWED",
          "Live config apply requires an authenticated lead",
          403,
        );
      }

      const rawSafe = assertSafeJsonStructure(raw);
      if (!rawSafe.ok) {
        throw new ConfigV1Error("CONFIG_INVALID", rawSafe.issue.message, 400, {
          issues: [rawSafe.issue],
        });
      }
      const rawSnapshot = safeCloneJsonValue(raw);

      let overlaySnapshot: Record<string, unknown> | null | undefined;
      if (overlayRaw !== undefined && overlayRaw !== null) {
        const overlaySafe = assertSafeJsonStructure(overlayRaw);
        if (!overlaySafe.ok) {
          throw new ConfigV1Error("CONFIG_INVALID", overlaySafe.issue.message, 400, {
            issues: [overlaySafe.issue],
          });
        }
        overlaySnapshot = safeCloneJsonValue(overlayRaw);
      } else {
        overlaySnapshot = overlayRaw;
      }

      // Strictly parse preconditions whenever provided (never coerce blank/quoted-empty to undefined).
      let expectedRevision: string | undefined;
      if (expectedRevisionRaw !== undefined) {
        const parsedRev = parseExpectedRevisionValue(expectedRevisionRaw);
        if (!parsedRev.ok) {
          throw new ConfigV1Error("INVALID_PRECONDITION", parsedRev.message, 400);
        }
        expectedRevision = parsedRev.value;
      }

      let expectedPlanHash: string | undefined;
      if (planHashRaw !== undefined) {
        const parsedHash = parsePlanHashValue(planHashRaw);
        if (!parsedHash.ok) {
          throw new ConfigV1Error("INVALID_PRECONDITION", parsedHash.message, 400);
        }
        expectedPlanHash = parsedHash.value;
      }

      let idempotencyKey: string | undefined;
      if (idempotencyKeyRaw !== undefined) {
        const parsedKey = parseIdempotencyKeyValue(idempotencyKeyRaw);
        if (!parsedKey.ok) {
          throw new ConfigV1Error("INVALID_PRECONDITION", parsedKey.message, 400);
        }
        idempotencyKey = parsedKey.value;
      }

      if (!dryRun && (!expectedRevision || !expectedPlanHash)) {
        throw new ConfigV1Error(
          "PRECONDITION_REQUIRED",
          "Live config apply requires both expected_revision (or If-Match) and plan_hash from config diff",
          400,
        );
      }

      // REV-7K-P1-01: Person-only restrictions apply unconditionally from actorSnapshot
      // (including on dryRun: true and even when verifyReconstructedPlan is supplied).
      const isNonPerson = actorSnapshot.kind !== "person";
      if (isNonPerson && rawTouchesPersonOnlySection(rawSnapshot, overlaySnapshot)) {
        throw new ConfigV1Error("ACTOR_NOT_ALLOWED", PERSON_ONLY_MESSAGE, 403);
      }

      const actorCanApplyDestructive =
        canApplyDestructiveOption !== undefined
          ? actorSnapshot.kind === "person" &&
            isLead(actorSnapshot) &&
            canApplyDestructiveOption === true
          : actorSnapshot.kind === "person" && isLead(actorSnapshot);
      const destructiveAuthorized = actorCanApplyDestructive && authorizeDestructive;

      const actorPrincipalScope =
        actorSnapshot.kind === "person"
          ? { kind: "person", id: actorSnapshot.id, role: actorSnapshot.role }
          : actorSnapshot.kind === "agent"
            ? { kind: "agent", id: actorSnapshot.id }
            : { kind: actorSnapshot.kind };

      const fingerprint = sha256Hex(
        canonicalJson({
          actor: actorPrincipalScope,
          raw: rawSnapshot,
          overlay: overlaySnapshot ?? null,
          prune,
          expectedRevision: expectedRevision ?? null,
          expectedPlanHash: expectedPlanHash ?? null,
        }),
      );
      const idempotencyKeySha256 = idempotencyKey ? sha256Hex(idempotencyKey) : null;

      const runInTx = async (
        db: Db,
        checkedCouponProgram: string | null,
      ): Promise<ReviewsConfigApplyReceipt> => {
        const tenantHost = dryRun
          ? await configStore.readTenantHost(db, tenantId)
          : await configStore.lockTenantConfig(db, tenantId);
        if (!tenantHost) throw new ConfigV1Error("NOT_FOUND", "Tenant not found", 404);

        if (!dryRun) {
          if (!isLead(actorSnapshot)) {
            throw new ConfigV1Error(
              "ACTOR_NOT_ALLOWED",
              "Live config apply requires an authenticated lead",
              403,
            );
          }
          await webhookStore.lockTenantEndpoints(db, tenantId);
          await integrationStore.lockTenantConnectors(db, tenantId);
          try {
            await assertTenantActive(db, tenantId);
          } catch (error) {
            if (error instanceof ReviewError && error.code === "illegal_transition") {
              throw new ConfigV1Error(
                "TENANT_INACTIVE",
                "Cannot apply config to an uninstalled or redacting tenant",
                409,
              );
            }
            if (error instanceof ReviewError && error.code === "not_found") {
              throw new ConfigV1Error("NOT_FOUND", "Tenant not found", 404);
            }
            throw error;
          }
        }

        if (idempotencyKeySha256 && !dryRun) {
          const existingReceipt = await configStore.findConfigApplyReceipt(
            db,
            tenantId,
            idempotencyKeySha256,
          );
          if (existingReceipt) {
            if (existingReceipt.requestFingerprintSha256 !== fingerprint) {
              throw new ConfigV1Error(
                "IDEMPOTENCY_CONFLICT",
                "Idempotency-Key was already used with a different apply payload",
                409,
              );
            }
            const storedReceipt =
              existingReceipt.receiptJson as unknown as ReviewsConfigApplyReceipt;
            const storedDeletes =
              isPlainObject(storedReceipt) &&
              isPlainObject(storedReceipt.plan) &&
              isPlainObject(storedReceipt.plan.summary)
                ? storedReceipt.plan.summary.delete
                : undefined;
            if (
              typeof storedDeletes !== "number" ||
              !Number.isSafeInteger(storedDeletes) ||
              storedDeletes < 0
            ) {
              throw new ConfigV1Error(
                "IDEMPOTENCY_CONFLICT",
                "Stored idempotency receipt is invalid or missing authorization metadata",
                409,
              );
            }
            if (storedDeletes > 0 && !destructiveAuthorized) {
              throw new ConfigV1Error("DESTRUCTIVE_NOT_AUTHORIZED", DESTRUCTIVE_MESSAGE, 403);
            }
            return {
              ...storedReceipt,
              idempotent_replay: true,
            };
          }
        }

        const state = await readCurrentConfigInTx(db, tenantId, tenantHost);
        // REV-7K-P1-01: Redact person-only sections strictly by actor kind (never skipped for callbacks).
        const current = isNonPerson ? redactPersonOnlySections(state.doc) : state.doc;
        const currentSafe = assertConfigDocumentWithinLimits(current);
        if (!currentSafe.ok) {
          throw new ConfigV1Error("CONFIG_INVALID", currentSafe.issue.message, 400, {
            issues: [currentSafe.issue],
          });
        }
        let plan: ReviewsConfigDiffPlan;
        try {
          plan = diffReviewsConfigV1(current, rawSnapshot, {
            tenantId,
            prune,
            ...(overlaySnapshot !== undefined ? { overlay: overlaySnapshot } : {}),
          });
        } catch (error) {
          mapValidationThrow(error);
        }

        // REV-7K-P1-02: Pass a detached, recursively frozen clone to verifyReconstructedPlan;
        // keep the authoritative `plan` completely private for all subsequent checks & writes.
        if (verifyReconstructedPlanSnapshot) {
          verifyReconstructedPlanSnapshot(deepFreeze(structuredClone(plan)));
        }

        if (!dryRun && !isLead(actorSnapshot)) {
          throw new ConfigV1Error(
            "ACTOR_NOT_ALLOWED",
            "Live config apply requires an authenticated lead",
            403,
          );
        }

        if (plan.effective_desired.resources.host.kind !== tenantHost) {
          throw new ConfigV1Error(
            "HOST_KIND_IMMUTABLE",
            "Tenant host kind is immutable and cannot be changed.",
            400,
          );
        }

        // Before the revision and plan checks: no diff or dry run yields a plan for this target,
        // so a live apply must give the same reason.
        const legacyIncentive = requireLegacyIncentiveProvenance(
          state.storedIncentiveProgram,
          current.resources.incentive_program,
          plan.effective_desired.resources.incentive_program,
        );

        if (expectedRevision !== undefined && expectedRevision !== plan.base_revision) {
          throw new ConfigV1Error(
            "REVISION_CONFLICT",
            "Expected config revision does not match current tenant revision.",
            409,
          );
        }

        if (expectedPlanHash !== undefined && expectedPlanHash !== plan.plan_hash) {
          throw new ConfigV1Error(
            "PLAN_HASH_CONFLICT",
            "Expected plan hash does not match computed plan.",
            409,
          );
        }

        if (dryRun) {
          return {
            schema: REVIEWS_CONFIG_SCHEMA_ID,
            schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
            adapted_from: plan.adapted_from,
            dry_run: true,
            applied: false,
            idempotent_replay: false,
            revision: plan.base_revision,
            before_revision: plan.base_revision,
            after_revision: plan.desired_revision,
            content_sha256: current.content_sha256,
            plan,
            config: current,
            rollback_snapshot: current,
          };
        }

        if (plan.summary.delete > 0 && !destructiveAuthorized) {
          throw new ConfigV1Error("DESTRUCTIVE_NOT_AUTHORIZED", DESTRUCTIVE_MESSAGE, 403);
        }

        const personActor = actorSnapshot as Extract<Actor, { kind: "person" }>;
        const now = clock.now();
        const target = plan.effective_desired;
        // The diff above validated and scanned everything the caller sent. Sections they did not send
        // are stored already, and a newer rule must not block a change to another section.
        const specified = new Set(plan.specified_sections);

        const requirements = planRequirementsForApply(
          current.resources,
          target.resources,
          specified,
        );
        if (getEntitlements && requirements.length > 0) {
          const entitlements = await getEntitlements(tenantId, db);
          for (const requirement of requirements) {
            if ("channel" in requirement) {
              requireSyndicationChannel(entitlements, requirement.channel);
            } else {
              requireCapability(entitlements, requirement.capability);
            }
          }
        }

        // An incentive_program the caller sent that enables coupons asks the provider, as a direct
        // save does. Points need no provider, and a legacy program issues nothing.
        const incentive = target.resources.incentive_program;
        if (
          checkIncentiveCompatibility &&
          plan.has_changes &&
          specified.has("incentive_program") &&
          (state.incentiveProgramRepaired ||
            canonicalJson(current.resources.incentive_program) !== canonicalJson(incentive)) &&
          incentive.enabled &&
          incentive.reward_type !== "loyalty_points" &&
          !legacyIncentive &&
          canonicalJson(incentive) !== checkedCouponProgram
        ) {
          throw new UncheckedCouponProgram(incentive);
        }

        // Skip all DB writes on a no-op live apply so timestamps/revisions remain untouched.
        if (plan.has_changes) {
          if (
            canonicalJson(current.resources.publish_policy) !==
            canonicalJson(target.resources.publish_policy)
          ) {
            await insertPolicy(db, {
              tenantId,
              config: target.resources.publish_policy,
              approvedById: personActor.id,
              approvedByRole: personActor.role,
              now,
            });
          }

          const requestPolicyChanged =
            state.requestPolicyRepaired ||
            canonicalJson(current.resources.request_policy) !==
              canonicalJson(target.resources.request_policy);
          if (requestPolicyChanged) {
            const targetProfile = toReviewsProfileV1(target);
            await insertRequestPolicy(db, {
              tenantId,
              config: targetProfile.requestPolicy,
              approvedById: personActor.id,
              approvedByRole: personActor.role,
              now,
            });
          }

          const profileSectionChanged =
            !state.hasProfileRevision ||
            requestPolicyChanged ||
            canonicalJson(current.resources.host) !== canonicalJson(target.resources.host) ||
            canonicalJson(current.resources.publish_policy) !==
              canonicalJson(target.resources.publish_policy) ||
            canonicalJson(current.resources.widgets) !== canonicalJson(target.resources.widgets) ||
            canonicalJson(current.resources.checkout_cro) !==
              canonicalJson(target.resources.checkout_cro);

          if (profileSectionChanged) {
            const targetProfile = toReviewsProfileV1(target);
            await configStore.insertProfileRevisionWithRefs(db, {
              tenantId,
              profile: targetProfile,
              hostSecretRefs: hostSecretRefsRecord(target.resources.host.secrets),
              approvedById: personActor.id,
              approvedByRole: personActor.role,
              now,
            });
            if (
              canonicalJson(current.resources.widgets) !== canonicalJson(target.resources.widgets)
            ) {
              await reconcileWidgetRefreshJob(db, tenantId, "widget_settings_changed", now);
            }
            if (
              !sameWidgetTheme(
                toReviewsProfileV1(current).widgets.theme,
                targetProfile.widgets.theme,
              )
            ) {
              await enqueueWidgetThemeRefresh(db, tenantId, now);
            }
            if (
              !toReviewsProfileV1(current).widgets.metafieldSyncEnabled &&
              targetProfile.widgets.metafieldSyncEnabled
            ) {
              await enqueueRatingSyncForRatedProducts(db, tenantId, now);
            }
          }

          if (
            state.incentiveProgramRepaired ||
            canonicalJson(current.resources.incentive_program) !==
              canonicalJson(target.resources.incentive_program)
          ) {
            const input = incentiveProgramToDomain(target.resources.incentive_program);
            // The export capped the stored amounts as if they were minor units. Write back the
            // stored hundredths, still marked as such, so they wait for the merchant to confirm.
            await incentiveStore.upsertProgram(
              db,
              tenantId,
              legacyIncentive
                ? {
                    ...withRewardValue(
                      { ...input, amountUnitScale: "legacy_hundredths" as const },
                      legacyIncentive.rewardValue,
                    ),
                    minOrderCents: legacyIncentive.minOrderCents,
                  }
                : input,
              now,
              legacyIncentive ? { amountUnitScale: "legacy_hundredths" } : {},
            );
          }

          if (specified.has("product_review_groups")) {
            const desiredGroupKeys = new Set(
              target.resources.product_review_groups.map((g) => g.group_key),
            );
            const currentGroupsByKey = new Map(
              current.resources.product_review_groups.map((g) => [g.group_key, g]),
            );
            if (prune) {
              for (const existing of current.resources.product_review_groups) {
                if (!desiredGroupKeys.has(existing.group_key)) {
                  await configStore.deleteProductGroupByKey(db, tenantId, existing.group_key);
                }
              }
            }
            for (const group of target.resources.product_review_groups) {
              const prev = currentGroupsByKey.get(group.group_key);
              if (!prev || canonicalJson(prev) !== canonicalJson(group)) {
                await configStore.syncProductGroupConfig(db, tenantId, group, now);
              }
            }
          }

          if (specified.has("outbound_webhooks")) {
            if (target.resources.outbound_webhooks.length > MAX_WEBHOOK_ENDPOINTS_PER_TENANT) {
              throw new ConfigV1Error(
                "ENDPOINT_LIMIT_EXCEEDED",
                `At most ${MAX_WEBHOOK_ENDPOINTS_PER_TENANT} outbound webhook endpoints are allowed`,
                400,
              );
            }
            const existingByKey = new Map(
              state.storedWebhooks.map((entry) => [entry.effectiveKey, entry]),
            );
            const desiredKeys = new Set(target.resources.outbound_webhooks.map((w) => w.key));
            if (prune) {
              for (const existing of state.storedWebhooks) {
                if (!desiredKeys.has(existing.effectiveKey)) {
                  await webhookStore.deleteEndpoint(db, tenantId, existing.row.id, now);
                }
              }
            }
            for (const wh of target.resources.outbound_webhooks) {
              const existing = existingByKey.get(wh.key);
              if (existing && canonicalJson(existing.config) === canonicalJson(wh)) {
                continue;
              }
              const resolved = resolveSecret?.(tenantId, wh.signing_secret_ref);
              if (resolved !== undefined && resolved.trim() === "") {
                throw new ConfigV1Error(
                  "INVALID_CREDENTIAL",
                  `Resolved signing secret for outbound webhook "${wh.key}" must not be empty or whitespace`,
                  400,
                );
              }
              if (existing) {
                // Compare FULL normalized URL (not origin alone) so path changes on shared hosts
                // never carry an old signing secret across endpoints.
                const urlChanged = existing.row.url !== wh.url;
                const refChanged =
                  existing.config.signing_secret_ref.$secretRef !==
                  wh.signing_secret_ref.$secretRef;
                let secretReplacement:
                  { readonly ciphertext: string; readonly keyId: string } | undefined;
                if (resolved !== undefined) {
                  secretReplacement = encryptTenantText(
                    keyring,
                    tenantId,
                    OUTBOUND_WEBHOOK_SECRET_PURPOSE,
                    resolved,
                  );
                } else if (urlChanged || refChanged) {
                  secretReplacement = encryptTenantText(
                    keyring,
                    tenantId,
                    OUTBOUND_WEBHOOK_SECRET_PURPOSE,
                    generateWebhookSigningSecret(),
                  );
                }
                const updated = await configStore.updateOutboundWebhookForConfig(
                  db,
                  tenantId,
                  existing.row.id,
                  {
                    configKey: wh.key,
                    url: wh.url,
                    topics: wh.topics,
                    enabled: wh.enabled,
                    signingSecretRef: wh.signing_secret_ref.$secretRef,
                    ...(secretReplacement ? { secretReplacement } : {}),
                  },
                  now,
                );
                if (!updated) {
                  throw new ConfigV1Error(
                    "REVISION_CONFLICT",
                    `Outbound webhook "${wh.key}" changed concurrently during configuration apply`,
                    409,
                    { webhook_key: wh.key },
                  );
                }
              } else {
                const plaintext = resolved ?? generateWebhookSigningSecret();
                const encrypted = encryptTenantText(
                  keyring,
                  tenantId,
                  OUTBOUND_WEBHOOK_SECRET_PURPOSE,
                  plaintext,
                );
                await configStore.insertOutboundWebhookForConfig(
                  db,
                  tenantId,
                  {
                    configKey: wh.key,
                    url: wh.url,
                    topics: wh.topics,
                    enabled: wh.enabled,
                    signingSecretRef: wh.signing_secret_ref.$secretRef,
                    secretCiphertext: encrypted.ciphertext,
                    secretKeyId: encrypted.keyId,
                  },
                  now,
                );
              }
            }
          }

          if (specified.has("retail_syndication_targets")) {
            const existingByPartner = new Map(
              state.storedSyndicationTargets.map((row) => [row.partner, row]),
            );
            const currentTargetsByPartner = new Map(
              current.resources.retail_syndication_targets.map((t) => [t.partner, t]),
            );
            const desiredPartners = new Set(
              target.resources.retail_syndication_targets.map((t) => t.partner),
            );
            if (prune) {
              for (const existing of state.storedSyndicationTargets) {
                if (!desiredPartners.has(existing.partner)) {
                  const pendingRemovals = await configStore.countOpenRemovalDeliveriesForPartner(
                    db,
                    tenantId,
                    existing.partner,
                  );
                  if (pendingRemovals > 0) {
                    throw new ConfigV1Error(
                      "PRUNE_BLOCKED_PENDING_REMOVAL",
                      `Cannot prune retail syndication target "${existing.partner}" while ${pendingRemovals} GDPR removal delivery batch(es) remain undelivered`,
                      409,
                      { partner: existing.partner, pending_removals: pendingRemovals },
                    );
                  }
                  await configStore.deleteRetailSyndicationTargetByPartner(
                    db,
                    tenantId,
                    existing.partner,
                  );
                }
              }
            }
            for (const st of target.resources.retail_syndication_targets) {
              const existing = existingByPartner.get(st.partner);
              const prevConfig = currentTargetsByPartner.get(st.partner);
              if (existing && prevConfig && canonicalJson(prevConfig) === canonicalJson(st)) {
                continue;
              }
              const targetId = existing?.id ?? randomUUID();
              let credentialAction:
                | { readonly kind: "keep" }
                | { readonly kind: "clear" }
                | {
                    readonly kind: "replace";
                    readonly keyId: string;
                    readonly ciphertext: Buffer;
                    readonly iv: Buffer;
                    readonly tag: Buffer;
                  };
              if (st.auth_secret_ref === null) {
                credentialAction = { kind: "clear" };
              } else {
                const resolved = resolveSecret?.(tenantId, st.auth_secret_ref);
                if (resolved !== undefined) {
                  if (!isHeaderValueSafe(resolved)) {
                    throw new ConfigV1Error(
                      "INVALID_CREDENTIAL",
                      `Resolved credential for retail syndication partner "${st.partner}" is not a safe HTTP header value`,
                      400,
                    );
                  }
                  const sealed = sealSyndicationCredential(
                    keyring,
                    tenantId,
                    targetId,
                    st.partner,
                    resolved,
                  );
                  credentialAction = { kind: "replace", ...sealed };
                } else if (existing) {
                  const urlChanged = existing.endpointUrl !== st.endpoint_url;
                  const headerChanged = existing.authHeaderName !== st.auth_header_name;
                  const existingRef =
                    existing.credentialSecretRef ??
                    (existing.hasCredential
                      ? `custody:retail_syndication/${existing.partner}`
                      : null);
                  const refChanged = existingRef !== st.auth_secret_ref.$secretRef;
                  if (existing.hasCredential && (urlChanged || headerChanged || refChanged)) {
                    throw new ConfigV1Error(
                      "CREDENTIAL_REQUIRED_ON_CHANGE",
                      `Retail syndication target "${st.partner}" changed endpoint, auth header, or auth_secret_ref without a resolvable credential`,
                      400,
                      { partner: st.partner },
                    );
                  }
                  credentialAction = { kind: "keep" };
                } else {
                  credentialAction = { kind: "clear" };
                }
              }
              const written = await configStore.upsertRetailSyndicationTargetForConfig(
                db,
                tenantId,
                {
                  id: targetId,
                  partner: st.partner,
                  channel: st.channel,
                  transport: st.transport,
                  endpointUrl: st.endpoint_url,
                  partnerAccountId: st.partner_account_id,
                  authHeaderName: st.auth_header_name,
                  credentialSecretRef: st.auth_secret_ref?.$secretRef ?? null,
                  enabled: st.enabled,
                  credentialAction,
                },
                now,
              );
              if (!written) {
                throw new ConfigV1Error(
                  "SYNDICATION_TARGET_ADMIN_API_ONLY",
                  `Retail syndication partner "${st.partner}" has an sftp_direct target, which config cannot change; use the admin API`,
                  409,
                  { partner: st.partner },
                );
              }
            }
          }

          if (specified.has("ecosystem_integrations")) {
            const desired = target.resources.ecosystem_integrations;
            const desiredKinds = new Set(desired.map((e) => e.kind));
            for (const stored of state.storedIntegrationConnectors) {
              if (!desiredKinds.has(stored.kind)) {
                await integrationStore.deleteConnector(db, tenantId, stored.kind);
              }
            }
            const storedByKind = new Map(state.storedIntegrationConnectors.map((c) => [c.kind, c]));
            const currentByKind = new Map(
              current.resources.ecosystem_integrations.map((e) => [e.kind, e]),
            );
            for (const entry of desired) {
              const prev = currentByKind.get(entry.kind);
              if (prev && canonicalJson(prev) === canonicalJson(entry)) continue;
              const settings = parseIntegrationSettings(
                entry.kind,
                integrationSettingsFromV1(entry.kind, entry.settings),
              );
              const credential = integrationCredentialChange(
                keyring,
                tenantId,
                entry,
                storedByKind.get(entry.kind),
                resolveSecret,
              );
              // An enabled loyalty connector is what lets every surface promise points.
              if (entry.kind === "loyalty" && entry.enabled) {
                const readiness = await loyaltyConnectorReadiness(
                  db,
                  keyring,
                  tenantId,
                  settings as LoyaltySettings,
                  credential,
                );
                if (!readiness.ready) {
                  throw new ConfigV1Error(
                    "LOYALTY_CONNECTOR_NOT_READY",
                    `The loyalty integration cannot send an award (${readiness.reason})`,
                    400,
                    { kind: entry.kind, reason: readiness.reason },
                  );
                }
              }
              await integrationStore.upsertConnector(
                db,
                tenantId,
                { kind: entry.kind, enabled: entry.enabled, settings, credential },
                now,
              );
            }
          }
        }

        const afterState = plan.has_changes
          ? await readCurrentConfigInTx(db, tenantId, tenantHost)
          : state;
        const afterSafe = assertConfigDocumentWithinLimits(afterState.doc);
        if (!afterSafe.ok) {
          throw new ConfigV1Error("CONFIG_INVALID", afterSafe.issue.message, 400, {
            issues: [afterSafe.issue],
          });
        }
        const afterRevision = revisionForConfigDocument(afterState.doc);
        if (plan.has_changes && afterRevision !== plan.desired_revision) {
          throw new ConfigV1Error(
            "CONFIG_INVALID",
            `Applied configuration revision (${afterRevision}) did not converge to desired revision (${plan.desired_revision}).`,
            409,
          );
        }
        const receipt: ReviewsConfigApplyReceipt = {
          schema: REVIEWS_CONFIG_SCHEMA_ID,
          schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
          adapted_from: plan.adapted_from,
          dry_run: false,
          applied: plan.has_changes,
          idempotent_replay: false,
          revision: afterRevision,
          before_revision: plan.base_revision,
          after_revision: afterRevision,
          content_sha256: afterState.doc.content_sha256,
          plan,
          config: afterState.doc,
          rollback_snapshot: current,
        };
        if (Buffer.byteLength(JSON.stringify(receipt), "utf8") > MAX_CONFIG_RESPONSE_BYTES) {
          throw new ConfigV1Error(
            "CONFIG_INVALID",
            `Configuration apply receipt exceeds maximum response size (${MAX_CONFIG_RESPONSE_BYTES} bytes)`,
            400,
            {
              issues: [
                {
                  path: "$",
                  code: "STRUCTURE_LIMIT_EXCEEDED",
                  message: `Configuration apply receipt exceeds maximum response size (${MAX_CONFIG_RESPONSE_BYTES} bytes)`,
                },
              ],
            },
          );
        }

        if (idempotencyKeySha256) {
          await configStore.insertConfigApplyReceipt(db, {
            tenantId,
            idempotencyKeySha256,
            requestFingerprintSha256: fingerprint,
            planHash: plan.plan_hash,
            beforeRevision: plan.base_revision,
            afterRevision,
            afterContentSha256: afterState.doc.content_sha256,
            actorId: personActor.id,
            actorRole: personActor.role,
            receiptJson: receipt as unknown as Record<string, unknown>,
            now,
          });
        }

        return receipt;
      };
      if (dryRun) {
        return withRepeatableReadTenantTransaction(pool, tenantId, (db) => runInTx(db, null));
      }
      try {
        return await withTenantTransaction(pool, tenantId, (db) => runInTx(db, null), beforeCommit);
      } catch (error) {
        if (!(error instanceof UncheckedCouponProgram)) throw error;
        await requireCreatableCoupons(tenantId, error.program);
        const checked = canonicalJson(error.program);
        return withTenantTransaction(
          pool,
          tenantId,
          (db) => runInTx(db, checked),
          beforeCommit,
        ).catch((retryError: unknown) => {
          if (!(retryError instanceof UncheckedCouponProgram)) throw retryError;
          throw new ConfigV1Error(
            "REVISION_CONFLICT",
            "The incentive program changed while its coupon provider was checked. Diff again.",
            409,
          );
        });
      }
    },
  };
}
