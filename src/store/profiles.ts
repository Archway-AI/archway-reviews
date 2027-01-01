import type { RequestPolicyConfig, ReviewsProfileV1 } from "../domain/reviews-profile.ts";
import {
  normalizeStoredProfile,
  normalizeStoredRequestPolicy,
  profileSha256,
} from "../domain/reviews-profile.ts";
import type { Db } from "./db.ts";

export interface ProfileRevisionRow<Profile = ReviewsProfileV1> {
  readonly version: number;
  readonly profile: Profile;
  readonly profileSha256: string;
}

function normalizeRevision(
  row: ProfileRevisionRow<unknown> | undefined,
): ProfileRevisionRow | undefined {
  return row && { ...row, profile: normalizeStoredProfile(row.profile) };
}

export async function activeProfileRevision(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<ProfileRevisionRow | undefined> {
  const { rows } = await db.query<ProfileRevisionRow<unknown>>(
    `select version, profile, profile_sha256 as "profileSha256"
     from tenant_profile_revision
     where tenant_id = $1
     order by version desc
     limit 1`,
    [tenantId],
  );
  return normalizeRevision(rows[0]);
}

export async function readProfileRevision(
  db: Pick<Db, "query">,
  tenantId: string,
  version: number,
): Promise<ProfileRevisionRow | undefined> {
  const { rows } = await db.query<ProfileRevisionRow<unknown>>(
    `select version, profile, profile_sha256 as "profileSha256"
     from tenant_profile_revision
     where tenant_id = $1 and version = $2`,
    [tenantId, version],
  );
  return normalizeRevision(rows[0]);
}

export async function insertProfileRevision(
  db: Db,
  input: {
    tenantId: string;
    profile: ReviewsProfileV1;
    approvedById: string;
    approvedByRole: string;
    now: Date;
  },
): Promise<number> {
  const sha = profileSha256(input.profile);
  const { rows } = await db.query<{ version: number }>(
    `insert into tenant_profile_revision
       (tenant_id, version, profile, profile_sha256, approved_by_id, approved_by_role, created_at)
     select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5, $6
     from tenant_profile_revision where tenant_id = $1
     returning version`,
    [
      input.tenantId,
      JSON.stringify(input.profile),
      sha,
      input.approvedById,
      input.approvedByRole,
      input.now,
    ],
  );
  return (rows[0] as { version: number }).version;
}

export async function insertRequestPolicy(
  db: Db,
  input: {
    tenantId: string;
    config: RequestPolicyConfig;
    approvedById: string;
    approvedByRole: string;
    now: Date;
  },
): Promise<number> {
  const { rows } = await db.query<{ version: number }>(
    `insert into request_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
     select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5 from request_policy where tenant_id = $1
     returning version`,
    [
      input.tenantId,
      JSON.stringify(input.config),
      input.approvedById,
      input.approvedByRole,
      input.now,
    ],
  );
  return (rows[0] as { version: number }).version;
}

export async function activeRequestPolicy(
  db: Pick<Db, "query">,
  tenantId: string,
): Promise<{ version: number; config: RequestPolicyConfig } | undefined> {
  const { rows } = await db.query<{ version: number; config: RequestPolicyConfig }>(
    `select version, config from request_policy where tenant_id = $1 order by version desc limit 1`,
    [tenantId],
  );
  const row = rows[0];
  return row && { version: row.version, config: normalizeStoredRequestPolicy(row.config) };
}
