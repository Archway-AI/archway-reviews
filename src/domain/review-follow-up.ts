import { ReviewError } from "./errors.ts";
import { isSafeKey } from "./safe-key.ts";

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

/** A claim from a published excerpt never supplies an owner, note, tags or escalation. */
export interface CitationClaim {
  version: number;
  assignment: "claim";
  citation: { productId: string; revision: number; variantId?: string };
}

function parseCitationClaim(input: unknown): CitationClaim | undefined {
  if (!isRecord(input) || !("citation" in input)) return undefined;
  const { version, assignment, citation } = input;
  if (
    Object.keys(input).length !== 3 ||
    assignment !== "claim" ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version >= 2147483647 ||
    !isRecord(citation) ||
    !Object.keys(citation).every((key) => ["productId", "revision", "variantId"].includes(key)) ||
    typeof citation.productId !== "string" ||
    !isSafeKey(citation.productId) ||
    typeof citation.revision !== "number" ||
    !Number.isSafeInteger(citation.revision) ||
    citation.revision < 1 ||
    ("variantId" in citation &&
      (typeof citation.variantId !== "string" || !isSafeKey(citation.variantId)))
  )
    throw new ReviewError("invalid_command");
  return {
    version,
    assignment,
    citation: {
      productId: citation.productId,
      revision: citation.revision,
      ...(typeof citation.variantId === "string" ? { variantId: citation.variantId } : {}),
    },
  };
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

export function validFollowUpTags(tags: unknown): tags is string[] {
  return (
    Array.isArray(tags) &&
    tags.length <= 12 &&
    tags.every(validTag) &&
    new Set(tags).size === tags.length
  );
}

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
    validFollowUpTags(input.tags)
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
  target?: {
    state: string;
    published: number | null;
    product: string | null;
    variant: string | null;
  },
): FollowUpRecord {
  const claim = parseCitationClaim(input);
  if (claim) {
    // A newer draft can coexist with an earlier public revision. Compare the
    // revision used by productFit with the locked published row.
    if (
      !target ||
      target.state !== "published" ||
      target.published !== claim.citation.revision ||
      target.product !== claim.citation.productId ||
      (claim.citation.variantId !== undefined && target.variant !== claim.citation.variantId)
    )
      throw new ReviewError("command_conflict");
    input = {
      version: claim.version,
      assignment: claim.assignment,
      note: current.note,
      tags: current.tags,
      escalated: current.escalated,
    };
  }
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
