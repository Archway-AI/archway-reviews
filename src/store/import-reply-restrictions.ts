import type { Db } from "./db.ts";

interface Restriction {
  source: string;
  sourceId: string;
  productId: string | null;
  variantId: string | null;
  digest: string;
}

export async function saveReplyRestrictions(
  db: Db,
  tenantId: string,
  rows: readonly Restriction[],
) {
  if (!rows.length) return;
  await db.query(
    `insert into import_reply_restriction(tenant_id,reference_digest,product_digest,permission_digest)
     select $1, ref, import_reply_permission(ref,product,null,decode(body,'hex')),
            import_reply_permission(ref,product,variant,decode(body,'hex'))
     from (
       select import_reply_reference($1,source,source_id) as ref, product, variant, body
       from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[])
         as u(source,source_id,product,variant,body)
     ) v
     on conflict do nothing`,
    [
      tenantId,
      rows.map((r) => r.source),
      rows.map((r) => r.sourceId),
      rows.map((r) => r.productId),
      rows.map((r) => r.variantId),
      rows.map((r) => r.digest),
    ],
  );
}

interface Candidate extends Omit<Restriction, "sourceId" | "digest"> {
  id: string;
  sourceId: string | null;
  digest: string | null;
}

// Consider existing aliases and references first linked in this transaction.
// Probe only actual candidate replies. A source may have many rejected copies.
export async function restrictedReplies(db: Db, tenantId: string, rows: readonly Candidate[]) {
  const result = new Map<string, Set<string>>();
  if (!rows.length) return result;
  const blocked = await db.query<{ id: string; digest: string }>(
    `with incoming as materialized (
       select * from unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
         as u(id,source,source_id,product,variant,body)
     ), refs as materialized (
       select id, import_reply_reference($1,source,source_id) as ref from incoming where source_id is not null
       union
       select review_id, import_reply_reference(tenant_id,source,source_id)
       from review_external_ref where tenant_id=$1 and review_id=any($2::uuid[])
     ), published as materialized (
       select review_id as id,sha256(convert_to(body,'UTF8')) as digest from reply
       where tenant_id=$1 and review_id=any($2::uuid[]) and author_id='import'
         and shown_on_site and not emailed and edited_at is null
     ), replies as materialized (
       select id,decode(body,'hex') as digest from incoming where body is not null
       union
       select id,digest from published
     ), targets as (
       select distinct id,product,variant from incoming
     )
     select distinct r.id,encode(r.digest,'hex') as digest
     from replies r join refs f using(id) join targets t using(id)
     join import_reply_restriction p on p.tenant_id=$1 and p.reference_digest=f.ref
       and p.product_digest=import_reply_permission(f.ref,t.product,null,r.digest)
       and (p.product_digest=p.permission_digest
            or p.permission_digest=import_reply_permission(f.ref,t.product,t.variant,r.digest)
            or (t.variant is null and not exists (
              select 1 from published v where v.id=r.id and v.digest=r.digest
            )))`,
    [
      tenantId,
      rows.map((r) => r.id),
      rows.map((r) => r.source),
      rows.map((r) => r.sourceId),
      rows.map((r) => r.productId),
      rows.map((r) => r.variantId),
      rows.map((r) => r.digest),
    ],
  );
  for (const { id, digest } of blocked.rows) {
    const bodies = result.get(id) ?? new Set<string>();
    bodies.add(digest);
    result.set(id, bodies);
  }
  return result;
}
