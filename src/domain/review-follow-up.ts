import { ReviewError } from "./errors.ts";

export interface PendingEscalation {
  revision: number;
  version: number;
  escalated: boolean;
}

export function parsePendingEscalation(input: unknown): PendingEscalation {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 3 ||
    typeof input.revision !== "number" ||
    !Number.isSafeInteger(input.revision) ||
    input.revision < 1 ||
    typeof input.version !== "number" ||
    !Number.isSafeInteger(input.version) ||
    input.version < 0 ||
    input.version >= 2147483647 ||
    typeof input.escalated !== "boolean"
  )
    throw new ReviewError("invalid_command");
  return { revision: input.revision, version: input.version, escalated: input.escalated };
}

export interface FollowUpEdit {
  version: number;
  assignment: "keep" | "claim" | "release";
  tags: string[];
  escalated: boolean;
  note: string;
}

export interface FollowUpRecord {
  version: number;
  owner: string | null;
  tags: string[];
  escalated: boolean;
  note: string;
  history: { by: string; whenMs: number; changes: string[] }[];
}

export interface FollowUp extends FollowUpRecord {
  reviewId: string;
  mine: boolean;
  canRelease: boolean;
}

export const validTag = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length <= 32 &&
  s === s.normalize("NFC").toLowerCase() &&
  /^\p{L}[\p{L}\p{M}\p{N}_-]*$/u.test(s);

export function validTeamFields(input: Record<string, unknown>) {
  return (
    typeof input.version === "number" &&
    Number.isSafeInteger(input.version) &&
    input.version >= 0 &&
    input.version <= 2147483647 &&
    typeof input.note === "string" &&
    input.note.length <= 2000 &&
    !/[^\P{Cc}\t\n\r]|\p{Cs}/u.test(input.note) &&
    typeof input.escalated === "boolean" &&
    Array.isArray(input.tags) &&
    input.tags.length <= 12 &&
    input.tags.every(validTag) &&
    new Set(input.tags).size === input.tags.length
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function isFollowUp(value: unknown): value is FollowUp {
  return (
    isRecord(value) &&
    validTeamFields(value) &&
    typeof value.reviewId === "string" &&
    (value.owner === null || typeof value.owner === "string") &&
    typeof value.mine === "boolean" &&
    typeof value.canRelease === "boolean" &&
    Array.isArray(value.history) &&
    value.history.length <= 20 &&
    value.history.every(
      (h) =>
        isRecord(h) &&
        typeof h.by === "string" &&
        Number.isSafeInteger(h.whenMs) &&
        Array.isArray(h.changes) &&
        h.changes.every((c) => typeof c === "string"),
    )
  );
}

function isEdit(value: unknown): value is FollowUpEdit {
  return (
    isRecord(value) &&
    validTeamFields(value) &&
    value.version !== 2147483647 &&
    (value.assignment === "keep" ||
      value.assignment === "claim" ||
      value.assignment === "release") &&
    Object.keys(value).every((k) =>
      ["version", "assignment", "tags", "escalated", "note"].includes(k),
    )
  );
}

export function emptyFollowUp(): FollowUpRecord {
  return { version: 0, owner: null, tags: [], note: "", escalated: false, history: [] };
}

export function updatePendingEscalation(
  current: FollowUpRecord,
  cmd: PendingEscalation,
  revision: number,
  person: string,
  whenMs: number,
): FollowUpRecord {
  if (cmd.revision !== revision) throw new ReviewError("command_conflict");
  return updateFollowUp(
    current,
    {
      version: cmd.version,
      assignment: "keep",
      escalated: cmd.escalated,
      tags: current.tags,
      note: current.note,
    },
    person,
    false,
    whenMs,
  );
}

export function visibleFollowUp(
  current: FollowUpRecord,
  reviewId: string,
  person: string,
  lead: boolean,
): FollowUp {
  return {
    ...current,
    reviewId,
    mine: current.owner === person,
    canRelease: current.owner !== null && (current.owner === person || lead),
  };
}

// A client may only claim for the authenticated operator. Releasing another
// person's claim requires a lead and a second explicit action to claim it.
export function updateFollowUp(
  current: FollowUpRecord,
  input: unknown,
  person: string,
  lead: boolean,
  whenMs: number,
): FollowUpRecord {
  if (!isEdit(input)) throw new ReviewError("invalid_command");
  if (input.version !== current.version) throw new ReviewError("command_conflict");
  let owner = current.owner;
  if (input.assignment === "claim") {
    if (owner && owner !== person) throw new ReviewError("command_conflict");
    owner = person;
  }
  if (input.assignment === "release") {
    if (owner && owner !== person && !lead) throw new ReviewError("actor_not_allowed");
    owner = null;
  }
  const tags = input.tags.toSorted();
  const note = input.note.trim();
  const changes: string[] = [];
  if (owner !== current.owner) changes.push(owner ? "Claimed" : "Released");
  if (tags.join(",") !== current.tags.join(",")) changes.push("Changed tags");
  if (input.escalated !== current.escalated)
    changes.push(input.escalated ? "Escalated" : "Cleared escalation");
  if (note !== current.note) changes.push(note ? "Updated note" : "Cleared note");
  if (!changes.length) return current;
  return {
    version: current.version + 1,
    owner,
    tags,
    note,
    escalated: input.escalated,
    history: [{ by: person, whenMs, changes }, ...current.history.slice(0, 19)],
  };
}
