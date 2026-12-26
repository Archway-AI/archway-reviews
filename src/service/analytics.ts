import type pg from "pg";
import type { AnalyticsRange, ReviewAnalytics } from "../domain/analytics.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import { isUuid } from "../domain/uuid.ts";
import { readAnalytics } from "../store/analytics.ts";
import { withRepeatableReadTenantTransaction } from "../store/db.ts";
import { tenantInstall } from "../store/setup-status.ts";

export interface AnalyticsService {
  analytics(tenantId: string, range: AnalyticsRange): Promise<ReviewAnalytics>;
}

export function createAnalyticsService(deps: {
  readonly pool: pg.Pool;
  readonly clock: Clock;
}): AnalyticsService {
  return {
    async analytics(rawTenantId, range) {
      if (!isUuid(rawTenantId)) throw new ReviewError("not_found");
      const tenantId = rawTenantId.toLowerCase();
      return withRepeatableReadTenantTransaction(deps.pool, tenantId, async (db) => {
        if (!(await tenantInstall(db, tenantId))) throw new ReviewError("not_found");
        return readAnalytics(db, tenantId, range, deps.clock.now());
      });
    },
  };
}
