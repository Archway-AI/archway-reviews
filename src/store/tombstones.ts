import type { Db } from "./db.ts";

/**
 * Keeps what an importer needs to refuse an erased review: its derived import key and each vendor
 * reference. Nothing else is kept (migration 0002). Call before the key and references are
 * removed from the review. A second call finds nothing new and writes nothing.
 */
export async function writeTombstones(db: Db, reviewId: string, now: Date): Promise<void> {
  await db.query(
    `insert into erasure_tombstone (tenant_id, review_id, import_key, created_at)
     select tenant_id, id, import_key, $2 from review where id = $1 and import_key is not null
     on conflict do nothing`,
    [reviewId, now],
  );
  await db.query(
    `insert into erasure_tombstone (tenant_id, review_id, source, source_id, created_at)
     select tenant_id, review_id, source, source_id, $2 from review_external_ref where review_id = $1
     on conflict do nothing`,
    [reviewId, now],
  );
  await db.query(
    `delete from import_reply_restriction p using review_external_ref f
     where f.review_id=$1 and f.tenant_id=p.tenant_id
       and p.reference_digest=import_reply_reference(f.tenant_id,f.source,f.source_id)`,
    [reviewId],
  );
}

/**
 * Serializes an erasure finalization against an import's tombstone probe and insert for one
 * tenant, until the transaction ends. Without it an import can probe before the finalization
 * commits and insert after it, which brings the erased review back.
 */
export async function lockImportTombstones(db: Pick<Db, "query">, tenantId: string): Promise<void> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended($1::text || ':import_tombstone', 0))",
    [tenantId],
  );
}

export interface TombstoneProbe {
  readonly importKey?: string;
  readonly refs?: readonly { readonly source: string; readonly sourceId: string }[];
}

export interface TombstoneHits {
  readonly importKey: boolean;
  readonly refs: { readonly source: string; readonly sourceId: string }[];
}

export async function tombstoneHits(
  db: Pick<Db, "query">,
  tenantId: string,
  probe: TombstoneProbe,
): Promise<TombstoneHits> {
  const keyHit =
    probe.importKey === undefined
      ? false
      : ((
          await db.query(
            "select 1 from erasure_tombstone where tenant_id = $1 and import_key = $2",
            [tenantId, probe.importKey],
          )
        ).rowCount ?? 0) > 0;
  const refs: { source: string; sourceId: string }[] = [];
  for (const ref of probe.refs ?? []) {
    const { rowCount } = await db.query(
      "select 1 from erasure_tombstone where tenant_id = $1 and source = $2 and source_id = $3",
      [tenantId, ref.source, ref.sourceId],
    );
    if ((rowCount ?? 0) > 0) refs.push({ source: ref.source, sourceId: ref.sourceId });
  }
  return { importKey: keyHit, refs };
}

export interface BatchTombstoneHits {
  readonly hasReplyRestrictions: boolean;
  readonly importKeys: Set<string>;
  readonly refs: Set<string>;
}

export async function batchTombstoneHits(
  db: Pick<Db, "query">,
  tenantId: string,
  probe: {
    readonly importKeys: readonly string[];
    readonly refs: readonly { readonly source: string; readonly sourceId: string }[];
  },
): Promise<BatchTombstoneHits> {
  const importKeys = new Set<string>();
  const refs = new Set<string>();
  if (probe.importKeys.length === 0 && probe.refs.length === 0) {
    return { importKeys, refs, hasReplyRestrictions: false };
  }
  const refSources = probe.refs.map((r) => r.source);
  const refIds = probe.refs.map((r) => r.sourceId);
  const { rows } = await db.query<{
    import_key: string | null;
    source: string | null;
    source_id: string | null;
    restricted: boolean;
  }>(
    `select import_key, null::text as source, null::text as source_id, false as restricted
       from erasure_tombstone
       where tenant_id = $1 and import_key is not null and import_key = any($2::text[])
     union all
     select null::text as import_key, t.source, t.source_id, false
       from erasure_tombstone t
       join unnest($3::text[], $4::text[]) as q(source, source_id)
         on t.source = q.source and t.source_id = q.source_id
       where t.tenant_id = $1 and t.source is not null
     union all
     select null, null, null, true
       where exists(select 1 from import_reply_restriction where tenant_id=$1)`,
    [tenantId, probe.importKeys, refSources, refIds],
  );
  for (const row of rows) {
    if (row.import_key !== null) importKeys.add(row.import_key);
    if (row.source !== null && row.source_id !== null) {
      refs.add(`${row.source}\0${row.source_id}`);
    }
  }
  return {
    importKeys,
    refs,
    hasReplyRestrictions: rows.some((r) => r.restricted),
  };
}
