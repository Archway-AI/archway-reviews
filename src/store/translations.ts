import type pg from "pg";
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
 * Runs `fn` on one client while it holds a session advisory lock for `key`, or returns
 * `{ claimed: false }` at once when another session holds it. App instances share the lock, so
 * only one of them calls the provider for a key. `fn` gets the client so the work needs no second
 * pool connection; the lock is released before the client goes back to the pool.
 */
export async function withTranslationClaim<T>(
  pool: pg.Pool,
  key: string,
  fn: (db: Db) => Promise<T>,
): Promise<{ readonly claimed: false } | { readonly claimed: true; readonly value: T }> {
  const db = await pool.connect();
  const lockKey = `review_translation:${key}`;
  let broken: Error | undefined;
  try {
    const { rows } = await db.query<{ locked: boolean }>(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked",
      [lockKey],
    );
    if (rows[0]?.locked !== true) return { claimed: false };
    try {
      return { claimed: true, value: await fn(db) };
    } finally {
      await db.query("select pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]).catch(() => {
        // A session that cannot unlock may still hold the lock: close it instead of reusing it.
        broken = new Error("review_translation claim was not released");
      });
    }
  } catch (error) {
    broken ??= error instanceof Error ? error : new Error("review_translation claim failed");
    throw error;
  } finally {
    db.release(broken);
  }
}

/**
 * Stores a translation unless one exists for the same key, and returns the stored row. A second
 * writer for the same key keeps the first row, so a review is translated at most once per
 * revision and locale even when two requests race.
 *
 * Returns undefined, and stores nothing, when the review was erased or scrubbed since its text was
 * read. The review row is locked first (`for no key update`, which also covers the caller's
 * language update), so an erasure either commits before this check or waits for this transaction
 * and then removes the row (migration 0037's trigger).
 */
export async function saveTranslation(
  db: Pick<Db, "query">,
  tenantId: string,
  row: Omit<TranslationRow, "createdAt">,
  now: Date,
): Promise<{ readonly row: TranslationRow; readonly inserted: boolean } | undefined> {
  const live = await db.query(
    `select 1 from review r
     join review_revision v on v.review_id = r.id and v.n = $3
     where r.tenant_id = $1 and r.id = $2 and r.state <> 'erased' and r.scrubbed_at is null
       and r.erased_at is null and v.erased_at is null and v.body is not null
     for no key update of r`,
    [tenantId, row.reviewId, row.revision],
  );
  if (live.rows.length === 0) return undefined;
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

/**
 * Records the language the provider identified. It replaces a stored value too: the stored value
 * may be the heuristic detector's guess or a storefront locale, and the model read the text itself.
 * Language filters and translation then use the corrected value.
 */
export async function setReviewLanguage(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  language: string,
): Promise<void> {
  await db.query(
    `update review set language = $3
     where tenant_id = $1 and id = $2 and language is distinct from $3
       and state <> 'erased' and scrubbed_at is null`,
    [tenantId, reviewId, language],
  );
}
