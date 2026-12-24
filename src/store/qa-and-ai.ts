import type { EmailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  MAX_SUMMARY_REVIEWS,
  type ReviewAttribute,
  type SummaryReview,
  type SummaryOutput,
} from "../domain/qa-and-ai.ts";
import { requiredRow, type Db } from "./db.ts";
import { scrubDeliveriesForErasure } from "./ecosystem-integrations.ts";

interface Question {
  id: string;
  productId: string;
  body: string;
  authorDisplayName: string | null;
  state: "pending" | "published" | "hidden" | "erased";
  submittedAt: Date;
  publishedAt: Date | null;
}

const questionFields = `id, product_id as "productId", body, author_display_name as "authorDisplayName",
 state, submitted_at as "submittedAt", published_at as "publishedAt"`;

export async function insertQuestion(
  db: Db,
  tenant: string,
  product: string,
  name: string | null,
  email: EmailHmac | null,
  body: string,
  now: Date,
) {
  const { rows } = await db.query<Question>(
    `insert into product_question
     (tenant_id, product_id, author_display_name, author_email_hmac, author_email_key_id, body, state, submitted_at)
     values ($1, $2, $3, $4, $5, $6, 'pending', $7) returning ${questionFields}`,
    [tenant, product, name, email?.hmac, email?.keyId, body, now],
  );
  return rows[0]!;
}

export async function moderate(
  db: Db,
  tenant: string,
  id: string,
  state: "published" | "hidden",
  now: Date,
) {
  const { rows } = await db.query<Question>(
    `update product_question set state = $3,
     published_at = case when $3 = 'published' then coalesce(published_at, $4) end
     where tenant_id = $1 and id = $2 and state <> 'erased' returning ${questionFields}`,
    [tenant, id, state, now],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  return rows[0];
}

interface Answer {
  id: string;
  authorKind: "merchant" | "verified_buyer";
  authorDisplayName: string | null;
  body: string;
  createdAt: Date;
}

export const MAX_BUYER_ANSWERS_PER_QUESTION = 3;

export async function insertAnswer(
  db: Db,
  tenant: string,
  id: string,
  kind: Answer["authorKind"],
  author: string,
  name: string | null,
  body: string,
  now: Date,
) {
  if (kind === "verified_buyer") {
    await db.query(`select 1 from product_question where tenant_id = $1 and id = $2 for update`, [
      tenant,
      id,
    ]);
  }
  const { rows } = await db.query<Answer>(
    `insert into product_answer
     (tenant_id, question_id, author_kind, author_id, author_display_name, body, state, created_at)
     select q.tenant_id, q.id, $3, $4, $5, $6, 'published', $7 from product_question q
     where q.tenant_id = $1 and q.id = $2 and q.state = 'published'
     and ($3 = 'merchant' or (
       select count(*) from product_answer prior
       where prior.tenant_id = q.tenant_id and prior.question_id = q.id
         and prior.author_kind = 'verified_buyer' and prior.author_id = $4
         and prior.state <> 'erased'
     ) < ${MAX_BUYER_ANSWERS_PER_QUESTION})
     and ($3 = 'merchant' or exists (
       select 1 from review r where r.tenant_id = q.tenant_id and r.product_id = q.product_id
       and r.author_customer_id = $4 and r.app_verification_status = 'verified_buyer' and r.state <> 'erased'
     ) or exists (
       select 1 from review_request_order o
       where o.tenant_id = q.tenant_id and o.customer_id = $4
         and o.revoked_at is null and o.cancelled_at is null and o.is_test_order = false
         and exists (
           select 1 from jsonb_array_elements(o.items) item
           where item->>'productId' = q.product_id
         )
     )) for update of q
     returning id, author_kind as "authorKind", author_display_name as "authorDisplayName", body, created_at as "createdAt"`,
    [tenant, id, kind, author, name, body, now],
  );
  if (!rows[0]) {
    if (
      kind === "verified_buyer" &&
      (await buyerAnswerCount(db, tenant, id, author)) >= MAX_BUYER_ANSWERS_PER_QUESTION
    ) {
      throw new ReviewError("rate_limited", { reason: "answer_limit" });
    }
    throw new ReviewError("not_found");
  }
  return rows[0];
}

async function buyerAnswerCount(db: Db, tenant: string, id: string, author: string) {
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from product_answer
     where tenant_id = $1 and question_id = $2 and author_kind = 'verified_buyer'
       and author_id = $3 and state <> 'erased'`,
    [tenant, id, author],
  );
  return rows[0]?.n ?? 0;
}

/**
 * One statement. `public.fetch_published_questions` sets `app.tenant_id` for itself, so this runs
 * on a pool without a transaction.
 */
export async function publishedQa(
  db: Pick<Db, "query">,
  tenant: string,
  product: string,
  limit: number,
  offset: number,
) {
  return (
    await db.query<Question & { answers: (Omit<Answer, "createdAt"> & { createdAt: string })[] }>(
      "select * from public.fetch_published_questions($1, $2, $3, $4)",
      [tenant, product, limit, offset],
    )
  ).rows;
}

export interface AdminAnswer {
  id: string;
  questionId: string;
  authorKind: Answer["authorKind"];
  authorDisplayName: string | null;
  body: string;
  state: "published" | "hidden" | "erased";
  createdAt: Date;
}

/**
 * Most answers listed per question on the admin list, oldest first. At the 100-question page limit
 * this keeps the list near 1 MB, inside the Studio proxy's 2 MiB budget.
 */
export const MAX_ADMIN_ANSWERS_PER_QUESTION = 5;

const answerFields = `id, question_id as "questionId", author_kind as "authorKind",
 author_display_name as "authorDisplayName", body, state, created_at as "createdAt"`;

export async function lockAnswer(db: Db, tenant: string, id: string) {
  const { rows } = await db.query<AdminAnswer>(
    `select ${answerFields} from product_answer where tenant_id = $1 and id = $2 for update`,
    [tenant, id],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  return rows[0];
}

export async function updateAnswer(
  db: Db,
  tenant: string,
  id: string,
  patch: { readonly body?: string; readonly state?: "published" | "hidden" },
) {
  const { rows } = await db.query<AdminAnswer>(
    `update product_answer set body = coalesce($3, body), state = coalesce($4, state)
     where tenant_id = $1 and id = $2 and state <> 'erased' returning ${answerFields}`,
    [tenant, id, patch.body ?? null, patch.state ?? null],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  return rows[0];
}

async function answersByQuestion(db: Db, tenant: string, questionIds: readonly string[]) {
  const byQuestion = new Map<string, { answers: AdminAnswer[]; total: number }>();
  if (questionIds.length === 0) return byQuestion;
  const { rows } = await db.query<AdminAnswer & { total: number }>(
    `select id, "questionId", "authorKind", "authorDisplayName", body, state, "createdAt", total from (
       select ${answerFields},
         row_number() over (partition by question_id order by created_at, id) as position,
         count(*) over (partition by question_id)::int as total
       from product_answer where tenant_id = $1 and question_id = any($2::uuid[])
     ) ranked where position <= $3 order by "createdAt", id`,
    [tenant, questionIds, MAX_ADMIN_ANSWERS_PER_QUESTION],
  );
  for (const { total, ...answer } of rows) {
    const entry = byQuestion.get(answer.questionId) ?? { answers: [], total };
    entry.answers.push(answer);
    byQuestion.set(answer.questionId, entry);
  }
  return byQuestion;
}

export async function listQuestionsForAdmin(
  db: Db,
  tenant: string,
  options: {
    readonly state: "pending" | "published" | "hidden" | "all";
    readonly productId?: string;
    readonly limit: number;
    readonly offset: number;
  },
) {
  const params: unknown[] = [tenant];
  const stateFilter =
    options.state === "all"
      ? "state in ('pending', 'published', 'hidden')"
      : `state = $${params.push(options.state)}`;
  const productFilter =
    options.productId !== undefined ? `and product_id = $${params.push(options.productId)}` : "";
  const limitParam = `$${params.push(options.limit)}`;
  const offsetParam = `$${params.push(options.offset)}`;
  const { rows } = await db.query<Question>(
    `select ${questionFields}
     from product_question
     where tenant_id = $1 and ${stateFilter} ${productFilter}
     order by submitted_at desc, id limit ${limitParam} offset ${offsetParam}`,
    params,
  );
  const answers = await answersByQuestion(
    db,
    tenant,
    rows.map(({ id }) => id),
  );
  return rows.map((question) => ({
    ...question,
    answers: answers.get(question.id)?.answers ?? [],
    answerCount: answers.get(question.id)?.total ?? 0,
  }));
}

export async function emailKeys(db: Db, tenant: string) {
  return (
    await db.query<{ key: string }>(
      `select distinct author_email_key_id as key from product_question
       where tenant_id = $1 and author_email_hmac is not null and author_email_key_id is not null`,
      [tenant],
    )
  ).rows;
}

/**
 * Erases the questions asked from these addresses, and in the same transaction stops every
 * integration delivery about them, so a sealed asker address never outlives the erasure.
 */
export async function eraseQuestions(db: Db, tenant: string, hashes: string[], now: Date) {
  const result = await db.query<{ id: string }>(
    `update product_question set state = 'erased', body = '[erased]',
     author_display_name = null, author_email_key_id = null, author_email_hmac = null, published_at = null
     where tenant_id = $1 and author_email_hmac = any($2::text[])
     returning id`,
    [tenant, hashes],
  );
  await scrubDeliveriesForErasure(db, tenant, { questionIds: result.rows.map((r) => r.id) }, now);
  return result.rowCount ?? 0;
}

export async function eraseAnswersByAuthor(db: Db, tenant: string, customerId: string) {
  const result = await db.query(
    `update product_answer set state = 'erased', body = '[erased]',
     author_display_name = null, author_id = null
     where tenant_id = $1 and author_kind = 'verified_buyer' and author_id = $2 and state <> 'erased'`,
    [tenant, customerId],
  );
  return result.rowCount ?? 0;
}

export async function replaceAttributes(
  db: Db,
  tenant: string,
  id: string,
  attrs: ReviewAttribute[],
  now: Date,
) {
  const review = await db.query(
    "select id from review where tenant_id=$1 and id=$2 and state <> 'erased' for update",
    [tenant, id],
  );
  if (!review.rowCount) throw new ReviewError("not_found");
  await db.query("delete from review_attribute where tenant_id=$1 and review_id=$2", [tenant, id]);
  await db.query(
    `insert into review_attribute
     (tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at)
     select $1, $2, "attributeKey", "attributeLabel", "valueText", "numericScale", $4
     from jsonb_to_recordset($3::jsonb) as a("attributeKey" text, "attributeLabel" text, "valueText" text, "numericScale" smallint)`,
    [tenant, id, JSON.stringify(attrs), now],
  );
  return attrs;
}

export async function attributeSummary(db: Db, tenant: string, product: string) {
  return (
    await db.query<{
      attributeKey: string;
      label: string;
      totalResponses: number;
      averageScale: number | null;
      valueCounts: { value: string; count: number }[];
    }>(
      `with counts as (
       select a.attribute_key, min(a.attribute_label) as label, a.value_text, count(*) as n,
       sum(a.numeric_scale) as points, count(a.numeric_scale) as scales
       from review_attribute a join review r on r.tenant_id = a.tenant_id and r.id = a.review_id
       where r.tenant_id = $1 and r.product_id = $2 and r.state = 'published'
       group by a.attribute_key, a.value_text)
       select attribute_key as "attributeKey", min(label) as label, sum(n)::int as "totalResponses",
       (sum(points)/nullif(sum(scales), 0))::float8 as "averageScale",
       jsonb_agg(jsonb_build_object('value', value_text, 'count', n) order by n desc, value_text) as "valueCounts"
       from counts group by attribute_key order by attribute_key`,
      [tenant, product],
    )
  ).rows;
}

const publishedInputs = `select id, published_revision, published_rating
  from review where tenant_id = $1 and product_id = $2 and state = 'published'`;

const inputHash = `encode(sha256(convert_to(coalesce(
  string_agg(id::text || ':' || published_revision, ',' order by id::text collate "C"),
  ''), 'UTF8')), 'hex')`;

export async function publishedReviews(db: Db, tenant: string, product: string) {
  const { rows } = await db.query<{ reviews: SummaryReview[]; inputHash: string }>(
    `with published as (${publishedInputs}),
     ranked as (
       select id, published_revision,
         row_number() over (partition by published_rating order by id) as position_in_rating,
         count(*) over (partition by published_rating) as rating_count
       from published
     ), sample as (
       select id, published_revision from ranked
       order by case when position_in_rating = 1 then 0
         else (position_in_rating - 0.5)::float8 / rating_count end, id
       limit $3
     ), reviews as (
       select s.id, v.n as revision, v.rating, v.title, v.body
       from sample s join review_revision v on v.review_id = s.id and v.n = s.published_revision
       where v.tenant_id = $1
     )
     select ${inputHash} as "inputHash",
       (select coalesce(json_agg(reviews order by id), '[]') from reviews) as reviews
     from published`,
    [tenant, product, MAX_SUMMARY_REVIEWS],
  );
  return requiredRow(rows);
}

export async function publishedInputHash(db: Db, tenant: string, product: string) {
  const { rows } = await db.query<{ hash: string }>(
    `select ${inputHash} as hash from (${publishedInputs}) published`,
    [tenant, product],
  );
  return requiredRow(rows).hash;
}

export async function decidedReview(db: Db, tenant: string, id: string) {
  const { rows } = await db.query<SummaryReview & { readonly effectiveReason: string | null }>(
    `select r.id, v.n as revision, v.rating, v.title, v.body,
       effective.reason_code::text as "effectiveReason"
     from review r
     join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
     join lateral (
       select d.revision_n, d.reason_code from decision d
       where d.tenant_id = r.tenant_id and d.review_id = r.id and d.scope = 'review' and d.action <> 'revert'
         and not exists (select 1 from decision undo where undo.reverts_decision_id = d.id)
       order by d.seq desc limit 1
     ) effective on v.n = case when r.state = 'rejected' then effective.revision_n
       else coalesce(r.published_revision, effective.revision_n) end
     where r.tenant_id = $1 and r.id = $2 and r.state in ('published', 'rejected', 'unpublished')`,
    [tenant, id],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  return rows[0];
}

export interface StoredSummary extends SummaryOutput {
  productId: string;
  sourceReviewCount: number;
  minRatingSeen: number;
  maxRatingSeen: number;
  inputHash: string;
  generatedAt: Date;
}

/** The order of a summary model call across every worker, as PostgreSQL's bigint text. */
export async function nextSummaryGenerationSeq(db: Db) {
  const { rows } = await db.query<{ seq: string }>(
    "select nextval('public.product_ai_summary_generation_seq')::text as seq",
  );
  return rows[0]!.seq;
}

/** Keeps a stored summary of the same reviews that a later model call produced. */
export async function saveSummary(db: Db, tenant: string, s: StoredSummary, generationSeq: string) {
  await db.query(
    `insert into product_ai_summary
     (tenant_id, product_id, source_review_count, min_rating_seen, max_rating_seen, positive_themes,
     critical_themes, summary_text, model_id, input_hash, generated_at, generation_seq)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::bigint)
     on conflict (tenant_id, product_id) do update set
     source_review_count = excluded.source_review_count, min_rating_seen = excluded.min_rating_seen,
     max_rating_seen = excluded.max_rating_seen, positive_themes = excluded.positive_themes,
     critical_themes = excluded.critical_themes, summary_text = excluded.summary_text,
     model_id = excluded.model_id, input_hash = excluded.input_hash, generated_at = excluded.generated_at,
     generation_seq = excluded.generation_seq
     where product_ai_summary.generation_seq < excluded.generation_seq
       or product_ai_summary.input_hash <> excluded.input_hash`,
    [
      tenant,
      s.productId,
      s.sourceReviewCount,
      s.minRatingSeen,
      s.maxRatingSeen,
      JSON.stringify(s.positiveThemes),
      JSON.stringify(s.criticalThemes),
      s.summaryText,
      s.modelId,
      s.inputHash,
      s.generatedAt,
      generationSeq,
    ],
  );
}

export async function findSummary(db: Db, tenant: string, product: string) {
  return (
    await db.query<StoredSummary>(
      `select product_id as "productId", source_review_count as "sourceReviewCount",
       min_rating_seen as "minRatingSeen", max_rating_seen as "maxRatingSeen", positive_themes as "positiveThemes",
       critical_themes as "criticalThemes", summary_text as "summaryText", model_id as "modelId",
       input_hash as "inputHash", generated_at as "generatedAt"
       from product_ai_summary where tenant_id = $1 and product_id = $2`,
      [tenant, product],
    )
  ).rows[0];
}
