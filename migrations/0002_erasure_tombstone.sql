-- Review finding S4. Finalizing an erasure nulls the review's import key and deletes its vendor
-- references (§9), which frees both. A later import of the same vendor export would then find no
-- key and no reference, and recreate the person's review. This table keeps the two, and nothing
-- else about the review: no text, no name, no email.
--
-- A keyed hash of vendor data is still pseudonymous personal data, so this table is on the counsel
-- list for the tombstone (§9, §11). R10, the importer, is gated on it: it must check
-- `erasure_tombstone` before it creates a review, on both match paths, and report each hit.
--
-- A tombstoned import key cannot be recomputed after a secret rotation, because its inputs are
-- gone. The importer keeps reading old key ids for lookups, as §7.2 allows for email hashes.
create table erasure_tombstone (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  review_id uuid not null,
  -- Exactly one of: an import key, or one vendor reference (source and source id).
  import_key text,
  source text,
  source_id text,
  created_at timestamptz not null,
  foreign key (tenant_id, review_id) references review (tenant_id, id),
  constraint erasure_tombstone_one_kind check (
    (import_key is not null and source is null and source_id is null)
    or (import_key is null and source is not null and source_id is not null)
  )
);
create unique index erasure_tombstone_key on erasure_tombstone (tenant_id, import_key)
  where import_key is not null;
create unique index erasure_tombstone_ref on erasure_tombstone (tenant_id, source, source_id)
  where source is not null;

-- The backstop: even an importer that forgets to check cannot take a tombstoned key or reference.
-- The error code is exclusion_violation (23P01), which the app maps to `erased_by_tombstone`.
create function reviews_refuse_tombstoned_key() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from erasure_tombstone
    where tenant_id = new.tenant_id and import_key = new.import_key and review_id <> new.id
  ) then
    raise exception 'import key belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

create trigger review_import_key_not_tombstoned
  before insert or update of import_key on review
  for each row when (new.import_key is not null)
  execute function reviews_refuse_tombstoned_key();

create function reviews_refuse_tombstoned_ref() returns trigger language plpgsql as $$
begin
  if exists (
    select 1 from erasure_tombstone
    where tenant_id = new.tenant_id and source = new.source and source_id = new.source_id
  ) then
    raise exception 'vendor reference belongs to an erased review' using errcode = '23P01';
  end if;
  return new;
end;
$$;

create trigger external_ref_not_tombstoned
  before insert or update on review_external_ref
  for each row execute function reviews_refuse_tombstoned_ref();
