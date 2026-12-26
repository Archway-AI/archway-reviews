import type pg from "pg";

/** The table that records, per seeded review, its number `g`, its `kind` and both ratings. */
export const seedTable = (tenantId: string): string => `seed_${tenantId.replaceAll("-", "")}`;

/**
 * One tenant shaped like a backfilled store. `g % 20` picks the history of review g:
 *   0-8 published, 9 published with a pending edit (rating differs), 10 published after an
 *   unpublish was reverted, 11-12 rejected, 13 rejected on its second revision, 14 rejected after a
 *   publish was reverted, 15 unpublished, 16 unpublished with a pending edit, 17 pending,
 *   18 pending after its publish was reverted, 19 imported as rejected or unpublished with no
 *   decision row.
 */
export async function seedDecidedReviews(
  pool: pg.Pool,
  tenantId: string,
  now: Date,
  count: number,
): Promise<void> {
  const table = seedTable(tenantId);
  await pool.query(
    `create table ${table} as
     select g, gen_random_uuid() as id,
       gen_random_uuid() as d1, gen_random_uuid() as d2, gen_random_uuid() as d3,
       case g % 20
         when 9 then 'published_edit' when 10 then 'published_reverted'
         when 11 then 'rejected' when 12 then 'rejected' when 13 then 'rejected_edit'
         when 14 then 'rejected_after_revert' when 15 then 'unpublished'
         when 16 then 'unpublished_edit' when 17 then 'pending' when 18 then 'pending_reverted'
         when 19 then case when g % 40 = 19 then 'imported_rejected' else 'imported_unpublished' end
         else 'published' end as kind,
       case when g % 25 = 0 then null else 'p-' || (g % 37) end as product_id,
       $1::timestamptz - make_interval(mins => g / 2) as at,
       (1 + g % 5)::smallint as rating1,
       (1 + (g + 2) % 5)::smallint as rating2
     from generate_series(1, $2::int) as g`,
    [now, count],
  );
  await pool.query(
    `insert into review (
       id, tenant_id, subject_kind, product_id, author_display_name, source, collection_method,
       app_verification_status, verification_method, state, current_revision, published_revision,
       published_rating, submitted_at, published_at, created_at, updated_at)
     select id, $1, case when product_id is null then 'store' else 'product' end::subject_kind,
       product_id, 'Author ' || (g % 101), 'api', 'unsolicited',
       case when g % 3 = 0 then 'verified_buyer' else 'unverified' end::verification_status, 'none',
       case
         when kind like 'published%' then 'published'
         when kind in ('rejected', 'rejected_edit', 'rejected_after_revert', 'imported_rejected')
           then 'rejected'
         when kind in ('unpublished', 'unpublished_edit', 'imported_unpublished') then 'unpublished'
         else 'pending' end::publication_state,
       case when kind like '%edit' then 2 else 1 end,
       case when kind like 'published%' or kind like 'unpublished%' then 1 end,
       case when kind like 'published%' then rating1 end,
       at, case when kind like 'published%' then at end, at, at
     from ${table}`,
    [tenantId],
  );
  await pool.query(
    `insert into review_revision (tenant_id, review_id, n, title, body, rating, body_hash, submitted_at)
     select $1::uuid, id, 1, 'Title ' || g,
       case when g % 9 = 0 then 'Loved the mug, great tea' else 'Body text ' || g end,
       rating1, md5(g::text), at
     from ${table}
     union all
     select $1::uuid, id, 2, 'Edited ' || g, 'Edited body with phone 555-' || g, rating2,
       md5('e' || g), at + interval '1 minute'
     from ${table} where kind like '%edit'`,
    [tenantId],
  );
  const decide = (select: string) =>
    pool.query(
      `insert into decision (
         id, tenant_id, review_id, revision_n, scope, action, reason_code, evidence, actor_kind,
         actor_id, actor_role, state_before, state_after, reverts_decision_id, command_id, at)
       select id, $1::uuid, review_id, revision_n, scope::decision_scope, action::decision_action,
         case when action in ('reject', 'unpublish') then 'spam_or_advertising' end::rejection_reason,
         case when action in ('reject', 'unpublish') then '{"kind": "note"}' end::jsonb,
         'person', 'perf-lead', 'lead', state_before::publication_state,
         state_after::publication_state, reverts, 'perf:' || id, at
       from (${select})
         as s (id, review_id, revision_n, scope, action, state_before, state_after, reverts, at)`,
      [tenantId],
    );
  await decide(
    `select d1, id, case when kind = 'rejected_edit' then 2 else 1 end, 'review',
       case when kind in ('rejected', 'rejected_edit') then 'reject' else 'publish' end,
       'pending',
       case when kind in ('rejected', 'rejected_edit') then 'rejected' else 'published' end,
       null::uuid, at + interval '1 hour'
     from ${table} where kind not in ('pending', 'imported_rejected', 'imported_unpublished')`,
  );
  await decide(
    `select d2, id, 1, 'review',
       case when kind in ('rejected_after_revert', 'pending_reverted') then 'revert' else 'unpublish' end,
       'published',
       case when kind in ('rejected_after_revert', 'pending_reverted') then 'pending' else 'unpublished' end,
       case when kind in ('rejected_after_revert', 'pending_reverted') then d1 end,
       at + interval '2 hours'
     from ${table}
     where kind in ('published_reverted', 'unpublished', 'unpublished_edit',
                    'rejected_after_revert', 'pending_reverted')
     union all
     select d2, id, 2, 'revision', 'reject', 'published', 'published', null, at + interval '2 hours'
     from ${table} where kind = 'published_edit' and g % 40 = 9`,
  );
  await decide(
    `select d3, id, 1, 'review',
       case when kind = 'published_reverted' then 'revert' else 'reject' end,
       case when kind = 'published_reverted' then 'unpublished' else 'pending' end,
       case when kind = 'published_reverted' then 'published' else 'rejected' end,
       case when kind = 'published_reverted' then d2 end, at + interval '3 hours'
     from ${table} where kind in ('published_reverted', 'rejected_after_revert')`,
  );
  await pool.query(
    `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at)
     select $1::uuid, id, true, false, 'Thanks ' || g || '-' || k, 'perf-lead',
       at + make_interval(hours => k)
     from ${table}, generate_series(1, 2) as k
     where g % 3 = 0 and (k = 1 or g % 6 = 0)`,
    [tenantId],
  );
  await pool.query(
    `insert into review_media (tenant_id, review_id, kind, storage_key, status)
     select $1::uuid, id, 'image', 'media/' || g, 'published' from ${table} where g % 4 = 0`,
    [tenantId],
  );
  await pool.query(
    `insert into screening_flag (tenant_id, review_id, revision_n, check_kind, span, created_at)
     select $1::uuid, id, 1, 'spam_links'::flag_check, 'span-' || g, at
     from ${table} where g % 5 = 0
     union all
     select $1::uuid, id, 2, 'personal_info'::flag_check, '555-' || g, at
     from ${table} where kind like '%edit'`,
    [tenantId],
  );
  await pool.query(
    `insert into review_attribute (
       tenant_id, review_id, attribute_key, attribute_label, value_text, numeric_scale, created_at)
     select $1::uuid, id, key, initcap(key), 'v' || g, 1 + g % 5, at
     from ${table}, unnest(array['fit', 'quality']) as key where g % 7 = 0`,
    [tenantId],
  );
}
