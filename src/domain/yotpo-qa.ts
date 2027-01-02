import { createHash } from "node:crypto";
import type { Actor } from "./actor.ts";
import { isSingleEmailAddress } from "./email-address.ts";
import { ReviewError } from "./errors.ts";
import { isRecord } from "./policy.ts";
import { safeText, validateAnswerBody, validateQuestionBody } from "./qa-and-ai.ts";
import { isSafeKey } from "./safe-key.ts";

function invalid(): never {
  throw new ReviewError("invalid_command");
}

function fields(value: unknown, keys: readonly string[]) {
  if (!isRecord(value) || Object.keys(value).some((k) => !keys.includes(k))) invalid();
  return value;
}

function key(value: unknown) {
  if (typeof value !== "string" || !isSafeKey(value)) invalid();
  return value;
}

function authored(row: Record<string, unknown>, seen: Set<string>, now: Date) {
  const { id, createdAt, visibility, authorDisplayName } = row;
  if (typeof id !== "string" || !/^[1-9][0-9]{0,29}$/.test(id) || seen.has(id)) invalid();
  seen.add(id);
  if (
    visibility !== "public" ||
    typeof createdAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(createdAt)
  )
    invalid();
  const time = new Date(createdAt);
  if (
    !Number.isFinite(time.getTime()) ||
    time.toISOString() !== createdAt ||
    time > now ||
    time.getUTCFullYear() < 1
  )
    invalid();
  return {
    id,
    createdAt,
    name: authorDisplayName === undefined ? null : safeText(authorDisplayName, 1, 100),
  };
}

const common = ["id", "body", "visibility", "createdAt", "authorDisplayName"];

/** A reviewed portion of one product's public Q&A, never inferred from a reviews CSV. */
export function parseYotpoQa(value: unknown, actor: Actor, now: Date) {
  const raw = fields(value, [
    "host",
    "shopKey",
    "account",
    "sourceProductId",
    "productId",
    "questionCount",
    "answerCount",
    "questions",
  ]);
  const { host, shopKey } = raw;
  if (
    (host !== "shopify" && host !== "commerce") ||
    typeof shopKey !== "string" ||
    !shopKey ||
    shopKey.length > 512 ||
    shopKey.includes("\0")
  )
    invalid();
  const productId = key(raw.productId);
  const mapping = createHash("sha256")
    .update(JSON.stringify([key(raw.account), key(raw.sourceProductId)]))
    .digest("hex");
  const ids = new Set<string>(),
    answerIds = new Set<string>();
  if (
    !Array.isArray(raw.questions) ||
    !raw.questions.length ||
    raw.questions.length > 50 ||
    raw.questions.length !== raw.questionCount
  )
    invalid();
  const questions = raw.questions.map((item: unknown) => {
    const q = fields(item, [...common, "authorEmail", "answers"]);
    const question = authored(q, ids, now);
    if (
      typeof q.authorEmail !== "string" ||
      !isSingleEmailAddress(q.authorEmail) ||
      !Array.isArray(q.answers) ||
      q.answers.length > 5
    )
      invalid();
    const answers = q.answers.map((input: unknown) => {
      const a = fields(input, [...common, "authorKind"]);
      const answer = authored(a, answerIds, now);
      const authorKind = a.authorKind;
      if (
        (authorKind !== "merchant" && authorKind !== "community") ||
        answer.createdAt < question.createdAt
      )
        invalid();
      return { ...answer, authorKind, body: validateAnswerBody(a.body, authorKind, actor) };
    });
    return { ...question, body: validateQuestionBody(q.body), authorEmail: q.authorEmail, answers };
  });
  if (answerIds.size !== raw.answerCount) invalid();
  return { host, shopKey, productId, mapping, questions };
}
