import { createHash } from "node:crypto";
import { ReviewError } from "./errors.ts";
import {
  DEFAULT_PUBLISH_POLICY,
  isRecord,
  parsePublishPolicy,
  policyOptions,
  type PublishPolicyConfig,
} from "./policy.ts";
import { FLAG_CHECKS } from "./screening.ts";
import { isUuid } from "./uuid.ts";

const SCHEMA = "archway.reviews.config.v1";

type PolicyPatch = Partial<Omit<PublishPolicyConfig, "checks">> & {
  readonly checks?: Partial<PublishPolicyConfig["checks"]>;
};

export interface ReviewsConfig<T extends PolicyPatch = PolicyPatch> {
  readonly schema: typeof SCHEMA;
  readonly publish_policy: T;
}

export interface ConfigExport {
  readonly tenant_id: string;
  readonly revision: number;
  readonly config: ReviewsConfig<PublishPolicyConfig>;
}

export interface ConfigApproval {
  readonly tenant_id: string;
  readonly base_revision: number;
  readonly plan_hash: string;
}

type ChangeValue = number | boolean | readonly string[] | null;
interface Change {
  readonly path: string;
  readonly before: ChangeValue;
  readonly after: ChangeValue;
}
export interface ConfigPlan extends ConfigApproval {
  readonly changes: readonly Change[];
  readonly desired: ReviewsConfig<PublishPolicyConfig>;
}

function invalid(issue: string): never {
  throw new ReviewError("policy_invalid", { issues: [issue] });
}

export function checkedPolicy(raw: unknown): PublishPolicyConfig {
  const parsed = parsePublishPolicy(raw);
  if (!parsed.ok) throw new ReviewError(parsed.error.code, parsed.error);
  return parsed.value;
}

function policyInput(raw: unknown) {
  if (
    !isRecord(raw) ||
    raw.schema !== SCHEMA ||
    !isRecord(raw.publish_policy) ||
    Object.keys(raw).length !== 2
  )
    invalid("Expected " + SCHEMA + " with publish_policy");
  return raw.publish_policy;
}

function readPolicy(raw: unknown, base: PublishPolicyConfig): PublishPolicyConfig {
  const patch = policyInput(raw);
  const next = { ...base, ...patch };
  if (isRecord(patch.checks)) next.checks = { ...base.checks, ...patch.checks };
  return checkedPolicy(next);
}

export function validateConfig(raw: unknown): void {
  readPolicy(raw, DEFAULT_PUBLISH_POLICY);
}

export function exportConfig(tenantId: string, version: number, policy: unknown): ConfigExport {
  if (
    typeof tenantId !== "string" ||
    !isUuid(tenantId) ||
    !Number.isSafeInteger(version) ||
    version < 1
  )
    invalid("Expected a tenant UUID and positive revision");
  return {
    tenant_id: tenantId,
    revision: version,
    config: { schema: SCHEMA, publish_policy: checkedPolicy(policy) },
  };
}

export function parseExport(raw: unknown): ConfigExport {
  if (
    !isRecord(raw) ||
    typeof raw.tenant_id !== "string" ||
    typeof raw.revision !== "number" ||
    Object.keys(raw).length !== 3
  )
    invalid("Expected an export with tenant_id, revision and config");
  return exportConfig(raw.tenant_id, raw.revision, policyInput(raw.config));
}

export function diffConfig(current: ConfigExport, raw: unknown): ConfigPlan {
  const prior = current.config.publish_policy;
  const next = readPolicy(raw, prior);
  const desired = { schema: SCHEMA, publish_policy: next } as const;
  const changes: Change[] = [];
  function compare(path: string, before: ChangeValue, after: ChangeValue) {
    if (JSON.stringify(before) !== JSON.stringify(after))
      changes.push({ path: "publish_policy." + path, before, after });
  }
  for (const key of FLAG_CHECKS) compare("checks." + key, prior.checks[key], next.checks[key]);
  for (const key of ["auto_publish_clean", "decision_sla_hours", "deadline_days"] as const)
    compare(key, prior[key], next[key]);
  const [priorOptions, nextOptions] = [policyOptions(prior), policyOptions(next)];
  for (const key of [
    "auto_publish_verified_only",
    "auto_publish_clean_media",
    "custom_profanity_words",
  ] as const)
    compare(key, priorOptions[key] ?? null, nextOptions[key] ?? null);
  return {
    tenant_id: current.tenant_id,
    base_revision: current.revision,
    plan_hash: createHash("sha256")
      .update(JSON.stringify([current, desired]))
      .digest("hex"),
    changes,
    desired,
  };
}
