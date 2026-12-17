-- Composite references bind children to the same tenant even during FK checks.
create table product_question (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  product_id text not null,
  author_display_name text,
  author_email_hmac text,
  author_email_key_id text,
  body text not null,
  state text not null check (state in ('pending', 'published', 'hidden', 'erased')),
  submitted_at timestamptz not null,
  published_at timestamptz,
  unique (tenant_id, id)
);
create index question_product on product_question (tenant_id, product_id, state, submitted_at desc);
create index question_email on product_question (tenant_id, author_email_hmac)
  where author_email_hmac is not null;

create table product_answer (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenant (id) on delete cascade,
  question_id uuid not null,
  author_kind text not null check (author_kind in ('merchant', 'verified_buyer')),
  author_id text,
  author_display_name text,
  body text not null,
  state text not null check (state in ('published', 'hidden', 'erased')),
  created_at timestamptz not null,
  foreign key (tenant_id, question_id) references product_question (tenant_id, id) on delete cascade
);
create index answer_question on product_answer (tenant_id, question_id, created_at asc);
create index answer_author on product_answer (tenant_id, author_id)
  where author_id is not null;

create table review_attribute (
  tenant_id uuid not null references tenant (id) on delete cascade,
  review_id uuid not null,
  attribute_key text not null,
  attribute_label text not null,
  value_text text not null,
  numeric_scale smallint check (numeric_scale between 1 and 5),
  created_at timestamptz not null,
  primary key (tenant_id, review_id, attribute_key),
  foreign key (tenant_id, review_id) references review (tenant_id, id) on delete cascade
);
create index attribute_values on review_attribute (tenant_id, attribute_key, value_text);

create table product_ai_summary (
  tenant_id uuid not null references tenant (id) on delete cascade,
  product_id text not null,
  source_review_count int not null check (source_review_count >= 3),
  min_rating_seen smallint not null check (min_rating_seen between 1 and 5),
  max_rating_seen smallint not null check (max_rating_seen between min_rating_seen and 5),
  positive_themes jsonb not null default '[]'::jsonb,
  critical_themes jsonb not null default '[]'::jsonb,
  summary_text text not null,
  model_id text not null,
  input_hash text not null,
  generated_at timestamptz not null,
  primary key (tenant_id, product_id),
  check (jsonb_array_length(positive_themes) between (max_rating_seen >= 4)::int and 5),
  check (jsonb_array_length(critical_themes) between (min_rating_seen <= 3)::int and 5)
);

alter table product_question enable row level security;
alter table product_question force row level security;
create policy product_question_tenant_isolation on product_question
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table product_answer enable row level security;
alter table product_answer force row level security;
create policy product_answer_tenant_isolation on product_answer
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table review_attribute enable row level security;
alter table review_attribute force row level security;
create policy review_attribute_tenant_isolation on review_attribute
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table product_ai_summary enable row level security;
alter table product_ai_summary force row level security;
create policy product_ai_summary_tenant_isolation on product_ai_summary
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
