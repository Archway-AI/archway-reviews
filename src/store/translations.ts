import type { Locale } from "../domain/locales.ts";
import type { Db } from "./db.ts";
import { lockTenantLifecycle } from "./tenants.ts";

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

/** The cache key: one review revision in one target locale. A lease guards one key. */
export interface TranslationKey {
  readonly reviewId: string;
  readonly revision: number;
  readonly targetLang: Locale;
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
 * Claims the right to call the provider for `key` for `ttlSec` seconds by the database clock, or
 * returns false when another owner holds a lease that has not expired. Run it in a short tenant
 * transaction and commit before calling the provider, so no connection waits on the model.
 */
export async function claimTranslationLease(
  db: Pick<Db, "query">,
  tenantId: string,
  key: TranslationKey,
  ownerToken: string,
  ttlSec: number,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into review_translation_lease as l
       (tenant_id, review_id, revision_n, target_lang, owner_token, expires_at)
     values ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6))
     on conflict (tenant_id, review_id, revision_n, target_lang) do update
       set owner_token = excluded.owner_token, expires_at = excluded.expires_at
       where l.expires_at <= clock_timestamp()`,
    [tenantId, key.reviewId, key.revision, key.targetLang, ownerToken, ttlSec],
  );
  return rowCount === 1;
}

/**
 * Whether `ownerToken` still holds the lease for `key`. Locks the lease row, so no other worker
 * takes it over before the caller commits. Lock the tenant first.
 */
export async function holdsTranslationLease(
  db: Pick<Db, "query">,
  tenantId: string,
  key: TranslationKey,
  ownerToken: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from review_translation_lease
     where tenant_id = $1 and review_id = $2 and revision_n = $3 and target_lang = $4
       and owner_token = $5
     for update`,
    [tenantId, key.reviewId, key.revision, key.targetLang, ownerToken],
  );
  return rowCount === 1;
}

/** Drops the lease for `key` if `ownerToken` still holds it. */
export async function releaseTranslationLease(
  db: Pick<Db, "query">,
  tenantId: string,
  key: TranslationKey,
  ownerToken: string,
): Promise<void> {
  await db.query(
    `delete from review_translation_lease
     where tenant_id = $1 and review_id = $2 and revision_n = $3 and target_lang = $4
       and owner_token = $5`,
    [tenantId, key.reviewId, key.revision, key.targetLang, ownerToken],
  );
}

/**
 * Stores a translation unless one exists for the same key, and returns the stored row. A second
 * writer for the same key keeps the first row, so a review is translated at most once per
 * revision and locale even when two requests race.
 *
 * Returns undefined, and stores nothing, when the tenant is not active, or when the revision is no
 * longer the review's published one (unpublished, rejected, edited, erased or scrubbed since its
 * text was read). The tenant row is locked first, then the review row (`for no key update`, which
 * also covers the caller's language update), so an erasure either commits before this check or
 * waits for this transaction and then removes the row (migration 0037's trigger).
 */
export async function saveTranslation(
  db: Db,
  tenantId: string,
  row: Omit<TranslationRow, "createdAt">,
  now: Date,
): Promise<{ readonly row: TranslationRow; readonly inserted: boolean } | undefined> {
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return undefined;
  const live = await db.query(
    `select 1 from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1 and r.id = $2 and r.state = 'published'
       and r.published_revision is not null and r.published_revision = $3
       and r.scrubbed_at is null and r.erased_at is null
       and v.erased_at is null and v.body is not null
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

/**
 * The text to translate: a published review's published revision. It carries no star rating, so
 * nothing the review text says can make the model repeat one (FTC 16 CFR 465).
 */
export interface TranslationSource {
  readonly reviewId: string;
  readonly revision: number;
  readonly language: string | null;
  readonly title: string | null;
  readonly body: string;
}

/**
 * The published revision of a published review, or undefined. With `revision`, also undefined
 * unless that revision is the published one. Pending, rejected, unpublished, erased and scrubbed
 * reviews are never translated.
 */
export async function translationSource(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
  revision?: number,
): Promise<TranslationSource | undefined> {
  const { rows } = await db.query<TranslationSource>(
    `select r.id as "reviewId", v.n as revision, r.language, v.title, v.body
     from review r
     join review_revision v on v.review_id = r.id and v.n = r.published_revision
     where r.tenant_id = $1 and r.id = $2 and r.state = 'published'
       and r.published_revision is not null
       and ($3::int is null or r.published_revision = $3::int)
       and r.scrubbed_at is null and r.erased_at is null
       and v.erased_at is null and v.body is not null`,
    [tenantId, reviewId, revision ?? null],
  );
  return rows[0];
}

/**
 * Records the language the provider identified. It replaces a stored value too: the stored value
 * may be the heuristic detector's guess or a storefront locale, and the model read the text itself.
 * Language filters and translation then use the corrected value. Locks the tenant first and
 * changes nothing when it is not active.
 */
export async function setReviewLanguage(
  db: Db,
  tenantId: string,
  reviewId: string,
  language: string,
): Promise<void> {
  if ((await lockTenantLifecycle(db, tenantId)) !== "active") return;
  await db.query(
    `update review set language = $3
     where tenant_id = $1 and id = $2 and language is distinct from $3
       and state <> 'erased' and scrubbed_at is null`,
    [tenantId, reviewId, language],
  );
}
