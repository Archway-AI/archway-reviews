/** Caller supplies a private offline snapshot. No connection or writes on module load. */
import type pg from "pg";
import { permissionProducts } from "../src/store/import-reply-restrictions.ts";
import { withRepeatableReadTenantTransaction, type Db } from "../src/store/db.ts";
import {
  check,
  checkedLedger,
  type Batch,
  type ExportFile,
  type LedgerScope,
  type SourceRow,
} from "./review-ledger-source.ts";

const maxReferences = 300_000;
const countKeys = [
  "total",
  "created",
  "merged",
  "publishedOnImport",
  "queuedForModeration",
  "tombstoneSkipped",
  "unmapped",
  "conflicts",
  "remoderationOpened",
] as const;
type Counts = Record<(typeof countKeys)[number], number>;
type Receipt = {
  hash: string;
  status: string;
  counts: Counts & { part?: { offset: number; rows: number; of: number } };
};

async function receipts(db: Db, tenant: string, source: string, expected: Batch[]) {
  const hashes = [
    ...new Set(expected.flatMap((p) => (p.altHash ? [p.altHash, p.hash] : [p.hash]))),
  ];
  check(hashes.length <= 512);
  const { rows } = await db.query<Receipt>(
    `select file_hash as hash,status,counts from import_batch
     where tenant_id=$1 and source=$2 and file_hash=any($3::text[]) limit 1025`,
    [tenant, source, hashes],
  );
  check(rows.length <= 1024);
  const completed = new Map<string, Receipt["counts"]>();
  let incomplete = 0;
  for (const receipt of rows) {
    if (receipt.status !== "completed") {
      incomplete++;
      continue;
    }
    const c = receipt.counts;
    check(
      !completed.has(receipt.hash) &&
        countKeys.every((k) => Number.isSafeInteger(c[k]) && c[k] >= 0 && c[k] <= 150000),
    );
    check(
      c.total === c.created + c.merged + c.unmapped + c.tombstoneSkipped &&
        c.created === c.publishedOnImport + c.queuedForModeration &&
        c.remoderationOpened <= c.merged,
    );
    completed.set(receipt.hash, c);
  }
  const used = new Set<string>();
  function summarize(parts: Batch[]) {
    const totals: Counts = {
      total: 0,
      created: 0,
      merged: 0,
      publishedOnImport: 0,
      queuedForModeration: 0,
      tombstoneSkipped: 0,
      unmapped: 0,
      conflicts: 0,
      remoderationOpened: 0,
    };
    let matchedParts = 0,
      missingRows = 0,
      excessRows = 0,
      reusedParts = 0;
    for (const part of parts) {
      const matchedKey = part.altHash && completed.has(part.altHash) ? part.altHash : part.hash;
      const c = completed.get(matchedKey);
      if (
        !c ||
        (part.multipart
          ? c.part?.offset !== part.offset || c.part.rows !== part.rows || c.part.of !== part.of
          : c.part !== undefined)
      ) {
        missingRows += part.rows;
        continue;
      }
      if (used.has(matchedKey)) reusedParts++;
      used.add(matchedKey);
      matchedParts++;
      missingRows += Math.max(0, part.rows - c.total);
      excessRows += Math.max(0, c.total - part.rows);
      for (const k of countKeys) totals[k] += c[k];
    }
    return {
      expectedParts: parts.length,
      matchedParts,
      reusedParts,
      missingRows,
      excessRows,
      ...totals,
    };
  }
  return { incomplete, summarize };
}

type Observation = {
  key: string;
  state: string;
  hold: string | null;
  shared: boolean;
  multipleAliases?: boolean;
  privateTagDigest?: string | null;
  origin: string;
  content: string | null;
  subject: string | null;
  rating: number | null;
  time: Date;
  language: string | null;
  projection: number | null;
  tombstone: boolean;
  copies: number;
  reply: string | null;
  shown: boolean;
  emailed: boolean;
  posted: Date | null;
  restricted: boolean;
};

type TagScope = { declared: boolean; keys: string[] };

// Fetch bounded pages from one snapshot. Only hashed identifiers, text and
// product keys cross the database boundary. Never fetch erased text.
// Drive both unique lookups from refs. With fresh imports and stale statistics,
// an unrestricted join can rescan every tenant revision once per reference.
// Collect aliases before narrowing to the vendor. Shared targets already fail
// reconciliation. Do not repeat their entire alias set for every source ID.
// Keep the vendor flag aligned with the alias from the same window. The
// review's original vendor may differ from the one that denied permission.
async function* observations(db: Db, tenant: string, source: string, tags: TagScope) {
  // Join only declared keys, once per snapshot. No follow-up access without
  // valid annotations. A missing follow-up and an empty tag array both mean [].
  const compareTags = tags.keys.length > 0;
  // A nested array must not flatten into a match. At most 32 UTF-16 units
  // fit in a tag. Bound inputs before sorting and encode invalid entries as
  // null, which cannot occur in a valid declaration.
  const tagDigest = compareTags
    ? `case when declared.key is not null and not f.tombstone and r.state <> 'erased'
                 and r.source::text=$2 and cardinality(f.aliases)=1 then
             encode(sha256(convert_to(array_to_json(array(
               select (case when array_ndims(t.tags)=1 and octet_length(tag)<=96 then tag end)
                        collate "C" as bounded_tag
               from review_follow_up t cross join lateral unnest(t.tags) as tag
               where t.tenant_id=$1 and t.review_id=r.id order by bounded_tag
             ))::text,'UTF8')),'hex')
           end as "privateTagDigest",`
    : "";
  const tagJoin = compareTags
    ? `left join unnest($3::text[]) declared(key)
         on declared.key=encode(sha256(convert_to(f.source_id,'UTF8')),'hex')`
    : "";
  await db.query(
    `declare ledger_refs no scroll cursor for
    with refs as materialized (
      select source_id,review_id,false as tombstone,aliases,okendo
      from (
        select source_id,source,review_id,
               case when count(*) filter(where source=$2) over links=1
                    then array_agg(import_reply_reference(tenant_id,source,source_id)) over links
               end as aliases,
               case when count(*) filter(where source=$2) over links=1
                    then array_agg(source='import_okendo') over links
               end as okendo
        from review_external_ref where tenant_id=$1
        window links as (partition by review_id)
      ) linked where source=$2
      union all
      select source_id,review_id,true,null,null from erasure_tombstone
        where tenant_id=$1 and source=$2
      limit ${maxReferences + 1}
    )
    select encode(sha256(convert_to(f.source_id,'UTF8')),'hex') as key,
           count(*) over(partition by f.review_id)>1 as shared,f.tombstone,
           ${tags.declared ? 'cardinality(f.aliases)>1 as "multipleAliases",' : ""}
           ${tagDigest}
           r.state,r.held_back_as as hold,r.source as origin,r.submitted_at as time,
           r.published_rating as projection,v.rating,
           case when not f.tombstone and r.state <> 'erased' then r.language end as language,
           p.copies,p.reply,p.shown,p.emailed,p.posted,
           case when p.shown and p.copies=1 then exists (
             select 1
             from unnest(f.aliases,f.okendo) alias_key(ref,okendo)
             ${permissionProducts("r.product_id", "alias_key.okendo")}
             join lateral (
               select 1 from import_reply_restriction h
               where h.tenant_id=$1 and h.reference_digest=alias_key.ref
                 and h.product_digest=import_reply_permission(alias_key.ref,scope.product,null,decode(p.reply,'hex'))
                 and (h.permission_digest=h.product_digest
                      or h.permission_digest=import_reply_permission(alias_key.ref,scope.product,r.variant_id,decode(p.reply,'hex')))
               limit 1
             ) veto on true
           ) else false end as restricted,
           encode(sha256(convert_to(v.body,'UTF8') || decode('00','hex') ||
                  convert_to(coalesce(v.title,''),'UTF8')),'hex') as content,
           encode(sha256(convert_to(coalesce(r.product_id,''),'UTF8') || decode('00','hex') ||
                  convert_to(coalesce(r.variant_id,''),'UTF8')),'hex') as subject
    from refs f
    ${tagJoin}
    join lateral (
      select id,state,held_back_as,source,submitted_at,published_rating,product_id,variant_id,language,
             case when state='published' then published_revision else current_revision end as revision
      from review where tenant_id=$1 and id=f.review_id limit 1
    ) r on true
    left join lateral (
      select rating,body,title from review_revision
      where tenant_id=$1 and review_id=r.id and n=r.revision
        and not f.tombstone and r.state<>'erased'
      limit 1
    ) v on true
    left join lateral (
      select count(*)::int as copies,coalesce(bool_or(shown_on_site),false) as shown,
             coalesce(bool_or(emailed),false) as emailed,min(posted_at) as posted,
             min(encode(sha256(convert_to(body,'UTF8')),'hex')) as reply
      from reply where tenant_id=$1 and review_id=r.id and author_id='import'
        and not f.tombstone and r.state<>'erased'
    ) p on true`,
    compareTags ? [tenant, source, tags.keys] : [tenant, source],
  );
  let read = 0;
  while (true) {
    const { rows } = await db.query<Observation>("fetch forward 2048 from ledger_refs");
    read += rows.length;
    check(read <= maxReferences);
    yield* rows;
    if (rows.length < 2048) break;
  }
  await db.query("close ledger_refs");
}

async function compareSnapshot(
  db: Db,
  tenant: string,
  source: string,
  expected: Map<string, SourceRow>,
  tags: TagScope,
) {
  const status = {
    identities: expected.size,
    linked: 0,
    missing: 0,
    erased: 0,
    outsideLedger: 0,
    sharedTargets: 0,
    otherOrigin: 0,
    sourceHeld: 0,
    observedHeld: 0,
    visibilityDifferences: 0,
    holdDifferences: 0,
    contentDifferences: 0,
    ratingDifferences: 0,
    mappingDifferences: 0,
    timestampDifferences: 0,
    languageChecks: 0,
    languageDifferences: 0,
    unresolvedLanguages: 0,
    privateTagChecks: 0,
    privateTagDifferences: 0,
    unresolvedPrivateTags: 0,
    uncomparable: 0,
    unavailableRevisions: 0,
    sourceReplies: 0,
    importedReplies: 0,
    missingReplies: 0,
    unexpectedReplies: 0,
    multipleReplies: 0,
    restrictedPublicReplies: 0,
    emailedReplies: 0,
    replyContentDifferences: 0,
    replyPermissionDifferences: 0,
    replyTimestampDifferences: 0,
    replyExposureDifferences: 0,
    matchedFields: 0,
  };
  type Example = { before: number | null; after: number | null; reason: string };
  const examples: Example[] = [];
  function example(row: SourceRow, reason: string) {
    if (examples.length < 25)
      examples.push({ before: row.pair.before, after: row.pair.after, reason });
  }
  for (const row of expected.values()) if (!row.published) status.sourceHeld++;
  for await (const actual of observations(db, tenant, source, tags)) {
    const row = expected.get(actual.key);
    if (!row) {
      status.outsideLedger++;
      continue;
    }
    expected.delete(actual.key);
    if (actual.tombstone || actual.state === "erased") {
      status.erased++;
      example(row, "erased");
      continue;
    }
    status.linked++;
    const published = actual.state === "published";
    if (!published) status.observedHeld++;
    let mismatch = false;
    const flag = (key: keyof typeof status) => {
      status[key]++;
      if (!mismatch) example(row, key);
      mismatch = true;
    };
    if (row.reply) status.sourceReplies++;
    if (actual.copies) status.importedReplies++;
    const expectedPublic = row.published && !!row.reply?.shown;
    const observedPublic = published && actual.content !== null && actual.shown;
    // One source reply cannot establish which of several stored imports should be public.
    if (
      expectedPublic !== observedPublic ||
      (observedPublic && (actual.copies !== 1 || actual.reply !== row.reply?.digest))
    )
      flag("replyExposureDifferences");
    // A historical privacy decision can predate both exports or use another alias.
    // Match only this stored reply and product, including any all-variant veto.
    if (actual.restricted) flag("restrictedPublicReplies");
    if (actual.emailed) flag("emailedReplies");
    if (actual.copies > 1) flag("multipleReplies");
    if (!row.reply && actual.copies) flag("unexpectedReplies");
    if (row.reply) {
      if (!actual.copies) flag("missingReplies");
      else {
        if (actual.shown !== row.reply.shown) flag("replyPermissionDifferences");
        if (actual.copies === 1) {
          if (actual.reply !== row.reply.digest) flag("replyContentDifferences");
          if (
            row.reply.time !== null &&
            (row.reply.time <= 0 || row.reply.time !== actual.posted?.getTime())
          )
            flag("replyTimestampDifferences");
        }
      }
    }
    // The vendor-filtered window alone misses aliases from other vendors.
    if (actual.shared || (row.privateTagDigest !== undefined && actual.multipleAliases))
      flag("sharedTargets");
    if (actual.origin !== source) flag("otherOrigin");
    if (published !== row.published) flag("visibilityDifferences");
    // Explicit pending has no hold. A sparse, unparseable row cannot establish that.
    if (
      actual.state === "pending" &&
      (row.comparable || row.hold !== null) &&
      actual.hold !== row.hold
    )
      flag("holdDifferences");
    if (!row.comparable || row.time <= 0) flag("uncomparable");
    if (row.time > 0 && actual.time.getTime() !== row.time) flag("timestampDifferences");
    if (row.unresolvedLanguage) flag("unresolvedLanguages");
    else if (row.language) {
      status.languageChecks++;
      if (row.language !== actual.language) flag("languageDifferences");
    }
    if (actual.rating === null || actual.content === null) flag("unavailableRevisions");
    if (row.comparable) {
      if (actual.content !== row.content) flag("contentDifferences");
      if (actual.rating !== row.rating || (published && actual.projection !== actual.rating))
        flag("ratingDifferences");
      if (actual.subject !== row.subject) flag("mappingDifferences");
    }
    if (row.privateTagDigest === null) flag("unresolvedPrivateTags");
    else if (
      row.privateTagDigest !== undefined &&
      row.comparable &&
      row.subject === actual.subject &&
      actual.origin === source &&
      !actual.shared &&
      !actual.multipleAliases
    ) {
      check(actual.privateTagDigest != null);
      status.privateTagChecks++;
      if (row.privateTagDigest !== actual.privateTagDigest) flag("privateTagDifferences");
    }
    if (!mismatch) {
      status.matchedFields++;
      if (row.pair.reason !== "unchanged") example(row, row.pair.reason);
      else if (!published) example(row, "held");
      else if (row.pair.beforeIssues || row.pair.afterIssues) example(row, "sourceIssue");
    }
  }
  status.missing = expected.size;
  for (const row of expected.values()) example(row, "missing");
  return { status, examples };
}

export async function reconcileReviewLedger(
  pool: pg.Pool,
  approved: LedgerScope,
  baseline: ExportFile,
  final: ExportFile,
) {
  try {
    const scope = { ...approved };
    const ledger = await checkedLedger(scope, baseline, final);
    const source = "import_" + scope.vendor;
    const tenant = scope.tenantId;
    const tags: TagScope = { declared: false, keys: [] };
    for (const [key, row] of ledger.rows) {
      if (row.privateTagDigest !== undefined) tags.declared = true;
      if (typeof row.privateTagDigest === "string" && row.comparable) tags.keys.push(key);
    }
    return await withRepeatableReadTenantTransaction(pool, tenant, async (db) => {
      const active = await db.query(
        `select 1 from tenant t where t.id=$1 and t.host=$2 and t.shop_key=$3 and t.lifecycle_generation=$4
          and t.uninstalled_at is null and t.redacted_at is null and t.redact_requested_at is null
          and not exists (select 1 from host_install hi
            where hi.tenant_id=t.id and (hi.install_state <> 'installed' or hi.uninstalled_at is not null))
          and current_user='reviews_app' and current_setting('transaction_read_only')='on'
          and row_security_active('review'::regclass)
          ${tags.keys.length ? "and row_security_active('review_follow_up'::regclass)" : ""}`,
        [tenant, scope.host, scope.store, scope.lifecycleGeneration],
      );
      check(active.rowCount === 1);
      const saved = await receipts(db, tenant, source, [...ledger.baseline, ...ledger.final]);
      const first = saved.summarize(ledger.baseline);
      const last = saved.summarize(ledger.final);
      const { status, examples } = await compareSnapshot(db, tenant, source, ledger.rows, tags);
      const gaps = [first, last].some(
        (b) =>
          b.missingRows ||
          b.excessRows ||
          b.reusedParts ||
          b.queuedForModeration ||
          b.tombstoneSkipped ||
          b.unmapped ||
          b.conflicts ||
          b.remoderationOpened,
      );
      const changes = ledger.source;
      return {
        scope: "Current tenant snapshot and completed CSV counts only",
        coverageVerified: false,
        sourceAccountVerified: false,
        historicalRowOutcomesVerified: false,
        needsReview: !!(
          gaps ||
          saved.incomplete ||
          status.matchedFields !== status.identities ||
          status.outsideLedger ||
          status.sourceHeld ||
          changes.changed ||
          changes.onlyInFinal ||
          changes.onlyInBaseline ||
          changes.unresolvedRows ||
          changes.deletionLabels
        ),
        source: changes,
        batches: { baseline: first, final: last, incompleteAttempts: saved.incomplete },
        snapshot: status,
        examples,
      };
    });
  } catch {
    // Driver and CSV diagnostics can include private input. Never forward them.
    throw new Error(
      "Unable to reconcile. Check approved scope, receipts, comparison, bounds and offline snapshot.",
    );
  }
}
