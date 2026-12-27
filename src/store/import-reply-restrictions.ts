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
  scope?:
    | {
        readonly aliases: ReadonlySet<string>;
        readonly variants: ReadonlySet<string | null>;
      }
    | undefined;
  digest: string | null;
}

// A correction received before the reference links uses the normalized
// product. Always probe the stored key too. Only Okendo references support
// this spelling, including when a different vendor triggered the check.
export function permissionProducts(
  product: "r.product" | "r.product_id",
  okendo: "f.okendo" | "alias_key.okendo",
) {
  return `cross join lateral (
    select ${product} as product
    union all
    select substr(${product}, length('shopify-') + 1)
    where ${okendo} and ${product} ~ '^shopify-[0-9]{1,20}$'
  ) scope`;
}

// Consider existing aliases and references first linked in this transaction.
// Probe only actual candidate replies. A source may have many rejected copies.
// Preview passes pending restrictions after resolving each source reference to
// a review. Both paths must distinguish a new reply from one already public.
export async function restrictedReplies(
  db: Db,
  tenantId: string,
  rows: readonly Candidate[],
  pending: readonly { id: string; digest: string; variantId: string | null }[] = [],
) {
  const result = new Map<string, Set<string>>();
  if (!rows.length) return result;
  // Only another accepted proposal with this exact digest can contribute
  // its variant. A blank sibling can contribute a reference, never a variant.
  const expanded = new Map<string, Set<ReadonlySet<string | null>>>();
  const variants: Candidate[] = [];
  for (const row of rows) {
    if (!row.scope) continue;
    const groups = expanded.get(row.id) ?? new Set<ReadonlySet<string | null>>();
    if (groups.has(row.scope.variants)) continue;
    groups.add(row.scope.variants);
    expanded.set(row.id, groups);
    for (const variantId of row.scope.variants) {
      if (variantId === row.variantId) continue;
      if (variants.length === 500) {
        await withAliases(variants, 0);
        variants.length = 0;
      }
      variants.push({ ...row, variantId });
    }
  }
  await withAliases(variants.length ? [...rows, ...variants] : rows, rows.length);
  return result;

  async function withAliases(probes: readonly Candidate[], originalCount: number) {
    const seen = new Map<string, Set<ReadonlySet<string>>>();
    const extra: Candidate[] = [];
    for (const row of probes) {
      const aliases = row.scope?.aliases;
      if (!aliases) continue;
      const groups = seen.get(row.id) ?? new Set<ReadonlySet<string>>();
      if (groups.has(aliases)) continue;
      groups.add(aliases);
      seen.set(row.id, groups);
      for (const sourceId of aliases) {
        if (sourceId === row.sourceId) continue;
        if (extra.length === 500) {
          await check([...probes, ...extra], originalCount);
          extra.length = 0;
        }
        extra.push({ ...row, sourceId, digest: null });
      }
    }
    await check(extra.length ? [...probes, ...extra] : probes, originalCount);
  }

  async function check(incoming: readonly Candidate[], originalCount: number) {
    const blocked = await db.query<{ id: string; digest: string }>(
      `with incoming as materialized (
       select * from unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
         with ordinality as u(id,source,source_id,product,variant,body,ord)
     ), refs as materialized (
       select id, import_reply_reference($1,source,source_id) as ref, source='import_okendo' as okendo
       from incoming where source_id is not null
       union
       select review_id, import_reply_reference(tenant_id,source,source_id), source='import_okendo'
       from review_external_ref where tenant_id=$1 and review_id=any($2::uuid[])
     ), published as materialized (
       select review_id as id,sha256(convert_to(body,'UTF8')) as digest from reply
       where tenant_id=$1 and review_id=any($2::uuid[]) and author_id='import'
         and shown_on_site and not emailed and edited_at is null
     ), replies as (
       select id,product,variant,decode(body,'hex') as digest from incoming where body is not null
       union
       select p.id,i.product,i.variant,p.digest from published p join incoming i using(id)
       where i.ord <= $11
     ), targets as materialized (
       select r.*, r.variant is null and not exists (
         select 1 from published v where v.id=r.id and v.digest=r.digest
       ) as new_unscoped
       from replies r
     )
     select r.id,encode(r.digest,'hex') as digest
     from targets r join refs f using(id)
     ${permissionProducts("r.product", "f.okendo")}
     join import_reply_restriction p on p.tenant_id=$1 and p.reference_digest=f.ref
       and p.product_digest=import_reply_permission(f.ref,scope.product,null,r.digest)
       and (p.product_digest=p.permission_digest
            or p.permission_digest=import_reply_permission(f.ref,scope.product,r.variant,r.digest)
            or r.new_unscoped)
     union
     select r.id,encode(r.digest,'hex') as digest
     from targets r
     join unnest($8::uuid[],$9::text[],$10::text[]) as p(id,body,variant)
       on r.id=p.id and r.digest=decode(p.body,'hex')
       and (p.variant is null or p.variant=r.variant or r.new_unscoped)`,
      [
        tenantId,
        incoming.map((r) => r.id),
        incoming.map((r) => r.source),
        incoming.map((r) => r.sourceId),
        incoming.map((r) => r.productId),
        incoming.map((r) => r.variantId),
        incoming.map((r) => r.digest),
        pending.map((r) => r.id),
        pending.map((r) => r.digest),
        pending.map((r) => r.variantId),
        originalCount,
      ],
    );
    for (const { id, digest } of blocked.rows) {
      const bodies = result.get(id) ?? new Set<string>();
      bodies.add(digest);
      result.set(id, bodies);
    }
  }
}
