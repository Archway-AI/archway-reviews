-- A variant question is never a product-wide question. Older readers that only
-- know store scope or check product_ids cannot expand it to the whole product.
alter table custom_question_definition
  add column variant_product_id text,
  add column variant_ids text[],
  drop constraint custom_question_definition_scope_check,
  drop constraint custom_question_definition_scope_products,
  add constraint custom_question_definition_scope_check check (scope in ('store','products','variants')),
  add constraint custom_question_definition_scope_products check (
    (scope = 'products') = (cardinality(product_ids) > 0)
  ),
  add constraint custom_question_definition_variant_target check (
    case when scope = 'variants' then
      variant_product_id is not null and variant_product_id ~ '^[A-Za-z0-9_:./-]{1,128}$'
      and variant_ids is not null and array_ndims(variant_ids) = 1
      and cardinality(variant_ids) between 1 and 500 and array_position(variant_ids, null) is null
    else variant_product_id is null and variant_ids is null end
  );
