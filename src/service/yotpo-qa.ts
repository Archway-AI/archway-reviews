import { createHmac } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, emailHmacsForAllKeys, type EmailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";
import { parseYotpoQa } from "../domain/yotpo-qa.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  assertTenantActive,
  bumpMatchingOpenRedactionJobsBatchInTx,
  lockTenantRedactionGateShared,
} from "../store/tenants.ts";
import { importedThreads, qaImportGeneration, stageThreads } from "../store/yotpo-qa.ts";

type HistoricalText = { name: string | null; body: string; createdAt: string };
function matches(source: HistoricalText, row: { name: string | null; body: string; at: Date }) {
  return (
    source.body === row.body &&
    source.name === row.name &&
    source.createdAt === row.at.toISOString()
  );
}

/** Most Q&A rows (one per answer, or one per unanswered question) in one CSV. */
export const MAX_QA_CSV_ROWS = 1000;
/** The domain parser holds this many questions at once, so a CSV goes through it in slices. */
const QUESTIONS_PER_PARSE = 50;
/**
 * Older Yotpo exports can lack the asker's address. The domain parser still wants one, so
 * these questions get this stand-in while parsing. It never reaches the plan or the database.
 */
const MISSING_EMAIL_STAND_IN = "no-address@legacy-qa.invalid";

const CSV_COLUMNS = [
  "question_id",
  "question_body",
  "question_created_at",
  "asker_name",
  "asker_email",
  "visibility",
  "answer_id",
  "answer_body",
  "answer_created_at",
  "answerer_name",
  "answer_author_kind",
] as const;
const ANSWER_COLUMNS = [
  "answer_id",
  "answer_body",
  "answer_created_at",
  "answerer_name",
  "answer_author_kind",
] as const;
const ENVELOPE = ["host", "shopKey", "account", "sourceProductId", "productId"] as const;

function invalid(): never {
  throw new ReviewError("invalid_command");
}

/** Whole seconds are fine in a spreadsheet. The parser wants milliseconds. */
const withMillis = (at: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(at) ? at.slice(0, -1) + ".000Z" : at;

type Raw = Record<string, unknown>;

/**
 * One row per answer, the question columns repeated. A question with no answer has one row with
 * the answer columns empty. Rows of a question must agree on its columns.
 */
async function questionsFromCsv(csv: string): Promise<Raw[]> {
  const text = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  const questions = new Map<string, { asked: Raw; answers: Raw[] }>();
  const answerIds = new Set<string>();
  let rows = 0;
  for await (const { headers, record } of streamCsvRecords([text], { strictColumns: true })) {
    if (
      headers.some((name) => !(CSV_COLUMNS as readonly string[]).includes(name)) ||
      !["question_id", "question_body", "question_created_at"].every((name) =>
        headers.includes(name),
      )
    )
      invalid();
    if (++rows > MAX_QA_CSV_ROWS) invalid();
    const column = (name: string) => record[name] ?? "";
    const asked = {
      id: column("question_id"),
      body: column("question_body"),
      createdAt: withMillis(column("question_created_at")),
      visibility: column("visibility") || "public",
      ...(column("asker_name") ? { authorDisplayName: column("asker_name") } : {}),
      ...(column("asker_email") ? { authorEmail: column("asker_email") } : {}),
    };
    let question = questions.get(asked.id);
    if (!question) {
      question = { asked, answers: [] };
      questions.set(asked.id, question);
    } else if (JSON.stringify(question.asked) !== JSON.stringify(asked)) invalid();
    if (!ANSWER_COLUMNS.some((name) => column(name))) continue;
    const id = column("answer_id");
    // A repeated answer ID is a second row for the same answer, never a second answer.
    if (answerIds.has(id)) invalid();
    answerIds.add(id);
    question.answers.push({
      id,
      body: column("answer_body"),
      createdAt: withMillis(column("answer_created_at")),
      visibility: column("visibility") || "public",
      // The domain parser decides which kinds it can store.
      authorKind: column("answer_author_kind") || "merchant",
      ...(column("answerer_name") ? { authorDisplayName: column("answerer_name") } : {}),
    });
  }
  return [...questions.values()].map(({ asked, answers }) => ({ ...asked, answers }));
}

const answerCount = (question: unknown) =>
  isRecord(question) && Array.isArray(question.answers) ? question.answers.length : 0;

/** Reads the JSON batch the route passes through, or the same batch with a `csv` body. */
async function parseQaBatch(input: unknown, actor: Actor, now: Date) {
  if (!isRecord(input)) invalid();
  const noEmail = new Set<string>();
  const standIn = (raw: unknown) => {
    if (
      !isRecord(raw) ||
      (raw.authorEmail !== undefined && raw.authorEmail !== null && raw.authorEmail !== "")
    )
      return raw;
    if (typeof raw.id === "string") noEmail.add(raw.id);
    return { ...raw, authorEmail: MISSING_EMAIL_STAND_IN };
  };
  if (input.csv === undefined) {
    const questions = Array.isArray(input.questions)
      ? input.questions.map(standIn)
      : input.questions;
    return { ...parseYotpoQa({ ...input, questions }, actor, now), noEmail };
  }
  if (
    typeof input.csv !== "string" ||
    Object.keys(input).some(
      (key) => key !== "csv" && !(ENVELOPE as readonly string[]).includes(key),
    )
  )
    invalid();
  const questions = (await questionsFromCsv(input.csv)).map(standIn);
  if (!questions.length) invalid();
  const envelope = Object.fromEntries(ENVELOPE.map((key) => [key, input[key]]));
  const parsed: ReturnType<typeof parseYotpoQa>[] = [];
  for (let at = 0; at < questions.length; at += QUESTIONS_PER_PARSE) {
    const slice = questions.slice(at, at + QUESTIONS_PER_PARSE);
    parsed.push(
      parseYotpoQa(
        {
          ...envelope,
          questionCount: slice.length,
          answerCount: slice.reduce<number>((n, q) => n + answerCount(q), 0),
          questions: slice,
        },
        actor,
        now,
      ),
    );
  }
  const first = parsed[0]!;
  return {
    ...first,
    questions: parsed.flatMap((batch) => batch.questions),
    noEmail,
  };
}

export type QaImportCommand = { mode: "preview" } | { mode: "apply"; planHash: string };

export async function importYotpoQa(
  pool: pg.Pool,
  keyring: Keyring,
  clock: Clock,
  tenant: string,
  actor: Actor,
  input: unknown,
  command: QaImportCommand,
) {
  requireLead(actor);
  const { host, shopKey, productId, mapping, questions, noEmail } = await parseQaBatch(
    input,
    actor,
    clock.now(),
  );
  const hasEmail = questions.map(({ id }) => !noEmail.has(id));
  const threads = questions.map(({ authorEmail, ...question }, i) => ({
    ...question,
    // The SQL reads a null address as no address. The store type does not say so yet.
    email: (hasEmail[i] ? emailHmac(keyring, tenant, authorEmail) : null) as EmailHmac,
  }));
  const authorHashes = questions.map(({ authorEmail }, i) =>
    hasEmail[i] ? emailHmacsForAllKeys(keyring, tenant, authorEmail).map((e) => e.hmac) : [],
  );
  const apply = command.mode === "apply";
  return withTenantTransaction(pool, tenant, async (db) => {
    await assertTenantActive(db, tenant);
    await lockTenantRedactionGateShared(db, tenant);
    const generation = await qaImportGeneration(
      db,
      tenant,
      host,
      shopKey,
      apply,
      authorHashes.flat(),
    );
    // Bind the approved input, not the count of new records. A retry after a lost
    // acknowledgement sees the same plan, even though the inserts are now replays.
    const planHash = createHmac(
      "sha256",
      keyring.tenantKey(tenant, keyring.currentKeyId(tenant), "import_key"),
    )
      .update(
        JSON.stringify([
          "yotpo.qa.v1",
          tenant,
          generation,
          actor.id,
          host,
          shopKey,
          productId,
          mapping,
          threads,
        ]),
      )
      .digest("hex");
    if (apply && command.planHash !== planHash) throw new ReviewError("stale_revision");
    const saved = await importedThreads(db, tenant, threads, apply);
    const rows = threads.map((q, i) => {
      const existing = saved.questions.get(q.id);
      const row = { row: i + 1, questionId: q.id, answers: q.answers.length };
      if (!existing) {
        return {
          ...row,
          disposition: q.answers.some((a) => saved.answers.has(a.id)) ? "conflict" : "create",
        };
      }
      if (existing.state === "erased") return { ...row, disposition: "erased" };
      const same =
        existing.product === productId &&
        existing.mapping === mapping &&
        matches(q, existing) &&
        (hasEmail[i]
          ? existing.hash !== null && authorHashes[i]!.includes(existing.hash)
          : existing.hash === null) &&
        (saved.answerCounts.get(existing.id) ?? 0) === q.answers.length &&
        q.answers.every((a) => {
          const previous = saved.answers.get(a.id);
          return (
            previous?.parent === existing.id &&
            previous.kind === a.authorKind &&
            previous.state !== "erased" &&
            matches(a, previous)
          );
        });
      return { ...row, disposition: same ? "unchanged" : "conflict" };
    });
    const fresh = rows.filter((r) => r.disposition === "create");
    const unchanged = rows.filter((r) => r.disposition === "unchanged").length;
    const conflicts = rows.length - fresh.length - unchanged;
    if (apply && conflicts) throw new ReviewError("command_conflict", { rows });
    const result = {
      planHash,
      rows,
      wouldCreate: fresh.length,
      unchanged,
      conflicts,
      inserted: 0,
      answersInserted: 0,
    };
    if (!apply || !fresh.length) return result;
    const added = await stageThreads(
      db,
      tenant,
      productId,
      mapping,
      fresh.map((r) => threads[r.row - 1]!),
    );
    await bumpMatchingOpenRedactionJobsBatchInTx(
      db,
      tenant,
      // A question without an address cannot match a redaction job.
      fresh
        .filter(({ row }) => hasEmail[row - 1])
        .map(({ row }) => ({
          emailHmacs: [threads[row - 1]!.email],
          hmacForKeyId: (keyId: string) =>
            emailHmac(keyring, tenant, questions[row - 1]!.authorEmail, keyId).hmac,
          fallbackKeyIds: keyring.keyIds(),
        })),
      clock.now(),
    );
    return { ...result, inserted: added.questions, answersInserted: added.answers };
  });
}
