import { ReviewError } from "./errors.ts";
import { assertSafeJsonStructure } from "./json-structure.ts";
import { err, ok, type Result } from "./result.ts";
import { FLAG_CHECKS, type FlagCheck } from "./screening.ts";

/** The most days a pending review may wait (D8). A longer wait is suppression in effect (§5.4). */
export const MAX_DEADLINE_DAYS = 14;

/** The longest decision target a policy may set: the auto-publish deadline in hours. */
export const MAX_DECISION_SLA_HOURS = MAX_DEADLINE_DAYS * 24;

export interface PublishPolicyConfig {
  readonly checks: Readonly<Record<FlagCheck, boolean>>;
  /**
   * When true, the `auto_publish` rule publishes a submitted review or revision in its submit
   * transaction if screening raised no flag. It never reads the rating or sentiment (465.7).
   */
  readonly auto_publish_clean: boolean;
  readonly decision_sla_hours: number;
  readonly deadline_days: number;
}

/**
 * Optional policy fields, kept off `PublishPolicyConfig` so exhaustive field validators over that
 * type (the admin client's) stay valid. Parsed and stored policies carry them when set; read them
 * with `policyOptions`.
 */
export interface PublishPolicyOptions {
  /**
   * When true, the `auto_publish` rule publishes a clean review only if its buyer is verified;
   * unverified reviews wait for a person. Alone it enables auto-publishing for verified buyers;
   * alongside `auto_publish_clean` it narrows that rule. It never reads the rating (465.7).
   */
  readonly auto_publish_verified_only?: boolean;
  /**
   * When true (default false), media waiting on a review that the `auto_publish` rule publishes
   * publishes with it instead of staying pending. Media that requires approval still waits.
   */
  readonly auto_publish_clean_media?: boolean;
  /** Tenant words the profanity check flags alongside the built-in list (whole word, any case). */
  readonly custom_profanity_words?: readonly string[];
}

export function policyOptions(config: PublishPolicyConfig): PublishPolicyOptions {
  return config as PublishPolicyConfig & PublishPolicyOptions;
}

export type PolicyError =
  | { readonly code: "policy_names_forbidden_signal"; readonly paths: readonly string[] }
  | { readonly code: "policy_invalid"; readonly issues: readonly string[] };

/** Words a moderation policy may never name (RV2 §0.3, 465.7(b)): rating and what stands in for it. */
const FORBIDDEN = new Set([
  "rating",
  "ratings",
  "rated",
  "star",
  "stars",
  "sentiment",
  "refund",
  "refunds",
  "refunded",
  "return",
  "returns",
  "returned",
  "ticket",
  "tickets",
  "satisfaction",
]);

function names(text: string): boolean {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .some((token) => FORBIDDEN.has(token));
}

export const MAX_CUSTOM_PROFANITY_WORDS = 200;
export const MAX_CUSTOM_PROFANITY_WORD_CHARS = 40;

export const MAX_SIGNAL_FINDINGS = 100;

/**
 * Paths of every key or string value that names a forbidden signal, at any depth, in document
 * order and at most `MAX_SIGNAL_FINDINGS` of them.
 */
export function findForbiddenSignals(input: unknown, path = ""): string[] {
  const safe = assertSafeJsonStructure(input);
  if (!safe.ok) throw new ReviewError("policy_invalid", { issues: [safe.issue.message] });
  const found: string[] = [];
  const stack: { readonly value: unknown; readonly path: string; readonly keyNamed: boolean }[] = [
    { value: input, path, keyNamed: false },
  ];
  while (stack.length > 0 && found.length < MAX_SIGNAL_FINDINGS) {
    const { value, path: here, keyNamed } = stack.pop()!;
    if (keyNamed) found.push(here);
    if (typeof value === "string") {
      if (!keyNamed && here !== "" && names(value)) found.push(here);
      continue;
    }
    const children: (typeof stack)[number][] = Array.isArray(value)
      ? value.map((item, index) => ({ value: item, path: `${here}[${index}]`, keyNamed: false }))
      : typeof value === "object" && value !== null
        ? Object.entries(value).map(([key, item]) => {
            const child = here === "" ? key : `${here}.${key}`;
            return { value: item, path: child, keyNamed: names(key) };
          })
        : [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function positiveInt(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

/** The boundary for a policy version. The lint on forbidden signals runs first. */
export function parsePublishPolicy(
  input: unknown,
): Result<PublishPolicyConfig & PublishPolicyOptions, PolicyError> {
  const safe = assertSafeJsonStructure(input);
  if (!safe.ok) return err({ code: "policy_invalid", issues: [safe.issue.message] });
  const paths = findForbiddenSignals(input);
  if (paths.length > 0) return err({ code: "policy_names_forbidden_signal", paths });

  const issues: string[] = [];
  if (!isRecord(input))
    return err({ code: "policy_invalid", issues: ["policy must be an object"] });
  const known = [
    "checks",
    "auto_publish_clean",
    "auto_publish_verified_only",
    "auto_publish_clean_media",
    "custom_profanity_words",
    "decision_sla_hours",
    "deadline_days",
  ];
  for (const key of Object.keys(input))
    if (!known.includes(key)) issues.push(`unknown key: ${key}`);

  const checks = input.checks;
  const parsedChecks: Partial<Record<FlagCheck, boolean>> = {};
  if (!isRecord(checks)) issues.push("checks must be an object");
  else {
    for (const check of FLAG_CHECKS) {
      const value = checks[check];
      if (typeof value === "boolean") parsedChecks[check] = value;
      else issues.push(`checks.${check} must be true or false`);
    }
    for (const key of Object.keys(checks)) {
      if (!(FLAG_CHECKS as readonly string[]).includes(key)) issues.push(`unknown check: ${key}`);
    }
  }
  if (typeof input.auto_publish_clean !== "boolean") {
    issues.push("auto_publish_clean must be true or false");
  }
  for (const key of ["auto_publish_verified_only", "auto_publish_clean_media"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") {
      issues.push(`${key} must be true or false`);
    }
  }
  const words = input.custom_profanity_words;
  if (words !== undefined) {
    if (!Array.isArray(words) || words.length > MAX_CUSTOM_PROFANITY_WORDS) {
      issues.push(
        `custom_profanity_words must be a list of at most ${MAX_CUSTOM_PROFANITY_WORDS} words`,
      );
    } else if (
      !words.every(
        (w) =>
          typeof w === "string" && w.trim() !== "" && w.length <= MAX_CUSTOM_PROFANITY_WORD_CHARS,
      )
    ) {
      issues.push(
        `custom_profanity_words entries must be non-empty text of at most ${MAX_CUSTOM_PROFANITY_WORD_CHARS} characters`,
      );
    }
  }
  if (!positiveInt(input.decision_sla_hours, MAX_DECISION_SLA_HOURS)) {
    issues.push(`decision_sla_hours must be a whole number from 1 to ${MAX_DECISION_SLA_HOURS}`);
  }
  if (!positiveInt(input.deadline_days, MAX_DEADLINE_DAYS)) {
    issues.push(`deadline_days must be a whole number from 1 to ${MAX_DEADLINE_DAYS}`);
  }
  if (issues.length > 0) return err({ code: "policy_invalid", issues });

  return ok({
    checks: parsedChecks as Record<FlagCheck, boolean>,
    auto_publish_clean: input.auto_publish_clean as boolean,
    ...(input.auto_publish_verified_only !== undefined
      ? { auto_publish_verified_only: input.auto_publish_verified_only as boolean }
      : {}),
    ...(input.auto_publish_clean_media !== undefined
      ? { auto_publish_clean_media: input.auto_publish_clean_media as boolean }
      : {}),
    ...(words !== undefined
      ? { custom_profanity_words: (words as string[]).map((w) => w.trim()) }
      : {}),
    decision_sla_hours: input.decision_sla_hours as number,
    deadline_days: input.deadline_days as number,
  });
}

export const DEFAULT_PUBLISH_POLICY: PublishPolicyConfig = {
  checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
  auto_publish_clean: false,
  decision_sla_hours: 48,
  deadline_days: MAX_DEADLINE_DAYS,
};
