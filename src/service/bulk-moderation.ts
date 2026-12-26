import type { Actor } from "../domain/actor.ts";
import { hasNul } from "../domain/content.ts";
import type { DecisionRecord } from "../domain/decision.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import {
  REASON_INFO,
  REJECTION_REASONS,
  displayEvidence,
  type RejectionReason,
} from "../domain/reasons.ts";
import { isUuid } from "../domain/uuid.ts";
import type { ReviewCore } from "./review-core.ts";

export const MAX_BULK_ITEMS = 50;
/** Leaves room for `:<reviewId>` within the 200 characters `decide` takes as a command id. */
export const MAX_BULK_COMMAND_ID_CHARS = 163;
export const BULK_REASONS: readonly RejectionReason[] = REJECTION_REASONS.filter(
  (reason) => REASON_INFO[reason].bulk,
);
export function requireBulkModerator(
  actor: Actor,
): asserts actor is Extract<Actor, { kind: "person" }> {
  if (actor.kind !== "person" || (actor.role !== "lead" && actor.role !== "moderator"))
    throw new ReviewError("actor_not_allowed");
}

/** `resolve` finds a flag on the server; `refused` is evidence of a kind bulk reject never takes. */
type BulkEvidence =
  | { readonly kind: "flag"; readonly flagId: string }
  | { readonly kind: "resolve" }
  | { readonly kind: "refused" };

interface BulkItem {
  readonly reviewId: string;
  readonly expectedRevision: number;
  readonly evidence: BulkEvidence;
}

type BulkDecideCommand =
  | {
      readonly action: "publish";
      readonly requireNoPendingMedia?: true;
      readonly commandId: string;
      readonly items: readonly BulkItem[];
    }
  | {
      readonly action: "reject";
      readonly reason: RejectionReason;
      readonly commandId: string;
      readonly items: readonly BulkItem[];
    };

export interface BulkDecideResult {
  readonly succeeded: readonly { readonly reviewId: string; readonly decision: DecisionRecord }[];
  readonly failed: readonly {
    readonly reviewId: string;
    readonly code: string;
    readonly message: string;
  }[];
}

/** A reject reason that needs a person's judgment per review (R7a). Callers answer 400. */
export class BulkReasonRefusal extends Error {
  readonly code = "reason_not_bulk_allowed";
  readonly detail: { readonly reason: RejectionReason; readonly bulkReasons: readonly string[] };

  constructor(reason: RejectionReason) {
    super(`reason_not_bulk_allowed: ${reason}`);
    this.name = "BulkReasonRefusal";
    this.detail = { reason, bulkReasons: BULK_REASONS };
  }
}

const EXPECTED = {
  expected:
    "{ action, reason?, requireNoPendingMedia?, commandId, items: [{ reviewId, expectedRevision, evidence? }] }",
};
const TOP_KEYS = ["action", "reason", "requireNoPendingMedia", "commandId", "items"];
const ITEM_KEYS = ["reviewId", "expectedRevision", "evidence"];

const invalid = (field: string, extra: Record<string, unknown> = {}) =>
  new ReviewError("invalid_command", { field, ...extra, ...EXPECTED });

const unknownKey = (record: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(record).find((key) => !allowed.includes(key));

function parseEvidence(raw: unknown, field: string): BulkEvidence {
  if (raw === undefined) return { kind: "resolve" };
  if (!isRecord(raw) || typeof raw.kind !== "string") throw invalid(field);
  if (raw.kind !== "flag") return { kind: "refused" };
  if (unknownKey(raw, ["kind", "flagId"]) !== undefined) return { kind: "refused" };
  if (typeof raw.flagId !== "string" || raw.flagId === "" || hasNul(raw.flagId)) {
    throw invalid(`${field}.flagId`);
  }
  return { kind: "flag", flagId: raw.flagId };
}

function parseItems(raw: unknown, action: "publish" | "reject"): BulkItem[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_BULK_ITEMS) {
    throw invalid("items", { min: 1, max: MAX_BULK_ITEMS });
  }
  const seen = new Set<string>();
  return raw.map((entry: unknown, index) => {
    const at = `items[${index}]`;
    if (!isRecord(entry)) throw invalid(at);
    const extra = unknownKey(entry, ITEM_KEYS);
    if (extra !== undefined) throw new ReviewError("unknown_field", { field: `${at}.${extra}` });
    const { reviewId, expectedRevision } = entry;
    if (typeof reviewId !== "string" || reviewId === "" || hasNul(reviewId)) {
      throw invalid(`${at}.reviewId`);
    }
    const key = reviewId.toLowerCase();
    if (seen.has(key)) throw invalid(`${at}.reviewId`, { duplicate: reviewId });
    seen.add(key);
    if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision)) {
      throw invalid(`${at}.expectedRevision`);
    }
    if (expectedRevision < 1) throw invalid(`${at}.expectedRevision`);
    if (action === "publish" && entry.evidence !== undefined) throw invalid(`${at}.evidence`);
    return {
      reviewId,
      expectedRevision,
      evidence: parseEvidence(entry.evidence, `${at}.evidence`),
    };
  });
}

/** Raw body → command. Every shape problem is refused here, before any write. */
export function parseBulkDecide(raw: unknown): BulkDecideCommand {
  if (!isRecord(raw)) throw invalid("");
  const extra = unknownKey(raw, TOP_KEYS);
  if (extra !== undefined) throw new ReviewError("unknown_field", { field: extra });
  const { action, reason, commandId, requireNoPendingMedia } = raw;
  if (action !== "publish" && action !== "reject") {
    throw invalid("action", { actions: ["publish", "reject"] });
  }
  if (
    typeof commandId !== "string" ||
    commandId.trim() === "" ||
    commandId.length > MAX_BULK_COMMAND_ID_CHARS ||
    hasNul(commandId)
  ) {
    throw invalid("commandId", { maxLength: MAX_BULK_COMMAND_ID_CHARS });
  }
  if (
    requireNoPendingMedia !== undefined &&
    (action !== "publish" || requireNoPendingMedia !== true)
  )
    throw invalid("requireNoPendingMedia");
  if (action === "publish") {
    if (reason !== undefined) throw invalid("reason");
    const items = parseItems(raw.items, action);
    if (requireNoPendingMedia) {
      if (items.length !== 1) throw invalid("items", { min: 1, max: 1 });
      return { action, commandId, items, requireNoPendingMedia: true };
    }
    return { action, commandId, items };
  }
  const known = REJECTION_REASONS.find((candidate) => candidate === reason);
  if (known === undefined) throw invalid("reason", { bulkReasons: BULK_REASONS });
  if (!REASON_INFO[known].bulk) throw new BulkReasonRefusal(known);
  return { action, reason: known, commandId, items: parseItems(raw.items, action) };
}

export type BulkModerationCore = Pick<ReviewCore, "decide" | "moderationItem">;

/** The pending revision's flag of a check the reason accepts: an upheld one first, then an open one. */
async function resolveFlagId(
  core: BulkModerationCore,
  tenantId: string,
  item: BulkItem,
  reason: RejectionReason,
): Promise<string | undefined> {
  const waiting = await core.moderationItem(tenantId, item.reviewId).catch((error: unknown) => {
    if (error instanceof ReviewError && error.code === "not_found") return undefined;
    throw error;
  });
  const pending = waiting?.review.pending;
  if (pending?.n !== item.expectedRevision) return undefined;
  const checks = REASON_INFO[reason].flagChecks;
  const usable = pending.flags.filter(
    (flag) => checks.includes(flag.check) && flag.status !== "cleared",
  );
  return (usable.find((flag) => flag.status === "upheld") ?? usable[0])?.id;
}

const NO_FLAG = "unresolved";

async function decideItem(
  core: BulkModerationCore,
  tenantId: string,
  command: BulkDecideCommand,
  item: BulkItem,
  actor: Extract<Actor, { kind: "person" }>,
): Promise<DecisionRecord> {
  if (!isUuid(item.reviewId)) throw new ReviewError("not_found");
  const commandId = `${command.commandId}:${item.reviewId}`;
  const revision = item.expectedRevision;
  if (command.action === "publish") {
    return core.decide(
      tenantId,
      item.reviewId,
      { action: "publish", revision },
      actor,
      commandId,
      command.requireNoPendingMedia ? "no_pending_media" : undefined,
    );
  }
  if (item.evidence.kind === "refused") throw new ReviewError("evidence_kind_not_allowed");
  const flagId =
    item.evidence.kind === "flag"
      ? item.evidence.flagId
      : await resolveFlagId(core, tenantId, item, command.reason);
  try {
    return await core.decide(
      tenantId,
      item.reviewId,
      {
        action: "reject",
        revision,
        reason: command.reason,
        evidence: { kind: "flag", flagId: flagId ?? NO_FLAG },
      },
      actor,
      commandId,
    );
  } catch (error) {
    // With no flag to cite, `decide` still replays this command's earlier decision from its id.
    // Reaching the evidence check instead means no flag backs the reason.
    if (flagId === undefined && error instanceof ReviewError && error.code === "flag_not_found") {
      throw new ReviewError("evidence_required");
    }
    throw error;
  }
}

const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  not_found: "The review was not found.",
  stale_revision: "The review changed after it was read. Read it again before deciding.",
  illegal_transition: "The review is not in a state this action applies to.",
  no_pending_revision: "The review has no revision waiting for a decision.",
  pending_media: "Review the pending attachments in the queue before publishing.",
  command_conflict: "This command id was already used for a different decision.",
  evidence_required: "No open or upheld flag of a check this reason accepts is on the review.",
  evidence_kind_not_allowed: "A bulk reject cites a flag as its evidence, nothing else.",
  flag_not_found: "The cited flag is not on the revision being decided.",
  flag_check_mismatch: "The cited flag's check does not match the reason.",
  flag_cleared: "The cited flag was cleared.",
  internal_error: "The decision could not be recorded.",
};

/**
 * Bulk publish or reject (16 CFR 465): person-only, rating-blind, one `decide` per review in
 * order. Each review gets its own immutable decision, idempotent on `commandId:reviewId`. A
 * refused review is listed in `failed` and never stops the others.
 */
export async function bulkDecide(
  core: BulkModerationCore,
  tenantId: string,
  raw: unknown,
  actor: Actor,
): Promise<BulkDecideResult> {
  requireBulkModerator(actor);
  const command = parseBulkDecide(raw);
  const succeeded: BulkDecideResult["succeeded"][number][] = [];
  const failed: BulkDecideResult["failed"][number][] = [];
  for (const item of command.items) {
    try {
      const record = await decideItem(core, tenantId, command, item, actor);
      succeeded.push({
        reviewId: item.reviewId,
        decision: { ...record, evidence: displayEvidence(record.evidence) },
      });
    } catch (error) {
      const code = error instanceof ReviewError ? error.code : "internal_error";
      failed.push({ reviewId: item.reviewId, code, message: FAILURE_MESSAGES[code] ?? code });
    }
  }
  return { succeeded, failed };
}
