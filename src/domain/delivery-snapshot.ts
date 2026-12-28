import type {
  IntegrationAction,
  IntegrationDeliveryStatus,
  IntegrationKind,
} from "./ecosystem-integrations.ts";

export const INTEGRATION_SNAPSHOT_LIMIT = 200;

/** Downloadable delivery facts exclude all identifiers, messages and customer details. */
export interface IntegrationDeliverySnapshotRow {
  readonly connectorKind: IntegrationKind;
  readonly action: IntegrationAction;
  readonly status: IntegrationDeliveryStatus;
  readonly attempts: number;
  readonly lastStatusCode: number | null;
  readonly createdAt: Date;
  readonly deliveredAt: Date | null;
  /** Eligibility only. During a claim the stored time can be a lease deadline. */
  readonly retryAt: Date | null;
}

export interface IntegrationDeliverySnapshot {
  readonly schemaVersion: 1;
  readonly kind: IntegrationKind | null;
  readonly limit: typeof INTEGRATION_SNAPSHOT_LIMIT;
  readonly truncated: boolean;
  readonly deliveries: readonly IntegrationDeliverySnapshotRow[];
}

/** Check dates before serialization too. PostgreSQL accepts infinite timestamps. */
export function hasConsistentDeliveryTimes(row: IntegrationDeliverySnapshotRow): boolean {
  const { createdAt, deliveredAt, retryAt, status, attempts } = row;
  if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) return false;
  if ((status === "delivered") !== (deliveredAt !== null)) return false;
  if (retryAt !== null && status !== "pending") return false;
  const outcome = deliveredAt ?? retryAt;
  return (
    outcome === null ||
    (outcome instanceof Date &&
      Number.isFinite(outcome.getTime()) &&
      outcome >= createdAt &&
      attempts > 0)
  );
}
