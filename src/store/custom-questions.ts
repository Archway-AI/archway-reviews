import type {
  AttributeValueCount,
  CustomQuestion,
  CustomQuestionDefinition,
  CustomQuestionKind,
  CustomQuestionScope,
} from "../domain/custom-questions.ts";
import { ReviewError } from "../domain/errors.ts";
import type { ReviewAttribute } from "../domain/review-attributes.ts";
import { isPgError, type Db } from "./db.ts";

const COLUMNS = `id, attribute_key as "attributeKey", kind, label, help_text as "helpText", required,
  enabled, sort_order as "sortOrder", scope, product_ids as "productIds",
  variant_product_id as "variantProductId", variant_ids as "variantIds", low_label as "lowLabel",
  mid_label as "midLabel", high_label as "highLabel", options, max_selections as "maxSelections",
  display_on_review_card as "displayOnReviewCard", created_at as "createdAt",
  updated_at as "updatedAt"`;

const KEY_TAKEN = "custom_question_definition_attribute_key_uniq";

interface QuestionRow {
  readonly id: string;
  readonly attributeKey: string;
  readonly kind: CustomQuestionKind;
  readonly label: string;
  readonly helpText: string | null;
  readonly required: boolean;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly scope: CustomQuestionScope;
  readonly productIds: string[];
  readonly variantProductId: string | null;
  readonly variantIds: string[] | null;
  readonly lowLabel: string | null;
  readonly midLabel: string | null;
  readonly highLabel: string | null;
  readonly options: string[] | null;
  readonly maxSelections: number | null;
  readonly displayOnReviewCard: boolean | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** The table's shape checks guarantee each kind's own columns are set. */
function toQuestion(row: QuestionRow): CustomQuestion {
  const common = {
    id: row.id,
    attributeKey: row.attributeKey,
    label: row.label,
    helpText: row.helpText,
    required: row.required,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    ...(row.scope === "variants"
      ? { scope: row.scope, variantProductId: row.variantProductId!, variantIds: row.variantIds! }
      : { scope: row.scope }),
    productIds: row.productIds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  switch (row.kind) {
    case "scale_1_5":
      return {
        ...common,
        kind: row.kind,
        lowLabel: row.lowLabel!,
        midLabel: row.midLabel!,
        highLabel: row.highLabel!,
      };
    case "single_choice":
      return { ...common, kind: row.kind, options: row.options! };
    case "multi_choice":
      return {
        ...common,
        kind: row.kind,
        options: row.options!,
        maxSelections: row.maxSelections!,
      };
    case "profile_attribute":
      return {
        ...common,
        kind: row.kind,
        options: row.options!,
        displayOnReviewCard: row.displayOnReviewCard!,
      };
  }
}

/** `$1` is the tenant; the definition fills `$2`..`$16` in column order. */
function definitionParams(question: CustomQuestionDefinition): unknown[] {
  return [
    question.label,
    question.helpText,
    question.required,
    question.enabled,
    question.sortOrder,
    question.scope,
    question.productIds,
    question.kind === "scale_1_5" ? question.lowLabel : null,
    question.kind === "scale_1_5" ? question.midLabel : null,
    question.kind === "scale_1_5" ? question.highLabel : null,
    question.kind === "scale_1_5" ? null : question.options,
    question.kind === "multi_choice" ? question.maxSelections : null,
    question.kind === "profile_attribute" ? question.displayOnReviewCard : null,
    question.variantProductId ?? null,
    question.variantIds ?? null,
  ];
}

/** Serializes every change to one tenant's questions, so the caps hold under concurrency. */
export async function lockCustomQuestions(db: Db, tenantId: string): Promise<void> {
  await db.query(
    `select pg_advisory_xact_lock(hashtextextended($1::text || ':custom_questions', 0))`,
    [tenantId],
  );
}

export async function countCustomQuestions(
  db: Db,
  tenantId: string,
): Promise<{ total: number; enabled: number }> {
  const { rows } = await db.query<{ total: number; enabled: number }>(
    `select count(*)::int as total, (count(*) filter (where enabled))::int as enabled
     from custom_question_definition where tenant_id = $1`,
    [tenantId],
  );
  return rows[0] ?? { total: 0, enabled: 0 };
}

/** Every definition, in display order. */
export async function listCustomQuestions(db: Db, tenantId: string): Promise<CustomQuestion[]> {
  const { rows } = await db.query<QuestionRow>(
    `select ${COLUMNS} from custom_question_definition where tenant_id = $1
     order by sort_order, created_at, id`,
    [tenantId],
  );
  return rows.map(toQuestion);
}

/** Matches only while the tenant `$1` is installed and not being redacted. */
const TENANT_ACTIVE = `exists (
  select 1 from tenant t
  where t.id = $1
    and t.uninstalled_at is null and t.redact_requested_at is null and t.redacted_at is null
)`;

/**
 * Every definition, in display order, or none once the tenant is uninstalled or being redacted.
 * For public reads: the public key cache keeps an inactive shop's tenant id for up to a minute.
 */
export async function listActiveCustomQuestions(
  db: Db,
  tenantId: string,
): Promise<CustomQuestion[]> {
  const { rows } = await db.query<QuestionRow>(
    `select ${COLUMNS} from custom_question_definition
     where tenant_id = $1 and ${TENANT_ACTIVE}
     order by sort_order, created_at, id`,
    [tenantId],
  );
  return rows.map(toQuestion);
}

export async function findCustomQuestion(
  db: Db,
  tenantId: string,
  id: string,
): Promise<CustomQuestion | undefined> {
  const { rows } = await db.query<QuestionRow>(
    `select ${COLUMNS} from custom_question_definition where tenant_id = $1 and id = $2`,
    [tenantId, id],
  );
  const row = rows[0];
  return row && toQuestion(row);
}

/** Throws `command_conflict` `attribute_key_taken` when the tenant already uses the key. */
export async function insertCustomQuestion(
  db: Db,
  tenantId: string,
  question: CustomQuestionDefinition,
  now: Date,
): Promise<CustomQuestion> {
  try {
    const { rows } = await db.query<QuestionRow>(
      `insert into custom_question_definition
         (tenant_id, label, help_text, required, enabled, sort_order, scope, product_ids,
          low_label, mid_label, high_label, options, max_selections, display_on_review_card,
          variant_product_id, variant_ids, attribute_key, kind, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $19)
       returning ${COLUMNS}`,
      [tenantId, ...definitionParams(question), question.attributeKey, question.kind, now],
    );
    return toQuestion(rows[0]!);
  } catch (error) {
    if (isPgError(error, "23505") && (error as { constraint?: unknown }).constraint === KEY_TAKEN) {
      throw new ReviewError("command_conflict", { reason: "attribute_key_taken" });
    }
    throw error;
  }
}

/** Rewrites the mutable columns. `kind` and `attribute_key` never change. */
export async function updateCustomQuestion(
  db: Db,
  tenantId: string,
  id: string,
  question: CustomQuestionDefinition,
  now: Date,
): Promise<CustomQuestion | undefined> {
  const { rows } = await db.query<QuestionRow>(
    `update custom_question_definition
     set label = $2, help_text = $3, required = $4, enabled = $5, sort_order = $6, scope = $7,
       product_ids = $8, low_label = $9, mid_label = $10, high_label = $11, options = $12,
       max_selections = $13, display_on_review_card = $14, variant_product_id = $15,
       variant_ids = $16, updated_at = $18
     where tenant_id = $1 and id = $17
     returning ${COLUMNS}`,
    [tenantId, ...definitionParams(question), id, now],
  );
  const row = rows[0];
  return row && toQuestion(row);
}

export async function deleteCustomQuestion(db: Db, tenantId: string, id: string): Promise<boolean> {
  const result = await db.query(
    "delete from custom_question_definition where tenant_id = $1 and id = $2",
    [tenantId, id],
  );
  return (result.rowCount ?? 0) > 0;
}

/** shop/redact: drops every definition the tenant made. */
export async function deleteCustomQuestionsForTenant(db: Db, tenantId: string): Promise<void> {
  await db.query("delete from custom_question_definition where tenant_id = $1", [tenantId]);
}

/**
 * The review the link's order wrote, locked for the answer write. Only pending and published
 * reviews take answers; rejected, unpublished and erased ones never match.
 */
export async function lockOrderReview(
  db: Db,
  tenantId: string,
  reviewId: string,
  orderId: string,
): Promise<{ productId: string | null; variantId: string | null } | undefined> {
  const { rows } = await db.query<{ productId: string | null; variantId: string | null }>(
    `select product_id as "productId", variant_id as "variantId" from review
     where tenant_id = $1 and id = $2 and order_id = $3 and state in ('pending', 'published')
     for update`,
    [tenantId, reviewId, orderId],
  );
  return rows[0];
}

/** Read only occupied keys. A single order may have many reviewed products. */
export async function reviewAttributeKeys(
  db: Db,
  tenantId: string,
  reviewIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (reviewIds.length === 0) return new Map();
  const { rows } = await db.query<{ reviewId: string; keys: string[] }>(
    `select review_id as "reviewId", array_agg(attribute_key) as keys
     from review_attribute
     where tenant_id = $1 and review_id = any($2::uuid[])
     group by review_id`,
    [tenantId, reviewIds],
  );
  return new Map(rows.map(({ reviewId, keys }) => [reviewId, keys]));
}

/** Write the scope validated for this submission, even if a definition changes concurrently. */
export async function replaceQuestionAttributes(
  db: Db,
  tenantId: string,
  reviewId: string,
  questions: readonly CustomQuestion[],
  rows: readonly ReviewAttribute[],
  now: Date,
): Promise<void> {
  const visibility = new Map(
    questions.map((q) => [
      q.attributeKey,
      q.scope === "variants"
        ? "variant"
        : q.kind === "profile_attribute" && !q.displayOnReviewCard
          ? "aggregate"
          : "public",
    ]),
  );
  await db.query(
    `delete from review_attribute
     where tenant_id = $1 and review_id = $2 and attribute_key = any($3::text[])`,
    [tenantId, reviewId, [...visibility.keys()]],
  );
  await db.query(
    `insert into review_attribute
     (tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at, visibility)
     select $1, $2, "attributeKey", "attributeLabel", "valueText", "numericScale", $4, visibility
     from jsonb_to_recordset($3::jsonb)
       as a("attributeKey" text, "attributeLabel" text, "valueText" text, "numericScale" smallint, visibility text)`,
    [
      tenantId,
      reviewId,
      JSON.stringify(rows.map((r) => ({ ...r, visibility: visibility.get(r.attributeKey) }))),
      now,
    ],
  );
}

/**
 * Published answers for one product under `keys`, grouped by stored value. None once the tenant
 * is uninstalled or being redacted.
 */
export async function attributeValueCounts(
  db: Db,
  tenantId: string,
  productId: string,
  keys: readonly string[],
): Promise<AttributeValueCount[]> {
  const { rows } = await db.query<AttributeValueCount>(
    `select a.attribute_key as "attributeKey", a.value_text as "valueText",
       a.numeric_scale as "numericScale", count(*)::int as count
     from review_attribute a
     join review r on r.tenant_id = a.tenant_id and r.id = a.review_id
     where a.tenant_id = $1 and r.tenant_id = $1 and r.product_id = $2 and r.state = 'published'
       and a.visibility <> 'variant' and a.attribute_key = any($3::text[])
       and ${TENANT_ACTIVE}
     group by a.attribute_key, a.value_text, a.numeric_scale`,
    [tenantId, productId, keys],
  );
  return rows;
}
