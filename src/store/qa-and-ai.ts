import {
  MAX_TOPIC_CORPUS,
  MAX_TOPIC_SAMPLE_REVIEWS,
  type ProductTopic,
  type TopicCandidate,
  type TopicStats,
} from "../domain/ai-topics.ts";
import type { EmailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  MAX_SUMMARY_REVIEWS,
  type AnswerAuthorKind,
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

/** The asker's address sealed with `encryptTenantText`, kept only to email them the answer. */
export interface SealedAskerEmail {
  readonly keyId: string;
  /** `encryptTenantText` output, base64url. */
  readonly ciphertext: string;
  readonly expiresAt: Date;
}

export async function insertQuestion(
  db: Db,
  tenant: string,
  product: string,
  name: string | null,
  email: EmailHmac | null,
  body: string,
  now: Date,
  submissionDigest: string | null,
  askerEmail: SealedAskerEmail | null = null,
) {
  const { rows } = await db.query<Question>(
    `insert into product_question
     (tenant_id, product_id, author_display_name, author_email_hmac, author_email_key_id, body, state,
      submitted_at, submission_digest, asker_email_ciphertext, asker_email_key_id, asker_email_expires_at)
     values ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, $10, $11)
     on conflict (tenant_id, submission_digest) where submission_digest is not null do nothing
     returning ${questionFields}`,
    [
      tenant,
      product,
      name,
      email?.hmac,
      email?.keyId,
      body,
      now,
      submissionDigest,
      askerEmail && Buffer.from(askerEmail.ciphertext, "base64url"),
      askerEmail?.keyId ?? null,
      askerEmail?.expiresAt ?? null,
    ],
  );
  return rows[0];
}

/** What an answer notice needs about its question. Undefined when no sealed address is held. */
export async function askerNotice(db: Db, tenant: string, id: string) {
  const { rows } = await db.query<{
    body: string;
    productName: string | null;
    emailHmac: string | null;
    ciphertext: Buffer;
    keyId: string;
    expiresAt: Date | null;
  }>(
    `select q.body, n.name as "productName", q.author_email_hmac as "emailHmac",
       q.asker_email_ciphertext as ciphertext, q.asker_email_key_id as "keyId",
       q.asker_email_expires_at as "expiresAt"
     from product_question q
     left join product_name n on n.tenant_id = q.tenant_id and n.product_id = q.product_id
     where q.tenant_id = $1 and q.id = $2 and q.state = 'published'
       and q.asker_email_ciphertext is not null`,
    [tenant, id],
  );
  const row = rows[0];
  if (!row) return undefined;
  const { ciphertext, keyId, expiresAt, ...question } = row;
  const sealed: SealedAskerEmail = {
    keyId,
    ciphertext: ciphertext.toString("base64url"),
    // No expiry recorded: treat it as already expired.
    expiresAt: expiresAt ?? new Date(0),
  };
  return { ...question, sealed };
}

/** Drops the sealed address only if it is still the one the caller read. */
export async function clearAskerEmail(db: Db, tenant: string, id: string, ciphertext: string) {
  await db.query(
    `update product_question
     set asker_email_ciphertext = null, asker_email_key_id = null, asker_email_expires_at = null
     where tenant_id = $1 and id = $2 and asker_email_ciphertext = $3`,
    [tenant, id, Buffer.from(ciphertext, "base64url")],
  );
}

/** Clears at most `limit` expired asker addresses, oldest first. The worker runs it every tick. */
export async function clearExpiredAskerEmails(db: Db, tenant: string, now: Date, limit = 500) {
  const result = await db.query(
    `with expired as (
       select id from product_question
       where tenant_id = $1 and asker_email_ciphertext is not null and asker_email_expires_at <= $2
       order by asker_email_expires_at
       limit $3
     )
     update product_question q
     set asker_email_ciphertext = null, asker_email_key_id = null, asker_email_expires_at = null
     from expired
     where q.tenant_id = $1 and q.id = expired.id`,
    [tenant, now, limit],
  );
  return result.rowCount ?? 0;
}

// Use a fresh statement snapshot after ON CONFLICT waits for a concurrent writer.
// A retry can recover the original receipt, never the current moderation decision.
export async function submittedQuestion(db: Db, tenant: string, digest: string) {
  const { rows } = await db.query<
    Question & { emailHmac: string | null; emailKeyId: string | null }
  >(
    `select id, product_id as "productId", body, author_display_name as "authorDisplayName",
       'pending' as state, submitted_at as "submittedAt", null as "publishedAt",
       author_email_hmac as "emailHmac", author_email_key_id as "emailKeyId"
     from product_question
     where tenant_id = $1 and submission_digest = $2 and state <> 'erased'`,
    [tenant, digest],
  );
  return rows[0];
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
  authorKind: AnswerAuthorKind;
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
 * `public.fetch_published_questions` sets `app.workspace_id` locally when unscoped.
 * Call it on a pool or inside a transaction already scoped to the same tenant.
 * It returns nothing for an uninstalled or redacting tenant, even if the caller resolved the
 * tenant's key before its state changed.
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

/** Hold the parent's publication state through the answer decision, in erasure lock order. */
export async function lockPublishedParent(db: Db, tenant: string, id: string) {
  const { rows } = await db.query<{ state: string }>(
    `select q.state from product_question q join product_answer a
       on a.tenant_id=q.tenant_id and a.question_id=q.id
     where q.tenant_id=$1 and a.id=$2 and a.state <> 'erased' for share of q`,
    [tenant, id],
  );
  if (!rows[0] || rows[0].state === "erased") throw new ReviewError("not_found");
  if (rows[0].state !== "published")
    throw new ReviewError("illegal_transition", { reason: "question_not_published" });
}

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
    `with erased as (
       update product_question set state = 'erased', body = '[erased]',
         author_display_name = null, author_email_key_id = null, author_email_hmac = null, published_at = null,
         asker_email_ciphertext = null, asker_email_key_id = null, asker_email_expires_at = null
       where tenant_id = $1 and author_email_hmac = any($2::text[])
       returning id
     ), historical_replies as (
       update product_answer set state = 'erased', body = '[erased]',
         author_display_name = null, author_id = null
       where tenant_id = $1 and yotpo_id is not null and question_id in (select id from erased)
     ) select id from erased`,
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
  // A merchant round trip must not convert an existing restricted answer to a public one.
  const prior = await db.query<{ key: string; visibility: string }>(
    "delete from review_attribute where tenant_id=$1 and review_id=$2 returning attribute_key as key, visibility",
    [tenant, id],
  );
  await db.query(
    `insert into review_attribute
     (tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at, visibility)
     select $1, $2, "attributeKey", "attributeLabel", "valueText", "numericScale", $4,
       case when q.scope='variants' or $5::jsonb->>"attributeKey"='variant' then 'variant'
         when q.display_on_review_card=false or $5::jsonb->>"attributeKey"='aggregate' then 'aggregate'
         else 'public' end
     from jsonb_to_recordset($3::jsonb) as a("attributeKey" text, "attributeLabel" text, "valueText" text, "numericScale" smallint)
     left join custom_question_definition q on q.tenant_id=$1 and q.attribute_key="attributeKey"`,
    [
      tenant,
      id,
      JSON.stringify(attrs),
      now,
      JSON.stringify(Object.fromEntries(prior.rows.map((r) => [r.key, r.visibility]))),
    ],
  );
  return attrs;
}

/**
 * True only while tenant `$1` is installed and not being redacted. A public read checks it in the
 * same statement, so a caller that resolved the tenant before an uninstall still sees nothing.
 */
const activeTenant = `exists (select 1 from tenant where id = $1 and uninstalled_at is null
  and redact_requested_at is null and redacted_at is null)`;

/** Counts per attribute over the product's published reviews. Empty for an inactive tenant. */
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
       where r.tenant_id = $1 and r.product_id = $2 and r.state = 'published' and ${activeTenant}
         and a.visibility <> 'variant'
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
  const { rows } = await db.query<
    SummaryReview & {
      readonly decisionId: string;
      readonly effectiveReason: string | null;
      readonly language: string | null;
    }
  >(
    `select r.id, v.n as revision, v.rating, v.title, v.body, r.language,
       effective.id as "decisionId", effective.reason_code::text as "effectiveReason"
     from review r
     join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
     join lateral (
       select d.id, d.revision_n, d.reason_code from decision d
       where d.tenant_id = r.tenant_id and d.review_id = r.id and d.scope = 'review' and d.action <> 'revert'
         and not exists (select 1 from decision undo where undo.tenant_id = d.tenant_id
           and undo.review_id = d.review_id and undo.reverts_decision_id = d.id)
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

/**
 * The input hash of the reviews now published, and whether the refresh pass still owes the
 * product a rebuild: it has 3+ published reviews, a review change the pass has not yet seen
 * (the `refreshCandidates` rule), and no erased review whose text is not yet scrubbed. Only
 * while one is owed may an older summary or topic set be served, marked stale. `lastTakedownAt`
 * is the latest decision that took one of the product's reviews off the storefront.
 */
export async function insightReadState(
  db: Db,
  tenant: string,
  product: string,
  changedSince: Date,
  minPublishedReviews: number,
) {
  const { rows } = await db.query<{
    inputHash: string;
    refreshPending: boolean;
    lastTakedownAt: Date | null;
  }>(
    `with changes as (
       select max(r.updated_at) as last_change,
         count(*) filter (where r.state = 'published')::int as published
       from review r
       where r.tenant_id = $1 and r.product_id = $2 and r.subject_kind = 'product'
     )
     select (select ${inputHash} from (${publishedInputs}) published) as "inputHash",
       coalesce(c.published >= $4
         and (st.product_id is null
              or (c.last_change > st.attempted_at and c.last_change > $3))
         and not exists (
           select 1 from review r
           join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id
           where r.tenant_id = $1 and r.product_id = $2 and r.state = 'erased'
             and v.erased_at is null
         ), false) as "refreshPending",
       (select max(d.at) from decision d
          join review r on r.tenant_id = d.tenant_id and r.id = d.review_id
         where d.tenant_id = $1 and r.product_id = $2
           and d.state_before = 'published' and d.state_after <> 'published') as "lastTakedownAt"
     from changes c
     left join product_ai_refresh_state st on st.tenant_id = $1 and st.product_id = $2`,
    [tenant, product, changedSince, minPublishedReviews],
  );
  return requiredRow(rows);
}

/** The stored AI summary. Undefined for an inactive tenant. */
export async function findSummary(db: Db, tenant: string, product: string) {
  return (
    await db.query<StoredSummary>(
      `select product_id as "productId", source_review_count as "sourceReviewCount",
       min_rating_seen as "minRatingSeen", max_rating_seen as "maxRatingSeen", positive_themes as "positiveThemes",
       critical_themes as "criticalThemes", summary_text as "summaryText", model_id as "modelId",
       input_hash as "inputHash", generated_at as "generatedAt"
       from product_ai_summary where tenant_id = $1 and product_id = $2 and ${activeTenant}`,
      [tenant, product],
    )
  ).rows[0];
}

const publishedTopicCorpus = `select r.id, r.submitted_at, r.published_rating as rating,
    coalesce(v.title, '') || ' ' || coalesce(v.body, '') as text
  from review r
  join review_revision v on v.tenant_id = r.tenant_id and v.review_id = r.id and v.n = r.published_revision
  where r.tenant_id = $1 and r.product_id = $2 and r.state = 'published' and r.subject_kind = 'product'
  order by r.submitted_at desc, r.id desc
  limit ${MAX_TOPIC_CORPUS}`;

/**
 * Counts, per candidate, the published reviews whose title or body matches its pattern
 * (`topicPattern`), split into 4–5★ and 1–3★, with the newest matching review ids as samples.
 */
export async function topicStats(
  db: Db,
  tenant: string,
  product: string,
  candidates: readonly { readonly slug: string; readonly pattern: string }[],
): Promise<TopicStats[]> {
  if (candidates.length === 0) return [];
  const { rows } = await db.query<TopicStats>(
    `with published as (${publishedTopicCorpus}),
     candidates as (
       select slug, pattern from jsonb_to_recordset($3::jsonb) as c(slug text, pattern text)
     )
     select c.slug, count(*)::int as "mentionCount",
       count(*) filter (where p.rating >= 4)::int as "positiveCount",
       count(*) filter (where p.rating <= 3)::int as "criticalCount",
       (array_agg(p.id::text order by p.submitted_at desc, p.id desc))[1:${MAX_TOPIC_SAMPLE_REVIEWS}]
         as "sampleReviewIds"
     from candidates c join published p on p.text ~* c.pattern
     group by c.slug`,
    [tenant, product, JSON.stringify(candidates)],
  );
  return rows;
}

/**
 * Replaces the product's topic set when `generationSeq` is higher than the stored one. The upsert
 * of the refresh state row serializes concurrent saves. False when a newer set is already stored.
 */
export async function saveTopics(
  db: Db,
  tenant: string,
  product: string,
  topics: readonly ProductTopic[],
  topicsInputHash: string,
  generationSeq: string,
  now: Date,
): Promise<boolean> {
  const won = await db.query(
    `insert into product_ai_refresh_state as s
       (tenant_id, product_id, topics_input_hash, topics_generation_seq, published_count,
        attempted_at, refreshed_at, next_attempt_at)
     values ($1, $2, $3, $4::bigint,
       (select count(*)::int from review
        where tenant_id = $1 and product_id = $2 and state = 'published' and subject_kind = 'product'),
       '-infinity', $5, $5)
     on conflict (tenant_id, product_id) do update set
       topics_input_hash = excluded.topics_input_hash,
       topics_generation_seq = excluded.topics_generation_seq,
       published_count = excluded.published_count,
       refreshed_at = excluded.refreshed_at
     where s.topics_generation_seq < excluded.topics_generation_seq
     returning 1`,
    [tenant, product, topicsInputHash, generationSeq, now],
  );
  if (!won.rowCount) return false;
  await db.query("delete from product_ai_topic where tenant_id = $1 and product_id = $2", [
    tenant,
    product,
  ]);
  if (topics.length === 0) return true;
  await db.query(
    `insert into product_ai_topic
       (tenant_id, product_id, slug, label, sentiment, mention_count, positive_count, critical_count,
        keywords, sample_review_ids, position, source, input_hash, generation_seq, generated_at)
     select $1, $2, t.slug, t.label, t.sentiment, t."mentionCount", t."positiveCount",
       t."criticalCount",
       array(select jsonb_array_elements_text(t.keywords)),
       array(select jsonb_array_elements_text(t."sampleReviewIds")::uuid),
       t.position, t.source, $4, $5::bigint, $6
     from jsonb_to_recordset($3::jsonb) as t(slug text, label text, sentiment text,
       "mentionCount" int, "positiveCount" int, "criticalCount" int, keywords jsonb,
       "sampleReviewIds" jsonb, position smallint, source text)`,
    [
      tenant,
      product,
      JSON.stringify(topics.map((topic, position) => ({ ...topic, position }))),
      topicsInputHash,
      generationSeq,
      now,
    ],
  );
  return true;
}

export interface StoredTopic extends ProductTopic {
  readonly inputHash: string;
  readonly generatedAt: Date;
}

/** The stored topic set, in its saved order. Empty for a tenant that is not active. */
export async function findTopics(db: Db, tenant: string, product: string) {
  const { rows } = await db.query<StoredTopic>(
    `select slug, label, sentiment, mention_count as "mentionCount",
       positive_count as "positiveCount", critical_count as "criticalCount", keywords,
       sample_review_ids::text[] as "sampleReviewIds", source, input_hash as "inputHash",
       generated_at as "generatedAt"
     from product_ai_topic
     where tenant_id = $1 and product_id = $2 and ${activeTenant}
     order by position`,
    [tenant, product],
  );
  return rows;
}

/**
 * The keywords of one stored topic, or null when the product has no such topic, the topic no
 * longer describes the reviews now published (the `publishedInputHash` freshness rule of the
 * widget bundle), or the tenant is not active.
 */
export async function topicKeywords(db: Db, tenant: string, product: string, slug: string) {
  const { rows } = await db.query<{ keywords: string[] }>(
    `select t.keywords from product_ai_topic t
     where t.tenant_id = $1 and t.product_id = $2 and t.slug = $3 and ${activeTenant}
       and t.input_hash = (select ${inputHash} from (${publishedInputs}) published)`,
    [tenant, product, slug],
  );
  return rows[0]?.keywords ?? null;
}

/**
 * A label can quote a removed review even when its keywords still match other reviews. A recount
 * derives each sentiment again from the ratings, under the ceiling the stored sentiment implies:
 * a topic the model held below positive stays below positive.
 */
export async function modelTopicDefinitions(
  db: Db,
  tenant: string,
  product: string,
  currentInputHash: string,
): Promise<TopicCandidate[]> {
  return (await findTopics(db, tenant, product))
    .filter((topic) => topic.source === "model" && topic.inputHash === currentInputHash)
    .map(({ slug, label, keywords, sentiment }) => ({
      slug,
      label,
      keywords,
      ceiling: sentiment === "positive" ? "positive" : "mixed",
      source: "model" as const,
    }));
}

export interface RefreshCandidate {
  readonly productId: string;
  readonly lastChangeAt: Date;
  readonly publishedCount: number;
  readonly state: {
    readonly topicsInputHash: string | null;
    readonly publishedCount: number;
    readonly refreshedAt: Date | null;
    readonly failureCount: number;
  } | null;
}

/**
 * Products whose reviews changed since the last refresh pass saw them, plus products with 3 or
 * more published reviews that no pass has seen yet. Products in failure backoff are left out.
 * Oldest change first, at most `limit`.
 */
export async function refreshCandidates(
  db: Db,
  tenant: string,
  now: Date,
  changedSince: Date,
  limit: number,
): Promise<RefreshCandidate[]> {
  const { rows } = await db.query<{
    productId: string;
    lastChangeAt: Date;
    publishedCount: number;
    topicsInputHash: string | null;
    statePublishedCount: number | null;
    refreshedAt: Date | null;
    failureCount: number | null;
    hasState: boolean;
  }>(
    `with recent as (
       -- Bounded before the per-product count: seen and backed-off products drop out here.
       select r.product_id from review r
       left join product_ai_refresh_state st
         on st.tenant_id = r.tenant_id and st.product_id = r.product_id
       where r.tenant_id = $1 and r.subject_kind = 'product' and r.updated_at > $3
         and r.product_id is not null
         and (st.product_id is null
              or (r.updated_at > st.attempted_at and st.next_attempt_at <= $2))
       group by r.product_id
       order by max(r.updated_at), r.product_id
       limit $4
     ), unseen as (
       select s.product_id from product_rating_summary s
       where s.tenant_id = $1 and s.product_id is not null and s.published_count >= 3
         and not exists (
           select 1 from product_ai_refresh_state st
           where st.tenant_id = s.tenant_id and st.product_id = s.product_id
         )
       limit $4
     ), candidates as (
       select product_id from recent union select product_id from unseen
     )
     select c.product_id as "productId", agg.last_change as "lastChangeAt",
       agg.published as "publishedCount", st.topics_input_hash as "topicsInputHash",
       st.published_count as "statePublishedCount", st.refreshed_at as "refreshedAt",
       st.failure_count as "failureCount", st.product_id is not null as "hasState"
     from candidates c
     cross join lateral (
       select max(r.updated_at) as last_change,
         count(*) filter (where r.state = 'published')::int as published
       from review r
       where r.tenant_id = $1 and r.product_id = c.product_id and r.subject_kind = 'product'
     ) agg
     left join product_ai_refresh_state st on st.tenant_id = $1 and st.product_id = c.product_id
     where agg.last_change is not null
       and (st.product_id is null or agg.last_change > st.attempted_at)
       and (st.product_id is null or st.next_attempt_at <= $2)
     order by agg.last_change, c.product_id
     limit $4`,
    [tenant, now, changedSince, limit],
  );
  return rows.map((row) => ({
    productId: row.productId,
    lastChangeAt: row.lastChangeAt,
    publishedCount: row.publishedCount,
    state: row.hasState
      ? {
          topicsInputHash: row.topicsInputHash,
          publishedCount: row.statePublishedCount ?? 0,
          refreshedAt: row.refreshedAt,
          failureCount: row.failureCount ?? 0,
        }
      : null,
  }));
}

/** The pass is done with every review change up to `seenChangeAt`. Clears any failure backoff. */
export async function markRefreshSeen(
  db: Db,
  tenant: string,
  product: string,
  seenChangeAt: Date,
  now: Date,
): Promise<void> {
  await db.query(
    `insert into product_ai_refresh_state as s
       (tenant_id, product_id, attempted_at, next_attempt_at)
     values ($1, $2, $3, $4)
     on conflict (tenant_id, product_id) do update set
       attempted_at = greatest(s.attempted_at, excluded.attempted_at),
       next_attempt_at = excluded.next_attempt_at,
       failure_count = 0`,
    [tenant, product, seenChangeAt, now],
  );
}

/** A refresh failed: retry at `retryAt` and count the failure. The change stays unseen. */
export async function markRefreshFailed(
  db: Db,
  tenant: string,
  product: string,
  retryAt: Date,
): Promise<void> {
  await db.query(
    `insert into product_ai_refresh_state as s
       (tenant_id, product_id, attempted_at, next_attempt_at, failure_count)
     values ($1, $2, '-infinity', $3, 1)
     on conflict (tenant_id, product_id) do update set
       next_attempt_at = excluded.next_attempt_at,
       failure_count = s.failure_count + 1`,
    [tenant, product, retryAt],
  );
}
