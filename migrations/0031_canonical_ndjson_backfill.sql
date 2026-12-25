-- Canonical NDJSON backfill (archway.migration.v1): persist the upstream modification watermark
-- (`source_updated_at`) and soft-delete tombstone timestamp (`source_deleted_at`) on `review` so
-- historical backfills enforce monotonic watermark ordering and record soft-deletes without
-- hard-deleting rows or overwriting newer moderated/live reviews.

alter table public.review
  add column if not exists source_updated_at timestamptz,
  add column if not exists source_deleted_at timestamptz;
