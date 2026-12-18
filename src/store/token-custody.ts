import {
  Secret,
  parseDeployment,
  tenantKeyToString,
  type CustodyExpectation,
  type GrantRef,
  type HostId,
  type ShopDomain,
  type TokenCustody,
  type TokenRecord,
} from "@archwayai/host-kit";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type pg from "pg";
import { systemClock, type Clock } from "../domain/deadline.ts";
import type { KeyPurpose, Keyring } from "../domain/keyring.ts";
import { withTenantTransaction, withTransaction, type Db } from "./db.ts";

const PURPOSE: KeyPurpose = "host_token_custody";
const KEYRING_NAMESPACE = "host-token-custody:";
const APP_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GUC = "app.token_custody_grant";

type Field = "access_token" | "refresh_token";

interface Sealed {
  readonly ciphertext: Buffer;
  readonly iv: Buffer;
  readonly tag: Buffer;
}

interface CustodyRow {
  tenant_key: string;
  app: string;
  shop_domain: string;
  host: string;
  deployment: string;
  mode: string;
  grant_id: string;
  scopes: string[];
  obtained_at: Date;
  expires_at: Date | null;
  refresh_token_expires_at: Date | null;
  access_token_hash: string;
  key_id: string;
  access_token_ciphertext: Buffer;
  access_token_iv: Buffer;
  access_token_tag: Buffer;
  refresh_token_ciphertext: Buffer | null;
  refresh_token_iv: Buffer | null;
  refresh_token_tag: Buffer | null;
}

/** A custody error never carries token material, only what failed. */
export class TokenCustodyError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`token custody: ${code}`);
    this.name = "TokenCustodyError";
    this.code = code;
  }
}

interface GrantKey {
  readonly tenantKey: string;
  readonly app: string;
  readonly guc: string;
}

function grantKey(grant: GrantRef): GrantKey {
  const tenantKey = tenantKeyToString(grant.tenant);
  if (!APP_NAME.test(grant.app)) throw new TokenCustodyError("invalid_app");
  if (tenantKey.includes("|")) throw new TokenCustodyError("invalid_tenant_key");
  return { tenantKey, app: grant.app, guc: `${tenantKey}|${grant.app}` };
}

function aad(g: GrantKey, grantId: string, field: Field) {
  return Buffer.from(`${g.tenantKey}\0${g.app}\0${grantId}\0${field}`, "utf8");
}

function seal(key: Buffer, g: GrantKey, grantId: string, field: Field, plain: string): Sealed {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(g, grantId, field));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag() };
}

function open(key: Buffer, g: GrantKey, grantId: string, field: Field, sealed: Sealed): string {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.iv, { authTagLength: 16 });
    decipher.setAAD(aad(g, grantId, field));
    decipher.setAuthTag(sealed.tag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new TokenCustodyError("decrypt_failed");
  }
}

const tokenHash = (mac: Buffer, g: GrantKey, accessToken: string) =>
  createHmac("sha256", mac)
    .update(`${g.tenantKey}\0${g.app}\0access_token\0`, "utf8")
    .update(accessToken, "utf8")
    .digest("hex");

function checkRecord(grant: GrantRef, record: TokenRecord) {
  if (record.host !== grant.tenant.host || record.deployment !== grant.tenant.deployment) {
    throw new TokenCustodyError("grant_host_mismatch");
  }
  if (typeof record.grantId !== "string" || record.grantId.length === 0) {
    throw new TokenCustodyError("invalid_grant_id");
  }
  if (!(record.obtainedAt instanceof Date) || Number.isNaN(record.obtainedAt.getTime())) {
    throw new TokenCustodyError("invalid_obtained_at");
  }
}

/**
 * Durable, encrypted `TokenCustody` on PostgreSQL. Every statement runs in a transaction that sets
 * `app.token_custody_grant` locally, so the table's FORCE RLS policy scopes it to one grant.
 */
export function createPostgresTokenCustody(deps: {
  pool: pg.Pool;
  keyring: Keyring;
  clock?: Clock;
}): TokenCustody {
  const { pool, keyring, clock = systemClock } = deps;

  // Two independent subkeys (encryption, MAC) from the per-grant keyring key.
  function keys(tenantKey: string, keyId: string) {
    const base = keyring.tenantKey(`${KEYRING_NAMESPACE}${tenantKey}`, keyId, PURPOSE);
    const derive = (label: string) =>
      Buffer.from(hkdfSync("sha256", base, Buffer.alloc(0), `archway-reviews:v1:${label}`, 32));
    return { enc: derive("token-custody-enc"), mac: derive("token-custody-mac") };
  }

  async function inGrant<T>(g: GrantKey, fn: (db: Db) => Promise<T>): Promise<T> {
    return withTransaction(pool, async (db) => {
      await db.query("select set_config($1, $2, true)", [GUC, g.guc]);
      return fn(db);
    });
  }

  function rowValues(g: GrantKey, record: TokenRecord) {
    const keyId = keyring.currentKeyId(`${KEYRING_NAMESPACE}${g.tenantKey}`);
    const { enc, mac } = keys(g.tenantKey, keyId);
    const access = seal(enc, g, record.grantId, "access_token", record.accessToken.reveal());
    const refresh =
      record.mode === "expiring"
        ? seal(enc, g, record.grantId, "refresh_token", record.refreshToken.reveal())
        : null;
    const now = clock.now();
    return [
      g.tenantKey,
      g.app,
      record.shop,
      record.host,
      record.deployment,
      record.mode,
      record.grantId,
      [...record.scopes],
      record.obtainedAt,
      record.mode === "expiring" ? record.expiresAt : null,
      record.mode === "expiring" ? record.refreshTokenExpiresAt : null,
      tokenHash(mac, g, record.accessToken.reveal()),
      keyId,
      access.ciphertext,
      access.iv,
      access.tag,
      refresh?.ciphertext ?? null,
      refresh?.iv ?? null,
      refresh?.tag ?? null,
      now,
    ];
  }

  const COLUMNS = `tenant_key, app, shop_domain, host, deployment, mode, grant_id, scopes, obtained_at,
    expires_at, refresh_token_expires_at, access_token_hash, key_id, access_token_ciphertext,
    access_token_iv, access_token_tag, refresh_token_ciphertext, refresh_token_iv,
    refresh_token_tag, created_at, updated_at`;
  const INSERT = `insert into public.host_token_custody (${COLUMNS})
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $20)`;
  const UPDATE_SET = `shop_domain = $3, host = $4, deployment = $5, mode = $6, grant_id = $7,
    scopes = $8, obtained_at = $9, expires_at = $10, refresh_token_expires_at = $11,
    access_token_hash = $12, key_id = $13, access_token_ciphertext = $14, access_token_iv = $15,
    access_token_tag = $16, refresh_token_ciphertext = $17, refresh_token_iv = $18,
    refresh_token_tag = $19, updated_at = $20`;

  async function compareAndSwap(g: GrantKey, values: unknown[], expected: TokenRecord) {
    return inGrant(g, async (db) => {
      const held = await db.query<{ key_id: string; access_token_hash: string }>(
        `select key_id, access_token_hash from public.host_token_custody
          where tenant_key = $1 and app = $2 for update`,
        [g.tenantKey, g.app],
      );
      const row = held.rows[0];
      if (!row) return false;
      // The held hash was made with the row's key, which may predate a rotation.
      const expectedHash = tokenHash(
        keys(g.tenantKey, row.key_id).mac,
        g,
        expected.accessToken.reveal(),
      );
      const a = Buffer.from(expectedHash, "hex");
      const b = Buffer.from(row.access_token_hash, "hex");
      if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
      const updated = await db.query(
        `update public.host_token_custody set ${UPDATE_SET}
          where tenant_key = $1 and app = $2 and access_token_hash = $21
          returning 1`,
        [...values, expectedHash],
      );
      return (updated.rowCount ?? 0) === 1;
    });
  }

  function decode(g: GrantKey, row: CustodyRow): TokenRecord {
    if (row.host !== "shopify" && row.host !== "commerce") {
      throw new TokenCustodyError("invalid_row");
    }
    const host: HostId = row.host;
    const deployment = parseDeployment(host, row.deployment);
    if (!deployment.ok) throw new TokenCustodyError("invalid_row");
    const { enc } = keys(g.tenantKey, row.key_id);
    const accessToken = new Secret(
      open(enc, g, row.grant_id, "access_token", {
        ciphertext: row.access_token_ciphertext,
        iv: row.access_token_iv,
        tag: row.access_token_tag,
      }),
    );
    const base = {
      shop: row.shop_domain as ShopDomain,
      host,
      deployment: deployment.value,
      accessToken,
      scopes: [...row.scopes],
      obtainedAt: row.obtained_at,
      grantId: row.grant_id,
    };
    if (row.mode === "non-expiring") return { ...base, mode: "non-expiring" };
    if (
      row.mode !== "expiring" ||
      !row.expires_at ||
      !row.refresh_token_expires_at ||
      !row.refresh_token_ciphertext ||
      !row.refresh_token_iv ||
      !row.refresh_token_tag
    ) {
      throw new TokenCustodyError("invalid_row");
    }
    const refreshToken = new Secret(
      open(enc, g, row.grant_id, "refresh_token", {
        ciphertext: row.refresh_token_ciphertext,
        iv: row.refresh_token_iv,
        tag: row.refresh_token_tag,
      }),
    );
    return {
      ...base,
      mode: "expiring",
      expiresAt: row.expires_at,
      refreshToken,
      refreshTokenExpiresAt: row.refresh_token_expires_at,
    };
  }

  return {
    async put(grant: GrantRef, record: TokenRecord, expect?: CustodyExpectation) {
      const g = grantKey(grant);
      checkRecord(grant, record);
      const values = rowValues(g, record);
      if (expect === undefined) {
        await inGrant(g, (db) =>
          db.query(`${INSERT} on conflict (tenant_key, app) do update set ${UPDATE_SET}`, values),
        );
        return true;
      }
      if (expect === "none") {
        const inserted = await inGrant(g, (db) =>
          db.query(`${INSERT} on conflict (tenant_key, app) do nothing returning 1`, values),
        );
        return (inserted.rowCount ?? 0) === 1;
      }
      return compareAndSwap(g, values, expect);
    },

    async get(grant: GrantRef) {
      const g = grantKey(grant);
      const { rows } = await inGrant(g, (db) =>
        db.query<CustodyRow>(
          `select * from public.host_token_custody where tenant_key = $1 and app = $2`,
          [g.tenantKey, g.app],
        ),
      );
      const row = rows[0];
      return row ? decode(g, row) : undefined;
    },

    async delete(grant: GrantRef, expect?: { readonly grantId: string }) {
      const g = grantKey(grant);
      const result = await inGrant(g, (db) =>
        expect
          ? db.query(
              `delete from public.host_token_custody
                where tenant_key = $1 and app = $2 and grant_id = $3 returning 1`,
              [g.tenantKey, g.app, expect.grantId],
            )
          : db.query(
              `delete from public.host_token_custody where tenant_key = $1 and app = $2 returning 1`,
              [g.tenantKey, g.app],
            ),
      );
      return (result.rowCount ?? 0) > 0;
    },
  };
}

/**
 * Deletes the host grant a `shop/redact` ends. It deletes only while the tenant is still waiting
 * for redaction, and only a grant obtained no later than the redaction request, so a grant a
 * reinstall stored afterwards always stays. True once no pre-redaction grant remains.
 */
export async function deletePreRedactionGrant(
  deps: { readonly pool: pg.Pool; readonly custody: Pick<TokenCustody, "get" | "delete"> },
  tenantId: string,
  grant: GrantRef,
): Promise<boolean> {
  const requestedAt = await withTenantTransaction(deps.pool, tenantId, async (db) => {
    const { rows } = await db.query<{ redact_requested_at: Date }>(
      `select redact_requested_at from tenant
       where id = $1 and redact_requested_at is not null and redacted_at is null`,
      [tenantId],
    );
    return rows[0]?.redact_requested_at;
  });
  if (!requestedAt) return true;
  const held = await deps.custody.get(grant);
  if (!held || held.obtainedAt.getTime() > requestedAt.getTime()) return true;
  // Scoped to the grant just read: a replacement written since then has another grant ID.
  await deps.custody.delete(grant, { grantId: held.grantId });
  return true;
}
