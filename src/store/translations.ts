import type { Locale } from "../domain/locales.ts";
import type { Db } from "./db.ts";

/** One cached machine translation of one review revision into one locale (migration 0037). */
export interface TranslationRow {
  readonly reviewId: string;
  readonly revision: number;
  readonly targetLang: Locale;
  readonly sourceLang: string;
  readonly title: string | null;
  readonly body: string;
  readonly provider: string;
  readonly createdAt: Date;
}

/** Every query aliases `review_translation` as `t`. */
const COLUMNS = `t.review_id as "reviewId", t.revision_n as revision, t.target_lang as "targetLang",
  t.source_lang as "sourceLang", t.title_translated as title, t.body_translated as body, t.provider,
  t.created_at as "createdAt"`;

/** Cached translations for exactly these review revisions, keyed by review id. Needs the tenant scope. */
export async function findTranslations(
  db: Pick<Db, "query">,
  tenantId: string,
  targetLang: Locale,
  keys: readonly { readonly reviewId: string; readonly revision: number }[],
): Promise<Map<string, TranslationRow>> {
  const found = new Map<string, TranslationRow>();
  if (keys.length === 0) return found;
  const { rows } = await db.query<TranslationRow>(
    `select ${COLUMNS} from review_translation t
     join unnest($3::uuid[], $4::int[]) as k(review_id, revision_n)
       on k.review_id = t.review_id and k.revision_n = t.revision_n
     where t.tenant_id = $1 and t.target_lang = $2`,
    [tenantId, targetLang, keys.map((k) => k.reviewId), keys.map((k) => k.revision)],
  );
  for (const row of rows) found.set(row.reviewId, row);
  return found;
}

/**
 * Stores a translation unless one exists for the same key, and returns the stored row. A second
 * writer for the same key keeps the first row, so a review is translated at most once per
 * revision and locale even when two requests race.
 */
export async function saveTranslation(
  db: Pick<Db, "query">,
  tenantId: string,
  row: Omit<TranslationRow, "createdAt">,
  now: Date,
): Promise<{ readonly row: TranslationRow; readonly inserted: boolean }> {
  const inserted = await db.query<TranslationRow>(
    `insert into review_translation as t (tenant_id, review_id, revision_n, target_lang, source_lang,
       title_translated, body_translated, provider, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (tenant_id, review_id, revision_n, target_lang) do nothing
     returning ${COLUMNS}`,
    [
      tenantId,
      row.reviewId,
      row.revision,
      row.targetLang,
      row.sourceLang,
      row.title,
      row.body,
      row.provider,
      now,
    ],
  );
  const fresh = inserted.rows[0];
  if (fresh) return { row: fresh, inserted: true };
  const existing = await findTranslations(db, tenantId, row.targetLang, [row]);
  const kept = existing.get(row.reviewId);
  if (!kept) throw new Error("review_translation row vanished after a conflicting insert");
  return { row: kept, inserted: false };
}

/** The text to translate: a review's current revision, unless the review is erased or scrubbed. */
export interface TranslationSource {
  readonly reviewId: string;
  readonly revision: number;
  readonly language: string | null;
  readonly rating: number;
  readonly title: string | null;
  readonly body: string;
}

export async function translationSource(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  revision?: number,
): Promise<TranslationSource | undefined> {
  const { rows } = await db.query<TranslationSource>(
    `select r.id as "reviewId", v.n as revision, r.language, v.rating, v.title, v.body
     from review r
     join review_revision v on v.review_id = r.id and v.n = coalesce($3::int, r.current_revision)
     where r.tenant_id = $1 and r.id = $2 and r.state <> 'erased' and r.scrubbed_at is null
       and r.erased_at is null and v.erased_at is null and v.body is not null`,
    [tenantId, reviewId, revision ?? null],
  );
  return rows[0];
}

/** Records the language a provider identified, only where the review's language is still unknown. */
export async function setLanguageIfUnknown(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  language: string,
): Promise<void> {
  await db.query(
    "update review set language = $3 where tenant_id = $1 and id = $2 and language is null",
    [tenantId, reviewId, language],
  );
}
