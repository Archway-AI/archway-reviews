import { randomBytes } from "node:crypto";
import type { PublishPolicyConfig } from "../domain/policy.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Db } from "./db.ts";

export interface TenantRow {
  readonly id: string;
  readonly host: "shopify" | "commerce";
  readonly shopKey: string;
  readonly publicKey: string;
}

export async function insertTenant(
  db: Db,
  input: { host: "shopify" | "commerce"; shopKey: string; now: Date },
): Promise<TenantRow> {
  const publicKey = `pk_${randomBytes(18).toString("base64url")}`;
  const { rows } = await db.query<TenantRow>(
    `insert into tenant (host, shop_key, public_key, created_at) values ($1, $2, $3, $4)
     returning id, host, shop_key as "shopKey", public_key as "publicKey"`,
    [input.host, input.shopKey, publicKey, input.now],
  );
  return rows[0] as TenantRow;
}

export async function findTenantByPublicKey(
  db: Pick<Db, "query">,
  publicKey: string,
): Promise<TenantRow | undefined> {
  const { rows } = await db.query<TenantRow>(
    `select id, host, shop_key as "shopKey", public_key as "publicKey" from tenant where public_key = $1`,
    [publicKey],
  );
  return rows[0];
}

export async function findActiveTenantByPublicKey(
  db: Pick<Db, "query">,
  publicKey: string,
): Promise<TenantRow | undefined> {
  const { rows } = await db.query<TenantRow>(
    `select id, host, shop_key as "shopKey", public_key as "publicKey"
     from tenant
     where public_key = $1
       and uninstalled_at is null and redact_requested_at is null and redacted_at is null`,
    [publicKey],
  );
  return rows[0];
}

export async function tenantExists(db: Pick<Db, "query">, tenantId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from tenant where id = $1", [tenantId]);
  return (rowCount ?? 0) > 0;
}

export async function lockTenant(db: Db, tenantId: string): Promise<boolean> {
  const { rowCount } = await db.query("select 1 from tenant where id = $1 for update", [tenantId]);
  return (rowCount ?? 0) > 0;
}

/** Lock the lifecycle through the write. A pending redaction takes precedence over uninstall. */
export async function lockTenantState(
  db: Db,
  tenantId: string,
): Promise<"active" | "uninstalled" | "redacting" | undefined> {
  const { rows } = await db.query<{ uninstalled: boolean; redacting: boolean }>(
    `select uninstalled_at is not null as uninstalled,
            (redact_requested_at is not null or redacted_at is not null) as redacting
     from tenant where id = $1 for share`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return undefined;
  if (row.redacting) return "redacting";
  return row.uninstalled ? "uninstalled" : "active";
}

export async function lockTenantLifecycle(
  db: Db,
  tenantId: string,
): Promise<"active" | "inactive" | undefined> {
  const state = await lockTenantState(db, tenantId);
  if (!state) return undefined;
  return state === "active" ? "active" : "inactive";
}

/** Throws `not_found` for a missing tenant and `illegal_transition` for an inactive one. */
export async function assertTenantActive(db: Db, tenantId: string): Promise<void> {
  const lifecycle = await lockTenantLifecycle(db, tenantId);
  if (!lifecycle) throw new ReviewError("not_found");
  if (lifecycle === "inactive") {
    throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
  }
}

export interface PolicyRow {
  readonly version: number;
  readonly config: PublishPolicyConfig;
}

export async function readPolicyVersion(
  db: Pick<Db, "query">,
  tenantId: string,
  version: number,
): Promise<PolicyRow | undefined> {
  const { rows } = await db.query<PolicyRow>(
    "select version, config from publish_policy where tenant_id = $1 and version = $2",
    [tenantId, version],
  );
  return rows[0];
}

export async function activePolicy(db: Pick<Db, "query">, tenantId: string): Promise<PolicyRow> {
  const { rows } = await db.query<PolicyRow>(
    `select version, config from publish_policy where tenant_id = $1 order by version desc limit 1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) throw new Error(`tenant ${tenantId} has no publish policy`);
  return row;
}

export async function insertPolicy(
  db: Db,
  input: {
    tenantId: string;
    config: PublishPolicyConfig;
    approvedById: string;
    approvedByRole: string;
    now: Date;
  },
): Promise<number> {
  const { rows } = await db.query<{ version: number }>(
    `insert into publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
     select $1, coalesce(max(version), 0) + 1, $2, $3, $4, $5 from publish_policy where tenant_id = $1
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
