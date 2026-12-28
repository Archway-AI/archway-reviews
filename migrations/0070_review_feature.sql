SET LOCAL lock_timeout = '5s';

-- Existing rows start unselected. No copy of the text or customer identity.
alter table public.review
  add column featured_revision integer,
  add column featured_generation bigint,
  add column featured_by text,
  add column featured_at timestamptz,
  add column feature_version integer not null default 0,
  add constraint review_feature_is_published check (
    (featured_revision is null and featured_generation is null and featured_by is null and featured_at is null)
    or (featured_revision is not null and state = 'published' and featured_revision = published_revision
      and featured_generation is not null and featured_generation >= 0
      and featured_by is not null and btrim(featured_by) <> '' and featured_at is not null)
  ) not valid;

-- Invalidate open forms even when an unselected review is withdrawn and later
-- republished at the same revision. A pending edit leaves the public text alone.
create function public.reviews_clear_feature() returns trigger
language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if old.state = 'published' and
     (new.state <> 'published' or new.published_revision is distinct from old.published_revision) then
    new.featured_revision := null;
    new.featured_generation := null;
    new.featured_by := null;
    new.featured_at := null;
    -- Never let an exhausted counter prevent withdrawal, replacement or erasure.
    new.feature_version := least(old.feature_version::bigint + 1, 2147483647);
  elsif new.featured_revision is distinct from old.featured_revision
     or new.featured_generation is distinct from old.featured_generation then
    if old.state <> 'published' then
      raise exception 'Select a published review in a separate action';
    end if;
    new.feature_version := old.feature_version + 1;
  end if;
  return new;
end;
$$;

create trigger review_feature_before_update
before update of state, published_revision, featured_revision, featured_generation on public.review
for each row execute function public.reviews_clear_feature();
