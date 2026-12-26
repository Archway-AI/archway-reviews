-- Source identifiers stay on the tenant-scoped rows, including erased tombstones.
-- A mapping change cannot allocate a second identity for the same imported item.
alter table product_question
  add column yotpo_id text,
  add column yotpo_mapping text,
  add constraint question_yotpo_source check (
    (yotpo_id is null) = (yotpo_mapping is null)
    and yotpo_id ~ '^[1-9][0-9]{0,29}$'
    and yotpo_mapping ~ '^[a-f0-9]{64}$'
  );
create unique index question_yotpo_identity on product_question (tenant_id, yotpo_id)
  where yotpo_id is not null;

create index question_erased_tenant on product_question (tenant_id) where state='erased';

alter table product_answer
  add column yotpo_id text check (yotpo_id ~ '^[1-9][0-9]{0,29}$');
create unique index answer_yotpo_identity on product_answer (tenant_id, yotpo_id)
  where yotpo_id is not null;
