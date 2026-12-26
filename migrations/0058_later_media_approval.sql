-- A moderator can have the same text revision open before a new file arrives.
-- Returning shoppers' uploads require a separate decision on the exact media ID.
alter table public.review_media
  add column requires_media_approval boolean not null default false;
