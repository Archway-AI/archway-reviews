import {
  beginOAuth,
  completeOAuth,
  parseShopDomain,
  parseTenantKey,
  SHOPIFY_DEPLOYMENT,
  type CallbackError,
  type HostAdapter,
  type HostId,
  type InstallGrant,
  type OAuthStateRecord,
  type OAuthStateStore,
  type ShopDomain,
  type TokenCustody,
  type TokenMode,
} from "@archwayai/host-kit";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import type { Keyring } from "../domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../domain/policy.ts";
import { DEFAULT_REQUEST_POLICY, DEFAULT_REVIEWS_PROFILE } from "../domain/reviews-profile.ts";
import { verifyShopifySessionToken } from "../domain/shopify-session-token.ts";
import { isUuid } from "../domain/uuid.ts";
import { HostAdapterError } from "../service/host-rating-adapters.ts";
import {
  exchangeShopifySessionToken,
  offlineTokenRecord,
  syncShopStorefrontConfigMetafield,
} from "../service/shopify-token-exchange.ts";
import { resolveInstalledShopifyTenant } from "../store/checkout-cro.ts";
import { withTenantTransaction } from "../store/db.ts";
import { insertProfileRevision, insertRequestPolicy } from "../store/profiles.ts";
import { findTenantIdByHostShop } from "../store/requests.ts";
import type { ReplayNonceStore } from "../store/replay-nonces.ts";
import { insertPolicy } from "../store/tenants.ts";
import { createMemoryReplayNonceStore } from "./console-auth.ts";

const APP = "reviews";
const STATE_TTL_MS = 10 * 60_000;
const SESSION_KEY = "reviews:host-oauth:session";
const SEAL_LABEL = "reviews:host-oauth:state:v1:";
const MAX_SEALED_PAYLOAD_CHARS = 3000;
const SEALED_VALUE = new RegExp(`^([\\w-]{1,${MAX_SEALED_PAYLOAD_CHARS}})\\.([\\w-]{43})$`);
const NONCE = /^[\w-]{43}$/;
/** Shopify Admin `host`: base64url of the admin origin, forwarded so App Bridge 4 can start at once. */
const SHOPIFY_HOST_PARAM = /^[A-Za-z0-9_-]{4,256}={0,2}$/;

interface SealedState {
  readonly host: HostId;
  readonly deployment: string;
  readonly shop: ShopDomain;
  readonly state: string;
  readonly exp: number;
  readonly nonce: string;
  readonly tokenMode: TokenMode;
}

function parseSealedState(json: string): SealedState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { v, host, deployment, shop, state, exp, nonce, tokenMode } = value as Record<
    string,
    unknown
  >;
  const domain = parseShopDomain(typeof shop === "string" ? shop : null);
  if (
    v !== 1 ||
    (host !== "shopify" && host !== "commerce") ||
    typeof deployment !== "string" ||
    deployment.length === 0 ||
    !domain.ok ||
    typeof state !== "string" ||
    !state ||
    typeof exp !== "number" ||
    !Number.isSafeInteger(exp) ||
    typeof nonce !== "string" ||
    !NONCE.test(nonce) ||
    (tokenMode !== "expiring" && tokenMode !== "non-expiring")
  )
    return undefined;
  return { host, deployment, shop: domain.value, state, exp, nonce, tokenMode };
}

interface HostOAuthDeps {
  readonly pool: pg.Pool;
  readonly keyring: Keyring;
  readonly custody: TokenCustody;
  readonly clock: Clock;
  readonly appBaseUrl: string;
  readonly hosts: Readonly<Partial<Record<HostId, HostAdapter>>>;
  /** Verified Commerce organization UUID bound to this Commerce app deployment. */
  readonly commerceOrgId?: string;
  /** Validated `https://` URL without userinfo, query or fragment; Shopify installs land here. */
  readonly appRedirectUrl?: string;
  /** Consumes each sealed OAuth state once across processes. Defaults to this process's memory. */
  readonly replayNonceStore?: ReplayNonceStore;
  /** Writes the storefront config metafield once a Shopify install is stored. */
  readonly syncStorefrontConfig?: (tenantId: string) => Promise<void>;
}

class HostOAuthError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function responseHeaders(cookies: readonly string[] = []) {
  const headers = new Headers({
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return headers;
}

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: responseHeaders() });
}

function callbackStatus(code: CallbackError): number {
  switch (code) {
    case "invalid_query":
    case "unknown_shop":
    case "bot_detected":
      return 400;
    case "unknown_state":
    case "state_expired":
    case "session_mismatch":
    case "host_mismatch":
    case "shop_mismatch":
    case "state_cookie_missing":
    case "invalid_callback":
    case "scope_insufficient":
      return 401;
    default:
      return 502;
  }
}

async function readPriorState(pool: pg.Pool, tenantId: string | undefined, host: HostId) {
  if (!tenantId) return "absent";
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{ install_state: string; uninstalled_at: Date | null }>(
      "select install_state, uninstalled_at from host_install where tenant_id = $1 and host = $2",
      [tenantId, host],
    );
    const install = rows[0];
    if (!install) return "absent";
    return install.install_state === "uninstalled" || install.uninstalled_at
      ? "uninstalled"
      : "installed";
  });
}

async function redactionInProgress(pool: pg.Pool, tenantId: string): Promise<boolean> {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{
      redact_requested_at: Date | null;
      redacted_at: Date | null;
    }>("select redact_requested_at, redacted_at from tenant where id = $1", [tenantId]);
    const row = rows[0];
    return row !== undefined && row.redact_requested_at !== null && row.redacted_at === null;
  });
}

async function resolveExistingTenantId(
  pool: pg.Pool,
  host: HostId,
  shop: string,
  commerceOrgId?: string,
): Promise<string | undefined> {
  const byShop = await findTenantIdByHostShop(pool, host, shop);
  if (host !== "commerce" || !commerceOrgId) return byShop;
  const byOrg = await pool.query<{ id: string }>(
    "select id from tenant where host = 'commerce' and id = $1 limit 1",
    [commerceOrgId],
  );
  const orgTenantId = byOrg.rows[0]?.id;
  if (byShop && orgTenantId && byShop !== orgTenantId) {
    throw new HostOAuthError(409, "org_shop_conflict");
  }
  if (byShop && !orgTenantId && byShop !== commerceOrgId) {
    throw new HostOAuthError(409, "org_shop_conflict");
  }
  return orgTenantId ?? byShop;
}

async function persistInstall(
  pool: pg.Pool,
  existingId: string | undefined,
  grant: InstallGrant,
  commerceOrgId?: string,
): Promise<string> {
  const { shop, tenant, scopes, grantedAt: now } = grant;
  const { host } = tenant;
  const deployment = tenant.host === "shopify" ? tenant.shopId : tenant.deployment;
  const newTenantId = host === "commerce" && commerceOrgId ? commerceOrgId : undefined;

  async function save(knownId: string | undefined): Promise<string | null> {
    const tenantId = knownId ?? newTenantId ?? randomUUID();
    return withTenantTransaction(pool, tenantId, async (db) => {
      if (knownId) {
        const current = await db.query<{
          redact_requested_at: Date | null;
          redacted_at: Date | null;
        }>("select redact_requested_at, redacted_at from tenant where id = $1 for update", [
          tenantId,
        ]);
        const row = current.rows[0];
        if (!row) return null;
        if (row.redact_requested_at !== null && row.redacted_at === null) {
          throw new HostOAuthError(409, "redaction_in_progress");
        }
        await db.query(
          `update tenant
           set uninstalled_at = null, redact_requested_at = null, redacted_at = null
           where id = $1`,
          [tenantId],
        );
      } else {
        const inserted = await db.query(
          `insert into tenant (id, host, shop_key, public_key, created_at)
           values ($1, $2, $3, $4, $5) on conflict do nothing`,
          [tenantId, host, shop, `pk_${randomBytes(18).toString("base64url")}`, now],
        );
        if (!inserted.rowCount) return null;
        const defaults = { tenantId, approvedById: "system", approvedByRole: "default", now };
        await insertPolicy(db, { ...defaults, config: DEFAULT_PUBLISH_POLICY });
        await insertRequestPolicy(db, { ...defaults, config: DEFAULT_REQUEST_POLICY });
        await insertProfileRevision(db, {
          ...defaults,
          profile: {
            ...DEFAULT_REVIEWS_PROFILE,
            host: { ...DEFAULT_REVIEWS_PROFILE.host, kind: host, shopDomain: shop },
          },
        });
      }

      await db.query(
        `insert into host_install
           (tenant_id, host, deployment, shop_domain, install_state, scopes, installed_at, updated_at,
            authorized_at)
         values ($1, $2, $3, $4, 'installed', $5, $6, $6, $6)
         on conflict (tenant_id) do update set
           host = excluded.host, deployment = excluded.deployment, shop_domain = excluded.shop_domain,
           install_state = 'installed', scopes = excluded.scopes, installed_at = excluded.installed_at,
           uninstalled_at = null, updated_at = excluded.updated_at,
           storefront_config_digest = null, authorized_at = excluded.updated_at,
           token_exchange_error = null`,
        [tenantId, host, deployment, shop, scopes, now],
      );
      return tenantId;
    });
  }

  const saved = await save(existingId);
  if (saved) return saved;
  const concurrentId = await resolveExistingTenantId(pool, host, shop, commerceOrgId);
  const retried = concurrentId && (await save(concurrentId));
  if (!retried) throw new Error("could not bind host install");
  return retried;
}

/**
 * Resolves the active tenant for a Shopify shop that has already been authenticated via a verified
 * Shopify Admin App Bridge JWT, provisioning the tenant and default policies idempotently on first
 * visit for Managed Installs (`use_legacy_install_flow = false`). Never resurrects a redacted shop.
 */
export async function ensureManagedShopifyTenant(
  pool: pg.Pool,
  shopDomain: string,
  now: Date,
  /** When given, a reinstall first deletes the token the shop held before it uninstalled. */
  custody?: Pick<TokenCustody, "get" | "delete">,
): Promise<string | null> {
  const parsed = parseShopDomain(shopDomain);
  if (!parsed.ok) return null;
  const shop = parsed.value;

  const active = await resolveInstalledShopifyTenant(pool, shop);
  if (active) return active;

  async function save(
    knownId: string | undefined,
  ): Promise<
    | { readonly ok: true; readonly tenantId: string }
    | { readonly ok: false; readonly blocked: boolean }
  > {
    const tenantId = knownId ?? randomUUID();
    return withTenantTransaction(pool, tenantId, async (db) => {
      if (knownId) {
        const current = await db.query<{
          redact_requested_at: Date | null;
          redacted_at: Date | null;
        }>("select redact_requested_at, redacted_at from tenant where id = $1 for update", [
          tenantId,
        ]);
        const row = current.rows[0];
        if (!row) return { ok: false, blocked: false };
        if (row.redact_requested_at !== null || row.redacted_at !== null) {
          return { ok: false, blocked: true };
        }
        await db.query("update tenant set uninstalled_at = null where id = $1", [tenantId]);
      } else {
        const inserted = await db.query(
          `insert into tenant (id, host, shop_key, public_key, created_at)
           values ($1, 'shopify', $2, $3, $4) on conflict do nothing`,
          [tenantId, shop, `pk_${randomBytes(18).toString("base64url")}`, now],
        );
        if (!inserted.rowCount) return { ok: false, blocked: false };
        const defaults = { tenantId, approvedById: "system", approvedByRole: "default", now };
        await insertPolicy(db, { ...defaults, config: DEFAULT_PUBLISH_POLICY });
        await insertRequestPolicy(db, { ...defaults, config: DEFAULT_REQUEST_POLICY });
        await insertProfileRevision(db, {
          ...defaults,
          profile: {
            ...DEFAULT_REVIEWS_PROFILE,
            host: { ...DEFAULT_REVIEWS_PROFILE.host, kind: "shopify", shopDomain: shop },
          },
        });
      }

      await db.query(
        `insert into host_install
           (tenant_id, host, deployment, shop_domain, install_state, scopes, installed_at, updated_at)
         values ($1, 'shopify', 'default', $2, 'installed', '{}', $3, $3)
         on conflict (tenant_id) do update set
           host = excluded.host, shop_domain = excluded.shop_domain,
           install_state = 'installed', uninstalled_at = null, updated_at = excluded.updated_at,
           storefront_config_digest = null`,
        [tenantId, shop, now],
      );
      return { ok: true, tenantId };
    });
  }

  const existingId = await findTenantIdByHostShop(pool, "shopify", shop);
  if (existingId && custody) await releaseUninstalledGrant(pool, custody, existingId);
  const first = await save(existingId);
  if (first.ok) return first.tenantId;
  if (first.blocked) return null;

  const raced = await resolveInstalledShopifyTenant(pool, shop);
  if (raced) return raced;
  const retryId = await findTenantIdByHostShop(pool, "shopify", shop);
  if (!retryId) return null;
  const second = await save(retryId);
  return second.ok ? second.tenantId : null;
}

/**
 * Deletes the Shopify token an uninstalled tenant held before it uninstalled, so reactivating the
 * tenant always exchanges a fresh one. It runs before `uninstalled_at` is cleared, so a crash in
 * between leaves the tenant uninstalled and the next visit runs it again. A later grant stays.
 */
async function releaseUninstalledGrant(
  pool: pg.Pool,
  custody: Pick<TokenCustody, "get" | "delete">,
  tenantId: string,
) {
  const install = await withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{ deployment: string; uninstalledAt: Date | null }>(
      `select h.deployment, greatest(h.uninstalled_at, t.uninstalled_at) as "uninstalledAt"
       from host_install h join tenant t on t.id = h.tenant_id
       where h.tenant_id = $1 and h.host = 'shopify'`,
      [tenantId],
    );
    return rows[0];
  });
  const uninstalledAt = install?.uninstalledAt;
  const grant = uninstalledAt && shopifyGrant(install.deployment);
  if (!grant) return;
  const held = await custody.get(grant);
  if (held && held.obtainedAt.getTime() <= uninstalledAt.getTime())
    await custody.delete(grant, { grantId: held.grantId });
}

export interface StorefrontConfigSyncDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly custody: Pick<TokenCustody, "get">;
  /** The origin storefront blocks call for public reads, such as `https://reviews.example.com`. */
  readonly apiOrigin: string;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  /** Test only: replaces `https://<shop>` (see `syncShopStorefrontConfigMetafield`). */
  readonly baseOrigin?: string;
  /** One JSON line per write or failure. It never holds a token. */
  readonly log?: (line: string) => void;
}

/**
 * Writes `$app:archway_reviews.storefront_config` for the tenant's installed Shopify shop unless
 * `host_install.storefront_config_digest` already names what it would write, then stores that
 * digest. A failed write keeps the old digest, so the next sign-in or worker tick tries again.
 * It never throws.
 */
export function createStorefrontConfigSync(deps: StorefrontConfigSyncDeps) {
  const { pool, clock, custody } = deps;
  const log = deps.log ?? ((line: string) => console.info(line));
  const apiOrigin = new URL(deps.apiOrigin).origin;

  async function sync(tenantId: string) {
    const install = await withTenantTransaction(pool, tenantId, async (db) => {
      const { rows } = await db.query<{
        shop: string;
        deployment: string;
        digest: string | null;
        publicKey: string;
      }>(
        `select h.shop_domain as shop, h.deployment, h.storefront_config_digest as digest,
                t.public_key as "publicKey"
         from host_install h join tenant t on t.id = h.tenant_id
         where h.tenant_id = $1 and h.host = 'shopify' and h.install_state = 'installed'
           and h.uninstalled_at is null and t.uninstalled_at is null`,
        [tenantId],
      );
      return rows[0];
    });
    const grant = install && shopifyGrant(install.deployment);
    if (!grant) return;
    const { shop, deployment, publicKey } = install;
    const value = JSON.stringify({ publicKey, apiOrigin });
    const digest = createHash("sha256").update(`${deployment}\n${value}`).digest("hex");
    if (digest === install.digest) return;
    const held = await custody.get(grant);
    if (!held || (held.mode === "expiring" && held.expiresAt <= clock.now())) return;
    try {
      await syncShopStorefrontConfigMetafield({
        shopDomain: shop,
        accessToken: held.accessToken.reveal(),
        publicKey,
        apiOrigin,
        shopId: deployment,
        ...(deps.apiVersion ? { apiVersion: deps.apiVersion } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.baseOrigin ? { baseOrigin: deps.baseOrigin } : {}),
      });
    } catch (error) {
      const code = error instanceof HostAdapterError ? error.code : "failed";
      log(JSON.stringify({ event: "shopify_storefront_config.failed", tenantId, shop, code }));
      return;
    }
    // Only over the digest read above: a reinstall that cleared it meanwhile wins.
    await withTenantTransaction(pool, tenantId, (db) =>
      db.query(
        `update host_install set storefront_config_digest = $3
         where tenant_id = $1 and deployment = $2
           and storefront_config_digest is not distinct from $4`,
        [tenantId, deployment, digest, install.digest],
      ),
    );
    log(JSON.stringify({ event: "shopify_storefront_config.synced", tenantId, shop }));
  }

  return (tenantId: string): Promise<void> =>
    sync(tenantId).catch(() =>
      log(JSON.stringify({ event: "shopify_storefront_config.failed", tenantId, code: "error" })),
    );
}

export interface ManagedShopifyProvisionerDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  /** Where the offline token is stored, under the shop's numeric id. */
  readonly custody: TokenCustody;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly apiVersion?: string;
  readonly fetchImpl?: typeof fetch;
  /** Test only: replaces `https://<shop>` (see `exchangeShopifySessionToken`). */
  readonly baseOrigin?: string;
  /** Writes the storefront config metafield when its stored digest is missing or stale. */
  readonly syncStorefrontConfig?: (tenantId: string) => Promise<void>;
  /** How long a shop waits after a failed exchange before the next try. Default 30 seconds. */
  readonly retryAfterMs?: number;
  /** One JSON line per exchange or metafield outcome. It never holds a token. */
  readonly log?: (line: string) => void;
  /** `SHOPIFY_LEAD_USER_IDS`, parsed. When it names anyone, no exchange records a lead. */
  readonly leadUserIds?: readonly string[];
}

/** What `verifyShopifyAdmin` passes once the App Bridge session token is verified. */
export interface VerifiedShopifySession {
  readonly sessionToken: string;
  /** The session token's `sub`: the signed-in staff member's Shopify user id. */
  readonly userId?: string;
}

const MANAGED_INSTALL_APP = "reviews";
const SHOPIFY_USER_ID = /^(?:gid:\/\/shopify\/(?:User|StaffMember)\/)?([1-9]\d{0,19})$/;

/** A Shopify user id as `host_install.lead_user_ids` stores it: the bare number. */
export function parseShopifyUserId(raw: string): string | null {
  return SHOPIFY_USER_ID.exec(raw.trim())?.[1] ?? null;
}

function shopifyGrant(deployment: string) {
  const key = parseTenantKey({
    kind: "shop",
    host: "shopify",
    deployment: SHOPIFY_DEPLOYMENT,
    shopId: deployment,
  });
  return key.ok ? { tenant: key.value, app: MANAGED_INSTALL_APP } : null;
}

const UPGRADE_RETRY_MS = 24 * 3_600_000;

/** Codes after which the install is no longer authorized, whatever token custody still holds. */
const AUTHORIZATION_LOST = new Set(["exchange_refused", "shop_id_mismatch"]);

export type ShopifyConnectOutcome =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

interface ManagedInstallRow {
  readonly deployment: string;
  readonly shopDomain: string;
}

/**
 * The `resolveTenant` for verified App Bridge sessions on a Managed Install. Provisions the tenant
 * like `ensureManagedShopifyTenant`, then exchanges the session token for an expiring offline
 * token while custody holds no usable grant, or holds a legacy non-expiring one to upgrade. It
 * binds the numeric shop id to `host_install.deployment`, records the outcome in `authorized_at`
 * and `token_exchange_error`, and records the store lead. Each visit then syncs the storefront
 * config metafield. Concurrent visits for one shop share one exchange. A failed exchange or
 * metafield write never fails the sign-in, and never deletes a grant that still works.
 *
 * `reconnect` runs the exchange at once, past the retry wait and any usable grant.
 */
export function createManagedShopifyProvisioner(deps: ManagedShopifyProvisionerDeps) {
  const { pool, clock, custody } = deps;
  const retryAfterMs = deps.retryAfterMs ?? 30_000;
  const log = deps.log ?? ((line: string) => console.info(line));
  const inFlight = new Map<ShopDomain, Promise<ShopifyConnectOutcome>>();
  const retryAt = new Map<ShopDomain, number>();
  /** A shop Shopify still answered with a non-expiring token is not asked again before this. */
  const upgradeAfter = new Map<ShopDomain, number>();

  const report = (event: string, fields: Record<string, string>) =>
    log(JSON.stringify({ event, ...fields }));

  async function readInstall(tenantId: string): Promise<ManagedInstallRow | undefined> {
    return withTenantTransaction(pool, tenantId, async (db) => {
      const { rows } = await db.query<ManagedInstallRow>(
        `select deployment, shop_domain as "shopDomain"
         from host_install where tenant_id = $1 and host = 'shopify'`,
        [tenantId],
      );
      return rows[0];
    });
  }

  /** `usable`: a grant that works now or can refresh. `legacy`: it is a non-expiring one. */
  async function heldGrant(deployment: string) {
    const grant = shopifyGrant(deployment);
    const held = grant && (await custody.get(grant));
    if (!held) return { usable: false, legacy: false };
    if (held.mode === "non-expiring") return { usable: true, legacy: true };
    return { usable: held.refreshTokenExpiresAt > clock.now(), legacy: false };
  }

  async function recordFailure(tenantId: string, code: string) {
    await withTenantTransaction(pool, tenantId, (db) =>
      db.query(
        `update host_install
         set token_exchange_error = $2,
             authorized_at = case when $3 then null else authorized_at end
         where tenant_id = $1 and host = 'shopify'`,
        [tenantId, code, AUTHORIZATION_LOST.has(code)],
      ),
    );
  }

  /**
   * The lead an authorized exchange records while the install has none: the owner Shopify named
   * (it needs `read_users`), else the person whose verified session ran the exchange. `null`
   * when `SHOPIFY_LEAD_USER_IDS` names the leads.
   */
  function firstLead(ownerId: string | null, userId: string | undefined): string | null {
    if ((deps.leadUserIds ?? []).length > 0) return null;
    return ownerId ?? (userId === undefined ? null : parseShopifyUserId(userId));
  }

  async function connect(
    tenantId: string,
    shop: ShopDomain,
    session: VerifiedShopifySession,
    force: boolean,
  ): Promise<ShopifyConnectOutcome> {
    const install = await readInstall(tenantId);
    if (!install) return { ok: false, error: "not_installed" };
    const { deployment } = install;
    const held = await heldGrant(deployment);
    const upgrading = held.usable && held.legacy;
    const upgradeDue = (upgradeAfter.get(shop) ?? 0) <= clock.now().getTime();
    if (held.usable && (!held.legacy || !upgradeDue) && !force) {
      await deps.syncStorefrontConfig?.(tenantId);
      return { ok: true };
    }
    if (!force && (retryAt.get(shop) ?? 0) > clock.now().getTime()) {
      if (upgrading) await deps.syncStorefrontConfig?.(tenantId);
      return { ok: false, error: "retry_later" };
    }
    const exchanged = await exchangeShopifySessionToken({
      shopDomain: shop,
      sessionToken: session.sessionToken,
      clientId: deps.clientId,
      clientSecret: deps.clientSecret,
      now: () => clock.now(),
      ...(deps.apiVersion ? { apiVersion: deps.apiVersion } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.baseOrigin ? { baseOrigin: deps.baseOrigin } : {}),
    });
    const failed = async (code: string): Promise<ShopifyConnectOutcome> => {
      retryAt.set(shop, clock.now().getTime() + retryAfterMs);
      report("shopify_token_exchange.failed", { tenantId, shop, code });
      // An outage while a working grant is held changes nothing: that grant keeps serving.
      if (!(held.usable && code === "exchange_unavailable")) await recordFailure(tenantId, code);
      if (held.usable) await deps.syncStorefrontConfig?.(tenantId);
      return { ok: false, error: code };
    };
    if (!exchanged.ok) return failed(exchanged.error);
    const token = exchanged.value;
    // A shop bound to one numeric id never moves to another without a reinstall.
    if (deployment !== "default" && deployment !== token.shopId) return failed("shop_id_mismatch");
    const grant = shopifyGrant(token.shopId);
    if (!grant) return failed("invalid_shop_id");
    const now = clock.now();
    await custody.put(grant, offlineTokenRecord(token, randomUUID(), now));
    // Shopify deletes app-owned metafields on uninstall, so a new grant means a new write. An
    // upgrade of a working grant keeps the install, and so the metafield. The first lead is
    // stored with the authorization, so no install is ever authorized with no way to name one.
    const lead = firstLead(token.accountOwnerUserId, session.userId);
    const bound = await withTenantTransaction(pool, tenantId, (db) =>
      db.query(
        `update host_install
         set deployment = $2, scopes = $3, updated_at = $4, authorized_at = $4,
             token_exchange_error = null,
             storefront_config_digest = case when $5 then storefront_config_digest end,
             lead_user_ids = case when cardinality(lead_user_ids) = 0 and $6::text is not null
               then array[$6::text] else lead_user_ids end
         where tenant_id = $1 and host = 'shopify' and deployment in ('default', $2)`,
        [tenantId, token.shopId, token.scopes, now, upgrading, lead],
      ),
    );
    if (!bound.rowCount) return failed("install_changed");
    retryAt.delete(shop);
    if (token.expiry) upgradeAfter.delete(shop);
    else upgradeAfter.set(shop, now.getTime() + UPGRADE_RETRY_MS);
    report("shopify_token_exchange.stored", {
      tenantId,
      shop,
      shopId: token.shopId,
      mode: token.expiry ? "expiring" : "non-expiring",
    });
    await deps.syncStorefrontConfig?.(tenantId);
    return { ok: true };
  }

  function run(
    tenantId: string,
    shop: ShopDomain,
    session: VerifiedShopifySession,
    force: boolean,
  ): Promise<ShopifyConnectOutcome> {
    let running = inFlight.get(shop);
    if (!running) {
      running = connect(tenantId, shop, session, force)
        .catch((): ShopifyConnectOutcome => {
          report("shopify_token_exchange.failed", { tenantId, shop, code: "error" });
          return { ok: false, error: "error" };
        })
        .finally(() => inFlight.delete(shop));
      inFlight.set(shop, running);
    }
    return running;
  }

  const resolveTenant = async (
    shopDomain: string,
    session?: VerifiedShopifySession,
  ): Promise<string | null> => {
    const tenantId = await ensureManagedShopifyTenant(pool, shopDomain, clock.now(), custody);
    const shop = parseShopDomain(shopDomain);
    if (!tenantId || !session || !shop.ok) return tenantId;
    await run(tenantId, shop.value, session, false);
    return tenantId;
  };

  /**
   * For `POST /v1/admin/setup/reconnect`. The shop comes from the verified session token, and it
   * must be the tenant's installed shop.
   */
  async function reconnect(tenantId: string, sessionToken: string): Promise<ShopifyConnectOutcome> {
    const verified = verifyShopifySessionToken(sessionToken, {
      clientId: deps.clientId,
      clientSecret: deps.clientSecret,
      nowSec: Math.floor(clock.now().getTime() / 1000),
      requireAdminIssuer: true,
      maxLifetimeSec: 600,
    });
    if (!verified.ok) return { ok: false, error: "invalid_session" };
    const shop = parseShopDomain(verified.shopDomain);
    if (!shop.ok || (await resolveInstalledShopifyTenant(pool, shop.value)) !== tenantId)
      return { ok: false, error: "not_installed" };
    return run(
      tenantId,
      shop.value,
      { sessionToken, ...(verified.sub ? { userId: verified.sub } : {}) },
      true,
    );
  }

  return Object.assign(resolveTenant, { reconnect });
}

export interface ShopifyRoleResolverDeps {
  readonly pool: pg.Pool;
  /** `SHOPIFY_LEAD_USER_IDS`, already parsed to bare numbers. */
  readonly leadUserIds?: readonly string[];
}

/**
 * Lead when the operator named the user in `SHOPIFY_LEAD_USER_IDS` or the install recorded them in
 * `host_install.lead_user_ids`. Otherwise `undefined`, so the configured default role applies.
 */
export function createShopifyRoleResolver(deps: ShopifyRoleResolverDeps) {
  const configured = new Set(deps.leadUserIds ?? []);
  return async (staff: {
    readonly tenantId: string;
    readonly userId: string;
  }): Promise<"lead" | undefined> => {
    const userId = parseShopifyUserId(staff.userId);
    if (!userId) return undefined;
    if (configured.has(userId)) return "lead";
    // A failed read falls back to the default role, never to lead.
    const leads = await readShopifyLeadUserIds(deps.pool, staff.tenantId).catch((): string[] => []);
    return leads.includes(userId) ? "lead" : undefined;
  };
}

export async function readShopifyLeadUserIds(
  pool: pg.Pool,
  tenantId: string,
): Promise<readonly string[]> {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const { rows } = await db.query<{ leadUserIds: string[] }>(
      `select lead_user_ids as "leadUserIds" from host_install
       where tenant_id = $1 and host = 'shopify'`,
      [tenantId],
    );
    return rows[0]?.leadUserIds ?? [];
  });
}

export function createHostOAuthHandler(deps: HostOAuthDeps) {
  const { appBaseUrl, appRedirectUrl, clock, custody, hosts, keyring, pool, commerceOrgId } = deps;
  if (commerceOrgId !== undefined && !isUuid(commerceOrgId)) {
    throw new Error("Invalid commerceOrgId");
  }
  const secure = new URL(appBaseUrl).protocol === "https:";
  const now = () => clock.now();
  const replayNonces = deps.replayNonceStore ?? createMemoryReplayNonceStore(clock);
  const commerceCustody: TokenCustody = {
    get: (grant) => custody.get(grant),
    delete: (grant, expected) => custody.delete(grant, expected),
    put(grant, record, expected) {
      if (expected && expected !== "none" && expected.shop !== record.shop)
        return Promise.resolve(false);
      return custody.put(grant, record, expected);
    },
  };

  function mac(keyId: string, payload: string) {
    return createHmac("sha256", keyring.tenantKey(SESSION_KEY, keyId, "host_token_custody"))
      .update(SEAL_LABEL + payload)
      .digest();
  }

  function seal(record: OAuthStateRecord): string | undefined {
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        host: record.host,
        deployment: record.deployment,
        shop: record.shop,
        state: record.state,
        exp: record.expiresAt.getTime(),
        nonce: record.sessionId,
        tokenMode: record.tokenMode,
      }),
    ).toString("base64url");
    if (payload.length > MAX_SEALED_PAYLOAD_CHARS) return undefined;
    const signature = mac(keyring.currentKeyId(SESSION_KEY), payload).toString("base64url");
    return `${payload}.${signature}`;
  }

  function unseal(value: string | undefined): SealedState | undefined {
    const [, payload, signature] = SEALED_VALUE.exec(value ?? "") ?? [];
    if (!payload || !signature) return undefined;
    const given = Buffer.from(signature, "base64url");
    const signed = keyring.keyIds().some((keyId) => timingSafeEqual(given, mac(keyId, payload)));
    return signed ? parseSealedState(Buffer.from(payload, "base64url").toString()) : undefined;
  }

  function consumeOnce(record: OAuthStateRecord): OAuthStateStore {
    return {
      put: () => Promise.resolve(),
      async take(state) {
        if (state !== record.state) return undefined;
        let first: boolean;
        try {
          first = await replayNonces.claim("host-oauth-state", record.sessionId, record.expiresAt);
        } catch {
          throw new HostOAuthError(503, "nonce_store_unavailable");
        }
        return first ? record : undefined;
      },
    };
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = /^\/v1\/auth\/(shopify|commerce)\/(install|callback)\/?$/.exec(url.pathname);
    const hostId = route?.[1];
    if (request.method !== "GET" || (hostId !== "shopify" && hostId !== "commerce"))
      return failure(404, "not_found");
    const host = hosts[hostId];
    if (!host) return failure(404, "not_found");
    if (hostId === "commerce" && !commerceOrgId) return failure(404, "not_found");

    const authPath = `/v1/auth/${hostId}`;
    const name = `${secure ? "__Host-" : ""}reviews_oauth_${hostId}`;
    // Browsers reject __Host- cookies with Path other than /.
    const attributes = `Path=${secure ? "/" : authPath}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    const cookie = (value: string, maxAge: number) =>
      `${name}=${value}; ${attributes}; Max-Age=${maxAge}`;
    const oauth = {
      host,
      custody: hostId === "commerce" ? commerceCustody : custody,
      callbackPath: `${authPath}/callback`,
      now,
      stateTtlMs: STATE_TTL_MS,
    };
    const shopInput = url.searchParams.get("shop");
    if (route?.[2] === "install") {
      try {
        const issued: OAuthStateRecord[] = [];
        const states: OAuthStateStore = {
          put: async (record) => void issued.push(record),
          take: () => Promise.resolve(undefined),
        };
        const result = await beginOAuth(
          { ...oauth, states },
          {
            request,
            shop: shopInput,
            sessionId: randomBytes(32).toString("base64url"),
            app: APP,
          },
        );
        if (!result.ok) return failure(result.error === "begin_failed" ? 502 : 400, result.error);
        const [record] = issued;
        const sealed = record && seal(record);
        if (!sealed) return failure(502, "begin_failed");
        const headers = responseHeaders([
          cookie(sealed, STATE_TTL_MS / 1000),
          ...result.value.setCookie,
        ]);
        headers.set("location", result.value.redirectTo);
        return new Response(null, { status: 302, headers });
      } catch {
        return failure(502, "begin_failed");
      }
    }

    // Only space and tab: `trim()` also removes U+00A0, which lets a sibling subdomain's cookie
    // pass for the `__Host-` one.
    const cookies = (request.headers.get("cookie") ?? "")
      .split(";")
      .map((value) => value.replace(/^[ \t]+/, ""))
      .filter((value) => value.startsWith(`${name}=`));
    const value = cookies.length === 1 ? cookies[0]?.slice(name.length + 1) : undefined;
    const sealed = unseal(value);
    if (!sealed) return failure(401, "invalid_session");
    if (sealed.exp <= now().getTime()) return failure(401, "state_expired");

    const shop = parseShopDomain(shopInput);
    const state = url.searchParams.get("state");
    const queryNames = [...url.searchParams.keys()];
    if (!shop.ok || !state || new Set(queryNames).size !== queryNames.length)
      return failure(400, "invalid_query");
    if (sealed.host !== hostId) return failure(401, "host_mismatch");
    if (sealed.deployment !== host.deployment) return failure(401, "deployment_mismatch");
    if (sealed.shop !== shop.value) return failure(401, "shop_mismatch");
    if (sealed.state !== state) return failure(401, "unknown_state");
    const hmacValid = await host
      .api(shop.value)
      ?.utils.validateHmac(url.searchParams)
      .catch(() => false);
    if (!hmacValid) return failure(401, "invalid_callback");
    const sessionId = sealed.nonce;
    const states = consumeOnce({
      state,
      sessionId,
      host: hostId,
      deployment: host.deployment,
      shop: sealed.shop,
      app: APP,
      tokenMode: sealed.tokenMode,
      expiresAt: new Date(sealed.exp),
    });

    let storedGrantId: string | undefined;
    const recordingCustody: TokenCustody = {
      get: (grant) => oauth.custody.get(grant),
      delete: (grant, expected) => oauth.custody.delete(grant, expected),
      async put(grant, record, expected) {
        const written = await oauth.custody.put(grant, record, expected);
        if (written) storedGrantId = record.grantId;
        return written;
      },
    };
    let install;
    let existingId;
    try {
      existingId = await resolveExistingTenantId(pool, hostId, shop.value, commerceOrgId);
      if (existingId && (await redactionInProgress(pool, existingId)))
        return failure(409, "redaction_in_progress");
      const priorState = await readPriorState(pool, existingId, hostId);
      install = await completeOAuth(
        { ...oauth, custody: recordingCustody, states },
        { request, sessionId, app: APP, priorState },
      );
    } catch (error) {
      if (error instanceof HostOAuthError) return failure(error.status, error.code);
      return failure(502, "callback_failed");
    }
    if (!install.ok) return failure(callbackStatus(install.error.code), install.error.code);
    const grant = install.value;
    let tenantId: string;
    try {
      tenantId = await persistInstall(pool, existingId, grant, commerceOrgId);
    } catch (error) {
      if (!(error instanceof HostOAuthError)) return failure(502, "install_failed");
      if (error.code === "redaction_in_progress" && storedGrantId) {
        try {
          await oauth.custody.delete(
            { tenant: grant.tenant, app: grant.app },
            { grantId: storedGrantId },
          );
        } catch {
          return failure(502, "install_failed");
        }
      }
      return failure(error.status, error.code);
    }
    if (hostId === "shopify") await deps.syncStorefrontConfig?.(tenantId);
    const headers = responseHeaders([cookie("", 0), ...grant.setCookie]);
    if (appRedirectUrl && hostId === "shopify") {
      const location = new URLSearchParams({ shop: grant.shop });
      const appBridgeHost = url.searchParams.get("host");
      if (appBridgeHost && SHOPIFY_HOST_PARAM.test(appBridgeHost))
        location.set("host", appBridgeHost);
      location.set("installed", "1");
      headers.set("location", `${appRedirectUrl}?${location}`);
      headers.set("referrer-policy", "no-referrer");
      return new Response(null, { status: 302, headers });
    }
    return Response.json(
      {
        ok: true,
        host: hostId,
        shop: grant.shop,
        scopes: grant.scopes,
        tokenMode: grant.tokenMode,
        grantedAt: grant.grantedAt,
      },
      { headers },
    );
  };
}
