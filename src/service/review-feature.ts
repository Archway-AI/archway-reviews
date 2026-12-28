import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { isRecord } from "../domain/policy.ts";
import { isUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import { lockActiveTenantGeneration, lockTenantRedactionGateShared } from "../store/tenants.ts";

interface FeatureState {
  revision: number;
  version: number;
  generation: string;
  featured: boolean;
}

function parseFeature(input: unknown): FeatureState {
  if (!isRecord(input) || Object.keys(input).length !== 4) throw new ReviewError("invalid_command");
  const { revision, version, generation, featured } = input;
  if (
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    revision > 2147483647 ||
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 0 ||
    // Reserve the final increment for removing a selection.
    version >= (featured === true ? 2147483646 : 2147483647) ||
    typeof generation !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(generation) ||
    BigInt(generation) > 9223372036854775807n ||
    typeof featured !== "boolean"
  )
    throw new ReviewError("invalid_command");
  return { revision, version, generation, featured };
}

// A feature approves exactly the revision a lead inspected. Only moderation can publish.
export async function reviewFeature(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  reviewId: string,
  now: Date,
  edit?: unknown,
): Promise<FeatureState> {
  requireLead(actor);
  if (!actor.id.trim() || actor.id.includes("\0")) throw new ReviewError("actor_not_allowed");
  if (!isUuid(reviewId)) throw new ReviewError("not_found");
  const requested = edit === undefined ? undefined : parseFeature(edit);
  return withTenantTransaction(pool, tenantId, async (db) => {
    const generation = await lockActiveTenantGeneration(db, tenantId);
    await lockTenantRedactionGateShared(db, tenantId);
    const { rows } = await db.query<Omit<FeatureState, "generation">>(
      `select published_revision as revision, feature_version as version,
              coalesce(featured_revision = published_revision and featured_generation = $3::bigint, false) as featured
         from review
        where tenant_id = $1 and id = $2 and state = 'published'
          and not exists (
            select 1 from host_install hi
            where hi.tenant_id = $1 and (hi.install_state <> 'installed' or hi.uninstalled_at is not null)
          )
        ${requested ? "for update" : "for share"}`,
      [tenantId, reviewId, generation],
    );
    const current = rows[0];
    if (!current) throw new ReviewError("not_found");
    // Check before the no-op case so a retry can never masquerade as a later approval.
    if (
      requested &&
      (requested.version !== current.version ||
        requested.revision !== current.revision ||
        requested.generation !== generation)
    )
      throw new ReviewError("stale_revision");
    if (!requested || requested.featured === current.featured) return { ...current, generation };

    const pick = requested.featured;
    const saved = await db.query<{ version: number }>(
      `update review
          set featured_revision = $3, featured_generation = $4, featured_by = $5, featured_at = $6
        where tenant_id = $1 and id = $2
        returning feature_version as version`,
      [
        tenantId,
        reviewId,
        pick ? current.revision : null,
        pick ? generation : null,
        pick ? actor.id : null,
        pick ? now : null,
      ],
    );
    return { ...requested, version: saved.rows[0]!.version };
  });
}
