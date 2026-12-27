import type { Actor } from "../domain/actor.ts";
import {
  CONFIG_ADAPTER_CONTRACT_VERSION,
  ConfigAdapterError,
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  assertPlanPreconditions,
  assertValidTenantContext,
  isConfigAdapterError,
  type ApplyResult,
  type ConfigAdapter,
  type ConfigAdapterBinding,
  type ConfigAdapterErrorCode,
  type ConfigApplyOptions,
  type ConfigPlanEnvelope,
  type ConfigPlanOptions,
  type ConfigPrincipal,
  type TenantContext,
} from "../domain/config-kit/adapter.ts";
import { verifyConfigEnvelope } from "../domain/config-kit/envelope.ts";
import { hasLoneSurrogate } from "../domain/config-kit/internal.ts";
import {
  MAX_JSON_DEPTH,
  MAX_JSON_NODES,
  PLAN_HASH_PATTERN,
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  REVIEWS_SECRET_REF_SCHEMES,
  REVISION_PATTERN,
  diffReviewsConfigV1,
  isPlainObject,
  revisionForConfigDocument,
  scanValueForRawSecrets,
  validateReviewsConfigV1,
  type ReviewsConfigDiffPlan,
  type ReviewsConfigDocumentV1,
} from "../domain/config-v1.ts";
import { isUuid } from "../domain/uuid.ts";
import { ConfigV1Error, type ReviewsConfigService } from "./config-v1.ts";

export {
  CONFIG_ADAPTER_CONTRACT_VERSION,
  ConfigAdapterError,
  isConfigAdapterError,
  type ApplyResult,
  type ConfigAdapter,
  type ConfigAdapterBinding,
  type ConfigAdapterErrorCode,
  type ConfigApplyOptions,
  type ConfigPlanEnvelope,
  type ConfigPlanOptions,
  type ConfigPrincipal,
  type TenantContext,
};

export interface ReviewsConfigAdapterPlanRaw {
  readonly plan: ReviewsConfigDiffPlan;
  readonly desired: ReviewsConfigDocumentV1;
  readonly current: ReviewsConfigDocumentV1;
}

export const REVIEWS_CONFIG_ADAPTER_BINDING: ConfigAdapterBinding = Object.freeze({
  contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
  appSlug: "reviews",
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  configVersion: REVIEWS_CONFIG_SCHEMA_VERSION,
});

const REVIEWS_ADAPTER_STATUS_CODES: Readonly<Record<ConfigAdapterErrorCode, number>> =
  Object.freeze({
    VALIDATION_FAILED: 400,
    UNSUPPORTED_SCHEMA_VERSION: 400,
    SECRET_DETECTED: 400,
    TENANT_MISMATCH: 403,
    STALE_PLAN: 409,
    DESTRUCTIVE_NOT_AUTHORIZED: 403,
    WRITE_FORBIDDEN: 403,
    IDEMPOTENCY_CONFLICT: 409,
  });

const REVIEWS_ADAPTER_SAFE_MESSAGES: Readonly<Record<ConfigAdapterErrorCode, string>> =
  Object.freeze({
    VALIDATION_FAILED: "Reviews configuration validation failed.",
    UNSUPPORTED_SCHEMA_VERSION:
      "Config schema or schema version is not supported by the Reviews adapter.",
    SECRET_DETECTED:
      "Plaintext secret or forbidden secret field detected; raw secret values are never echoed.",
    TENANT_MISMATCH: "Config plan tenant does not match the active tenant context.",
    STALE_PLAN: "Config plan is missing required revision/hash fields or is stale.",
    DESTRUCTIVE_NOT_AUTHORIZED:
      "Destructive config apply requires an authorized person principal with explicit confirmation.",
    WRITE_FORBIDDEN: "Principal is not authorized to mutate configuration for this tenant.",
    IDEMPOTENCY_CONFLICT:
      "Idempotency key was already used with a different configuration apply payload.",
  });

function reviewsAdapterError(code: ConfigAdapterErrorCode): ConfigAdapterError {
  return new ConfigAdapterError(code, REVIEWS_ADAPTER_SAFE_MESSAGES[code], {
    statusCode: REVIEWS_ADAPTER_STATUS_CODES[code],
  });
}

function normalizeReviewsAdapterError(err: unknown): ConfigAdapterError {
  if (isConfigAdapterError(err)) {
    return reviewsAdapterError(err.code);
  }
  return reviewsAdapterError("VALIDATION_FAILED");
}

function assertValidReviewsTenantContext(ctx: TenantContext): void {
  try {
    assertValidTenantContext(ctx);
  } catch (err) {
    throw normalizeReviewsAdapterError(err);
  }
  if (!isUuid(ctx.tenantId)) {
    throw reviewsAdapterError("VALIDATION_FAILED");
  }
}

function toReviewsActor(principal: ConfigPrincipal): Actor {
  if (principal.actorKind === "person") {
    return {
      kind: "person",
      id: principal.actorId,
      role: principal.canWrite ? "lead" : "moderator",
    };
  }
  return {
    kind: "agent",
    id: principal.actorId,
  };
}

function buildPlanEnvelope(
  tenantId: string,
  desired: ReviewsConfigDocumentV1,
  current: ReviewsConfigDocumentV1,
  diff: ReviewsConfigDiffPlan,
): ConfigPlanEnvelope<ReviewsConfigAdapterPlanRaw> {
  return {
    tenantId,
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    configVersion: REVIEWS_CONFIG_SCHEMA_VERSION,
    observedRevision: diff.base_revision,
    desiredContentSha256: desired.content_sha256,
    planHash: diff.plan_hash,
    prune: diff.prune,
    hasChanges: diff.has_changes,
    destructiveCount: diff.summary.delete,
    raw: {
      plan: diff,
      desired,
      current,
    },
  };
}

function validateReviewsDocumentForAdapter(input: unknown): ReviewsConfigDocumentV1 {
  if (!isPlainObject(input)) {
    throw reviewsAdapterError("VALIDATION_FAILED");
  }
  try {
    assertConfigSchemaAndVersion(input, REVIEWS_CONFIG_ADAPTER_BINDING);
  } catch (err) {
    throw normalizeReviewsAdapterError(err);
  }
  try {
    assertNoAdapterSecrets(input, {
      allowedSchemes: REVIEWS_SECRET_REF_SCHEMES,
      maxDepth: MAX_JSON_DEPTH,
      maxValues: MAX_JSON_NODES,
    });
  } catch (err) {
    throw normalizeReviewsAdapterError(err);
  }

  const checked = validateReviewsConfigV1(input);
  if (!checked.valid || !checked.canonical) {
    if (checked.issues.some((issue) => issue.code === "RAW_SECRET_FORBIDDEN")) {
      throw reviewsAdapterError("SECRET_DETECTED");
    }
    if (
      checked.issues.some(
        (issue) => issue.code === "INVALID_SCHEMA" || issue.code === "INVALID_SCHEMA_VERSION",
      )
    ) {
      throw reviewsAdapterError("UNSUPPORTED_SCHEMA_VERSION");
    }
    throw reviewsAdapterError("VALIDATION_FAILED");
  }

  const verified = verifyConfigEnvelope(checked.canonical, {
    expectedSchema: REVIEWS_CONFIG_SCHEMA_ID,
  });
  if (!verified.ok) {
    throw reviewsAdapterError("VALIDATION_FAILED");
  }

  if (scanValueForRawSecrets(checked.canonical).length > 0) {
    throw reviewsAdapterError("SECRET_DETECTED");
  }

  return checked.canonical;
}

function mapConfigV1Error(err: ConfigV1Error): ConfigAdapterError {
  switch (err.code) {
    case "REVISION_CONFLICT":
    case "PLAN_HASH_CONFLICT":
      return reviewsAdapterError("STALE_PLAN");
    case "DESTRUCTIVE_NOT_AUTHORIZED":
      return reviewsAdapterError("DESTRUCTIVE_NOT_AUTHORIZED");
    case "IDEMPOTENCY_CONFLICT":
      return reviewsAdapterError("IDEMPOTENCY_CONFLICT");
    case "ACTOR_NOT_ALLOWED":
      return reviewsAdapterError("WRITE_FORBIDDEN");
    case "SECRET_DETECTED":
    case "RAW_SECRET_FORBIDDEN":
      return reviewsAdapterError("SECRET_DETECTED");
    case "UNSUPPORTED_SCHEMA_VERSION":
      return reviewsAdapterError("UNSUPPORTED_SCHEMA_VERSION");
    default:
      return reviewsAdapterError("VALIDATION_FAILED");
  }
}

export function createReviewsConfigAdapter(
  configV1: ReviewsConfigService,
): ConfigAdapter<ReviewsConfigDocumentV1, ReviewsConfigAdapterPlanRaw> {
  return {
    contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
    appSlug: "reviews",
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    configVersion: REVIEWS_CONFIG_SCHEMA_VERSION,

    validate(input: unknown): ReviewsConfigDocumentV1 {
      return validateReviewsDocumentForAdapter(input);
    },

    async export(ctx: TenantContext): Promise<ReviewsConfigDocumentV1> {
      const ctxSnapshot: TenantContext = Object.freeze({
        tenantId: ctx.tenantId,
        surface: ctx.surface,
        ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
        principal: Object.freeze({
          actorId: ctx.principal.actorId,
          actorKind: ctx.principal.actorKind,
          role: ctx.principal.role,
          canWrite: ctx.principal.canWrite === true,
          canApplyDestructive: ctx.principal.canApplyDestructive === true,
        }),
      });
      assertValidReviewsTenantContext(ctxSnapshot);
      const tenantId = ctxSnapshot.tenantId;
      const actor = toReviewsActor(ctxSnapshot.principal);
      try {
        const exported = await configV1.exportConfigV1(tenantId, actor);
        assertNoAdapterSecrets(exported.config, {
          allowedSchemes: REVIEWS_SECRET_REF_SCHEMES,
          maxDepth: MAX_JSON_DEPTH,
          maxValues: MAX_JSON_NODES,
        });
        if (scanValueForRawSecrets(exported.config).length > 0) {
          throw reviewsAdapterError("SECRET_DETECTED");
        }
        return exported.config;
      } catch (err) {
        if (isConfigAdapterError(err)) throw normalizeReviewsAdapterError(err);
        if (err instanceof ConfigV1Error) throw mapConfigV1Error(err);
        throw err;
      }
    },

    async plan(
      ctx: TenantContext,
      desired: ReviewsConfigDocumentV1,
      options: ConfigPlanOptions = {},
    ): Promise<ConfigPlanEnvelope<ReviewsConfigAdapterPlanRaw>> {
      // REV-7K-P1-04: Snapshot tenantId, principal, and prune synchronously BEFORE the first await.
      const ctxSnapshot: TenantContext = Object.freeze({
        tenantId: ctx.tenantId,
        surface: ctx.surface,
        ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
        principal: Object.freeze({
          actorId: ctx.principal.actorId,
          actorKind: ctx.principal.actorKind,
          role: ctx.principal.role,
          canWrite: ctx.principal.canWrite === true,
          canApplyDestructive: ctx.principal.canApplyDestructive === true,
        }),
      });
      const prune = options.prune === true;
      assertValidReviewsTenantContext(ctxSnapshot);
      const tenantId = ctxSnapshot.tenantId;
      const actor = toReviewsActor(ctxSnapshot.principal);
      const validatedDesired = validateReviewsDocumentForAdapter(desired);
      try {
        const exported = await configV1.exportConfigV1(tenantId, actor);
        const diff = await configV1.diffConfigV1(tenantId, validatedDesired, {
          prune,
          actor,
        });
        return buildPlanEnvelope(tenantId, validatedDesired, exported.config, diff);
      } catch (err) {
        if (isConfigAdapterError(err)) throw normalizeReviewsAdapterError(err);
        if (err instanceof ConfigV1Error) throw mapConfigV1Error(err);
        throw err;
      }
    },

    async apply(
      ctx: TenantContext,
      plan: ConfigPlanEnvelope<ReviewsConfigAdapterPlanRaw>,
      options: ConfigApplyOptions = {},
    ): Promise<ApplyResult<ReviewsConfigDocumentV1>> {
      const ctxSnapshot: TenantContext = Object.freeze({
        tenantId: ctx.tenantId,
        surface: ctx.surface,
        ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
        principal: Object.freeze({
          actorId: ctx.principal.actorId,
          actorKind: ctx.principal.actorKind,
          role: ctx.principal.role,
          canWrite: ctx.principal.canWrite === true,
          canApplyDestructive: ctx.principal.canApplyDestructive === true,
        }),
      });
      const dryRun = options.dryRun === true;
      const authorizeDestructive = options.authorizeDestructive === true;
      const observedRevision = plan.observedRevision;
      const planHash = plan.planHash;
      const prune = plan.prune === true;
      const desiredContentSha256 = plan.desiredContentSha256;

      assertValidReviewsTenantContext(ctxSnapshot);

      try {
        assertPlanPreconditions(ctxSnapshot, REVIEWS_CONFIG_ADAPTER_BINDING, plan, {
          dryRun,
          authorizeDestructive,
        });
      } catch (err) {
        throw normalizeReviewsAdapterError(err);
      }

      if (
        typeof observedRevision !== "string" ||
        hasLoneSurrogate(observedRevision) ||
        !REVISION_PATTERN.test(observedRevision) ||
        typeof planHash !== "string" ||
        hasLoneSurrogate(planHash) ||
        !PLAN_HASH_PATTERN.test(planHash)
      ) {
        throw reviewsAdapterError("STALE_PLAN");
      }

      const rawDesired = isPlainObject(plan.raw) ? plan.raw.desired : undefined;
      if (!isPlainObject(rawDesired)) {
        throw reviewsAdapterError("STALE_PLAN");
      }

      const validatedDesired = validateReviewsDocumentForAdapter(structuredClone(rawDesired));
      if (validatedDesired.content_sha256 !== desiredContentSha256) {
        throw reviewsAdapterError("STALE_PLAN");
      }

      // Fail closed immediately on a self-inconsistent or tampered caller plan envelope
      // (e.g., tampered destructiveCount: 0 with unchanged planHash/raw) before delegating
      // to authoritative live-DB locked-tx reconstruction in configV1.applyConfigV1.
      const rawCurrent = isPlainObject(plan.raw) ? plan.raw.current : undefined;
      if (isPlainObject(rawCurrent)) {
        const checkedCurrent = validateReviewsConfigV1(structuredClone(rawCurrent));
        if (
          !checkedCurrent.valid ||
          !checkedCurrent.canonical ||
          revisionForConfigDocument(checkedCurrent.canonical) !== observedRevision
        ) {
          throw reviewsAdapterError("STALE_PLAN");
        }
        const localDiff = diffReviewsConfigV1(checkedCurrent.canonical, validatedDesired, {
          tenantId: ctxSnapshot.tenantId,
          prune,
        });
        if (
          localDiff.plan_hash !== planHash ||
          localDiff.summary.delete !== plan.destructiveCount ||
          localDiff.has_changes !== plan.hasChanges
        ) {
          throw reviewsAdapterError("STALE_PLAN");
        }
      }

      const planSnapshot: ConfigPlanEnvelope<ReviewsConfigAdapterPlanRaw> = Object.freeze({
        tenantId: plan.tenantId,
        schema: plan.schema,
        configVersion: plan.configVersion,
        observedRevision,
        desiredContentSha256,
        planHash,
        prune,
        hasChanges: plan.hasChanges,
        destructiveCount: plan.destructiveCount,
        raw: plan.raw,
      });

      const tenantId = ctxSnapshot.tenantId;
      const actor = toReviewsActor(ctxSnapshot.principal);

      // For non-mutating dry-run under an agent principal, omit empty person-only
      // section arrays from the canonical envelope so Reviews' person-only section
      // gate allows safe dry-runs on tenants with no person-only resources while
      // still rejecting any non-empty person-only proposals and enforcing redaction.
      let serviceDesiredInput: unknown = validatedDesired;
      if (
        dryRun &&
        ctxSnapshot.principal.actorKind === "agent" &&
        validatedDesired.resources.outbound_webhooks.length === 0 &&
        validatedDesired.resources.retail_syndication_targets.length === 0 &&
        validatedDesired.resources.ecosystem_integrations.length === 0
      ) {
        const {
          outbound_webhooks: _ow,
          retail_syndication_targets: _rs,
          ecosystem_integrations: _ei,
          ...agentSafeResources
        } = validatedDesired.resources;
        serviceDesiredInput = {
          schema: validatedDesired.schema,
          schema_version: validatedDesired.schema_version,
          resources: agentSafeResources,
        };
      }

      try {
        const receipt = await configV1.applyConfigV1(tenantId, actor, serviceDesiredInput, {
          dryRun,
          prune,
          expectedRevision: observedRevision,
          planHash,
          ...(ctxSnapshot.idempotencyKey !== undefined
            ? { idempotencyKey: ctxSnapshot.idempotencyKey }
            : {}),
          canApplyDestructive: ctxSnapshot.principal.canApplyDestructive,
          authorizeDestructive,
          verifyReconstructedPlan: (reconstructedDiff) => {
            const expectedPlan = buildPlanEnvelope(
              tenantId,
              validatedDesired,
              reconstructedDiff.effective_desired,
              reconstructedDiff,
            );
            try {
              assertPlanPreconditions(ctxSnapshot, REVIEWS_CONFIG_ADAPTER_BINDING, planSnapshot, {
                dryRun,
                authorizeDestructive,
                expectedPlan,
              });
            } catch (err) {
              throw normalizeReviewsAdapterError(err);
            }
          },
        });
        return {
          applied: receipt.applied,
          dryRun: receipt.dry_run,
          idempotentReplay: receipt.idempotent_replay,
          beforeRevision: receipt.before_revision,
          afterRevision: receipt.after_revision,
          planHash: receipt.plan.plan_hash,
          effectiveConfig: receipt.config,
        };
      } catch (err) {
        if (isConfigAdapterError(err)) throw normalizeReviewsAdapterError(err);
        if (err instanceof ConfigV1Error) throw mapConfigV1Error(err);
        throw err;
      }
    },
  };
}
