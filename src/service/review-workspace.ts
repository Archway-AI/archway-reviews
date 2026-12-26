import type pg from "pg";
import { type Actor } from "../domain/actor.ts";
import { ReviewError } from "../domain/errors.ts";
import { isSavedView, type SavedReviewView, type ReviewWorkspace } from "../domain/review-views.ts";
import { withTenantTransaction } from "../store/db.ts";
import { assertTenantActive } from "../store/tenants.ts";

export async function reviewWorkspace(
  pool: pg.Pool,
  tenantId: string,
  actor: Actor,
  update?: Record<string, unknown> | null,
): Promise<ReviewWorkspace> {
  if (actor.kind !== "person" || !actor.id) throw new ReviewError("actor_not_allowed");
  return withTenantTransaction(pool, tenantId, async (db) => {
    await assertTenantActive(db, tenantId);
    if (update !== undefined) {
      const views = update?.views;
      const version = update?.version;
      if (
        !Array.isArray(views) ||
        views.length > 12 ||
        !views.every(isSavedView) ||
        views.filter((v) => v.defaultView).length > 1 ||
        new Set(views.map((v) => v.name.toLowerCase())).size !== views.length ||
        typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version < 0 ||
        version >= 2147483647
      )
        throw new ReviewError("invalid_command");
      const params = [tenantId, actor.id, JSON.stringify(views)];
      const changed =
        version === 0
          ? await db.query(
              "insert into review_workspace(tenant_id,owner_id,views,version) values ($1,$2,$3,1) on conflict do nothing",
              params,
            )
          : await db.query(
              "update review_workspace set views=$3, version=version+1 where tenant_id=$1 and owner_id=$2 and version=$4",
              [...params, version],
            );
      if (changed.rowCount !== 1) throw new ReviewError("command_conflict");
    }
    const own = await db.query<{ views: SavedReviewView[]; version: number }>(
      "select views,version from review_workspace where tenant_id=$1 and owner_id=$2",
      [tenantId, actor.id],
    );
    const team = await db.query<{ item: SavedReviewView }>(
      `select item - 'defaultView' as item from review_workspace cross join lateral jsonb_array_elements(views) item
 where tenant_id=$1 and owner_id<>$2 and item->>'shared'='true' order by owner_id,item->>'name'`,
      [tenantId, actor.id],
    );
    return { ...(own.rows[0] ?? { views: [], version: 0 }), shared: team.rows.map((x) => x.item) };
  });
}
