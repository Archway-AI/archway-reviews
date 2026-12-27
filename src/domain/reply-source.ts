import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { isUuid, sameId } from "./uuid.ts";

export interface ReplySource {
  readonly revision: number;
  readonly decisionId: string;
}

export function parseReplySource(raw: unknown): ReplySource {
  if (
    !isRecord(raw) ||
    Object.keys(raw).length !== 2 ||
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 1 ||
    raw.revision > 2147483647 ||
    typeof raw.decisionId !== "string" ||
    !isUuid(raw.decisionId)
  )
    throw new ReviewError("invalid_command", { field: "expectedSource" });
  return { revision: raw.revision, decisionId: raw.decisionId };
}

export function assertReplySource(expected: ReplySource, actual: ReplySource): void {
  if (expected.revision !== actual.revision || !sameId(expected.decisionId, actual.decisionId))
    throw new ReviewError("stale_revision");
}
