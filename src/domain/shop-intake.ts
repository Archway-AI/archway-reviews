import { isRecord } from "./policy.ts";

export const SHOP_APP_INGEST_MAX_REVIEWS = 1000;
export const SHOP_INTAKE_LIMIT = 10;

const countKeys = [
  "created",
  "queuedForModeration",
  "merged",
  "tombstoneSkipped",
  "unmapped",
  "conflicts",
] as const;

export type ShopIntakeCounts = Readonly<Record<(typeof countKeys)[number], number>>;

export interface ShopBatch {
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly status: "running" | "failed" | "completed";
  readonly counts: ShopIntakeCounts | null;
}

export interface ShopIntake {
  readonly batches: readonly ShopBatch[];
}

export function isShopIntakeCounts(value: unknown): value is ShopIntakeCounts {
  if (!isRecord(value) || Object.keys(value).length !== countKeys.length) return false;
  for (const key of countKeys) {
    const count = value[key];
    if (
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count > SHOP_APP_INGEST_MAX_REVIEWS
    )
      return false;
  }
  return Number(value.queuedForModeration) <= Number(value.created);
}

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

// A failed batch can have committed a partial slice. Never present its counters as totals.
export function isShopIntake(value: unknown): value is ShopIntake {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.batches) ||
    value.batches.length > SHOP_INTAKE_LIMIT
  )
    return false;
  let previous = Infinity;
  for (const batch of value.batches) {
    if (!isRecord(batch) || Object.keys(batch).length !== 4) return false;
    const { status, startedAt, finishedAt, counts } = batch;
    if (status !== "running" && status !== "failed" && status !== "completed") return false;
    if (!validDate(startedAt) || startedAt.getTime() > previous) return false;
    previous = startedAt.getTime();
    if (
      finishedAt !== null &&
      (!validDate(finishedAt) || finishedAt < startedAt || status === "running")
    )
      return false;
    if (counts !== null && (status !== "completed" || !finishedAt || !isShopIntakeCounts(counts)))
      return false;
  }
  return true;
}
