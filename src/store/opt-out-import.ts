import { ReviewError } from "../domain/errors.ts";
import type { Db } from "./db.ts";
import { assertTenantActive, lockTenantRedactionGateShared } from "./tenants.ts";

export type OptOut = {
  channel: "email" | "sms";
  hash: string;
  optedOutAt: string;
};

export async function optOutImportGeneration(
  db: Db,
  tenant: string,
  host: string,
  shopKey: string,
) {
  await assertTenantActive(db, tenant);
  await lockTenantRedactionGateShared(db, tenant);
  const { rows } = await db.query<{ generation: string }>(
    "select lifecycle_generation as generation from tenant where id=$1 and host=$2 and shop_key=$3",
    [tenant, host, shopKey],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  return rows[0].generation;
}

export async function countExistingOptOuts(db: Db, tenant: string, rows: OptOut[]) {
  const { rows: counts } = await db.query<{ existing: number }>(
    `select ((select count(*) from mail_suppression_v2
              where tenant_id=$1 and email_hmac=any($2::text[]))
          + (select count(*) from sms_suppression
              where tenant_id=$1 and phone_hmac=any($3::text[])))::int as existing`,
    [
      tenant,
      rows.filter((r) => r.channel === "email").map((r) => r.hash),
      rows.filter((r) => r.channel === "sms").map((r) => r.hash),
    ],
  );
  return counts[0]!.existing;
}

export async function insertOptOuts(db: Db, tenant: string, rows: OptOut[], vendor: string) {
  // Match lockInvitationAddress and lockSmsPhone. Opposite-order batches take
  // the same locks in the same order. Insert in a fresh statement after waiting.
  await db.query(
    `select pg_advisory_xact_lock(lock_id) from (
       select distinct hashtextextended($1::uuid::text || suffix, 0) as lock_id
       from unnest($2::text[]) as addresses(suffix)
     ) keys order by lock_id`,
    [
      tenant,
      rows.map((r) => (r.channel === "email" ? ":invitation-address:" : ":sms-phone:") + r.hash),
    ],
  );
  const { rows: counts } = await db.query<{ inserted: number }>(
    `with batch as (
       select * from unnest($2::text[], $3::text[], $4::timestamptz[]) as b(channel, hash, opted_out_at)
     ), emails as (
       insert into mail_suppression_v2 (tenant_id,email_hmac,reason,severity,source,suppressed_at)
       select $1,hash,'unsubscribe',1,$5,opted_out_at from batch where channel='email'
       on conflict (tenant_id,email_hmac) do nothing returning 1
     ), phones as (
       insert into sms_suppression (tenant_id,phone_hmac,reason,source,suppressed_at)
       select $1,hash,'manual',$5,opted_out_at from batch where channel='sms'
       on conflict (tenant_id,phone_hmac) do nothing returning 1
     ) select ((select count(*) from emails) + (select count(*) from phones))::int as inserted`,
    [
      tenant,
      rows.map((r) => r.channel),
      rows.map((r) => r.hash),
      rows.map((r) => r.optedOutAt),
      "import:" + vendor,
    ],
  );
  return counts[0]!.inserted;
}
