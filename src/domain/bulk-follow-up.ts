import { ReviewError } from "./errors.ts";
import { isUuid } from "./uuid.ts";
import { validTag } from "./review-follow-up.ts";
export const FOLLOW_UP_LIMIT = 1000;
export const FOLLOW_UP_ACTIONS = ["add_tag", "remove_tag", "escalate", "resolve"] as const;
export type FollowUpAction = (typeof FOLLOW_UP_ACTIONS)[number];
export interface BulkFollowUpRequest {
  action: FollowUpAction;
  tag?: string;
  exclude: string[];
  confirm?: string;
}
export interface BulkFollowUpResult {
  matched: number;
  excluded: number;
  changes: number;
  selection: string;
  applied: boolean;
}

export function bulkCommand(raw: Record<string, unknown> | null): BulkFollowUpRequest {
  if (
    !raw ||
    Object.keys(raw).some((key) => !["action", "tag", "exclude", "confirm"].includes(key)) ||
    !FOLLOW_UP_ACTIONS.some((key) => key === raw.action) ||
    (raw.action === "add_tag" || raw.action === "remove_tag"
      ? !validTag(raw.tag)
      : raw.tag !== undefined) ||
    !Array.isArray(raw.exclude) ||
    raw.exclude.length > FOLLOW_UP_LIMIT ||
    !raw.exclude.every((id) => typeof id === "string" && isUuid(id) && id === id.toLowerCase()) ||
    new Set(raw.exclude).size !== raw.exclude.length ||
    (raw.confirm !== undefined &&
      (typeof raw.confirm !== "string" || !/^[a-f0-9]{64}$/.test(raw.confirm)))
  )
    throw new ReviewError("invalid_command");
  return {
    action: raw.action as FollowUpAction,
    exclude: raw.exclude.toSorted(),
    ...(typeof raw.tag === "string" ? { tag: raw.tag } : {}),
    ...(typeof raw.confirm === "string" ? { confirm: raw.confirm } : {}),
  };
}
export function isBulkResult(v: unknown): v is BulkFollowUpResult {
  if (!v || typeof v !== "object") return false;
  const r = v as BulkFollowUpResult;
  return (
    [r.matched, r.excluded, r.changes].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= FOLLOW_UP_LIMIT,
    ) &&
    r.changes + r.excluded <= r.matched &&
    typeof r.applied === "boolean" &&
    typeof r.selection === "string" &&
    /^[a-f0-9]{64}$/.test(r.selection)
  );
}

export interface TeamRow {
  id: string;
  version: number;
  tags: string[];
  escalated: boolean;
}

export function planChanges<T extends TeamRow>(rows: T[], cmd: BulkFollowUpRequest) {
  const omit = new Set(cmd.exclude);
  const changes: { row: T; tags: string[]; escalated: boolean; event: string }[] = [];
  for (const row of rows) {
    if (omit.delete(row.id)) continue;
    const tag = cmd.tag;
    if (cmd.action === "add_tag" || cmd.action === "remove_tag") {
      if (!tag || !validTag(tag)) throw new ReviewError("invalid_command");
      const add = cmd.action === "add_tag";
      if (row.tags.includes(tag) === add) continue;
      if (add && row.tags.length >= 12)
        throw new ReviewError("invalid_command", { reason: "tag_limit" });
      changes.push({
        row,
        tags: add ? [...row.tags, tag].toSorted() : row.tags.filter((t) => t !== tag),
        escalated: row.escalated,
        event: add ? "Added tag in bulk" : "Removed tag in bulk",
      });
    } else {
      const escalated = cmd.action === "escalate";
      if (row.escalated === escalated) continue;
      changes.push({
        row,
        tags: row.tags,
        escalated,
        event: escalated ? "Escalated in bulk" : "Cleared escalation in bulk",
      });
    }
  }
  if (omit.size) throw new ReviewError("command_conflict");
  return changes;
}
