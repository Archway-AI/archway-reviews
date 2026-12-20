-- Each model call for a product summary takes a number from one shared sequence before it calls the
-- model. A save for unchanged reviews replaces the stored summary only when its number is higher,
-- so an older call that finishes last cannot overwrite a newer one on any worker or host. Existing
-- rows start at 0, below every number the sequence gives.

create sequence if not exists public.product_ai_summary_generation_seq;

alter table public.product_ai_summary
  add column if not exists generation_seq bigint not null default 0;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant usage, select on sequence public.product_ai_summary_generation_seq to reviews_app;
  end if;
end;
$$;
