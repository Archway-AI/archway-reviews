-- W1-C: merchant custom questions. A tenant defines neutral structured questions (fit scales,
-- choices, reviewer profile traits); verified buyers answer them on a review and the answers land
-- in `review_attribute` (0012). A definition never names or gates on the star rating
-- (FTC 16 CFR 465): there is no column that could hold such a condition.
-- Each kind stores only its own fields; the shape checks refuse the others.

create table custom_question_definition (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  attribute_key text not null check (attribute_key ~ '^[a-z0-9][a-z0-9_-]{0,48}$'),
  kind text not null
    check (kind in ('scale_1_5', 'single_choice', 'multi_choice', 'profile_attribute')),
  label text not null check (char_length(label) between 1 and 60),
  help_text text check (char_length(help_text) between 1 and 200),
  required boolean not null default false,
  enabled boolean not null default true,
  sort_order int not null default 0 check (sort_order between 0 and 10000),
  scope text not null default 'store' check (scope in ('store', 'products')),
  product_ids text[] not null default '{}'
    check (cardinality(product_ids) <= 500 and array_position(product_ids, null) is null),
  low_label text check (char_length(low_label) between 1 and 36),
  mid_label text check (char_length(mid_label) between 1 and 36),
  high_label text check (char_length(high_label) between 1 and 36),
  options text[]
    check (cardinality(options) between 2 and 12 and array_position(options, null) is null),
  max_selections smallint check (max_selections between 1 and 5),
  display_on_review_card boolean,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint custom_question_definition_attribute_key_uniq unique (tenant_id, attribute_key),
  constraint custom_question_definition_scope_products
    check ((scope = 'store') = (cardinality(product_ids) = 0)),
  constraint custom_question_definition_scale_shape check (
    kind <> 'scale_1_5' or (
      low_label is not null and mid_label is not null and high_label is not null
      and options is null and max_selections is null and display_on_review_card is null
    )
  ),
  constraint custom_question_definition_single_choice_shape check (
    kind <> 'single_choice' or (
      options is not null
      and low_label is null and mid_label is null and high_label is null
      and max_selections is null and display_on_review_card is null
    )
  ),
  constraint custom_question_definition_multi_choice_shape check (
    kind <> 'multi_choice' or (
      options is not null and max_selections is not null
      and max_selections <= cardinality(options)
      and low_label is null and mid_label is null and high_label is null
      and display_on_review_card is null
    )
  ),
  constraint custom_question_definition_profile_shape check (
    kind <> 'profile_attribute' or (
      options is not null and display_on_review_card is not null
      and low_label is null and mid_label is null and high_label is null
      and max_selections is null
    )
  )
);
create index custom_question_definition_order
  on custom_question_definition (tenant_id, sort_order, created_at);

alter table custom_question_definition enable row level security;
alter table custom_question_definition force row level security;
create policy custom_question_definition_tenant_isolation on custom_question_definition
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The same grant as scripts/grant-app-role.sql, so a database migrated without rerunning that
-- script still lets the app role use the table. The role may not exist yet (local test clusters).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'reviews_app') then
    grant select, insert, update, delete on public.custom_question_definition to reviews_app;
  end if;
end;
$$;
