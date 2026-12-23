import {
  beginOAuth,
  completeOAuth,
  parseShopDomain,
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
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import type { Clock } from "../domain/deadline.ts";
import type { Keyring } from "../domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../domain/policy.ts";
import { DEFAULT_REQUEST_POLICY, DEFAULT_REVIEWS_PROFILE } from "../domain/reviews-profile.ts";
import { isUuid } from "../domain/uuid.ts";
import { resolveInstalledShopifyTenant } from "../store/checkout-cro.ts";
import { withTenantTransaction } from "../store/db.ts";
import { insertProfileRevision, insertRequestPolicy } from "../store/profiles.ts";
import { findTenantIdByHostShop } from "../store/requests.ts";
import { insertPolicy } from "../store/tenants.ts";

const APP = "reviews";
const STATE_TTL_MS = 10 * 60_000;
const SESSION_KEY = "reviews:host-oauth:session";
const SEAL_LABEL = "reviews:host-oauth:state:v1:";
const MAX_SEALED_PAYLOAD_CHARS = 3000;
const SEALED_VALUE = new RegExp(`^([\\w-]{1,${MAX_SEALED_PAYLOAD_CHARS}})\\.([\\w-]{43})$`);
const NONCE = /^[\w-]{43}$/;
/** Shopify Admin `host`: base64url of the admin origin, forwarded so App Bridge 4 can start at once. */
const SHOPIFY_HOST_PARAM = /^[A-Za-z0-9_-]{4,256}={0,2}$/;

export function createBoundedOAuthStateStore({
  now,
  capacity = 10_000,
}: {
  now: () => Date;
  capacity?: number;
}): OAuthStateStore & { peek(state: string): OAuthStateRecord | undefined } {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error("invalid state capacity");
  const records = new Map<string, OAuthStateRecord>();
  let nextExpiry = Infinity;

  function peek(state: string) {
    const record = records.get(state);
    if (!record || record.expiresAt.getTime() > now().getTime()) return record;
    records.delete(state);
    return undefined;
  }

  return {
    peek,
    async put(record) {
      const time = now().getTime();
      if (time >= nextExpiry) {
        nextExpiry = Infinity;
        for (const [state, held] of records) {
          const expiry = held.expiresAt.getTime();
          if (expiry <= time) records.delete(state);
          else nextExpiry = Math.min(nextExpiry, expiry);
        }
      }
      const expiry = record.expiresAt.getTime();
      if (expiry <= time) return;
      records.delete(record.state);
      if (records.size >= capacity) {
        const oldest = records.keys().next().value;
        if (oldest !== undefined) records.delete(oldest);
      }
      records.set(record.state, record);
      nextExpiry = Math.min(nextExpiry, expiry);
    },
    async take(state) {
      const record = peek(state);
      records.delete(state);
      return record;
    },
  };
}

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
) {
  const { shop, tenant, scopes, grantedAt: now } = grant;
  const { host } = tenant;
  const deployment = tenant.host === "shopify" ? tenant.shopId : tenant.deployment;
  const newTenantId = host === "commerce" && commerceOrgId ? commerceOrgId : undefined;

  async function save(knownId: string | undefined) {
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
        if (!row) return false;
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
        if (!inserted.rowCount) return false;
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
           (tenant_id, host, deployment, shop_domain, install_state, scopes, installed_at, updated_at)
         values ($1, $2, $3, $4, 'installed', $5, $6, $6)
         on conflict (tenant_id) do update set
           host = excluded.host, deployment = excluded.deployment, shop_domain = excluded.shop_domain,
           install_state = 'installed', scopes = excluded.scopes, installed_at = excluded.installed_at,
           uninstalled_at = null, updated_at = excluded.updated_at`,
        [tenantId, host, deployment, shop, scopes, now],
      );
      return true;
    });
  }

  if (await save(existingId)) return;
  const concurrentId = await resolveExistingTenantId(pool, host, shop, commerceOrgId);
  if (!concurrentId || !(await save(concurrentId))) throw new Error("could not bind host install");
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
           install_state = 'installed', uninstalled_at = null, updated_at = excluded.updated_at`,
        [tenantId, shop, now],
      );
      return { ok: true, tenantId };
    });
  }

  const existingId = await findTenantIdByHostShop(pool, "shopify", shop);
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

export function createHostOAuthHandler(deps: HostOAuthDeps) {
  const { appBaseUrl, appRedirectUrl, clock, custody, hosts, keyring, pool, commerceOrgId } = deps;
  if (commerceOrgId !== undefined && !isUuid(commerceOrgId)) {
    throw new Error("Invalid commerceOrgId");
  }
  const secure = new URL(appBaseUrl).protocol === "https:";
  const now = () => clock.now();
  const consumed = createBoundedOAuthStateStore({ now });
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
        if (state !== record.state || consumed.peek(record.sessionId)) return undefined;
        await consumed.put({ ...record, state: record.sessionId });
        return record;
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
    if (sealed.state !== state || consumed.peek(sealed.nonce)) return failure(401, "unknown_state");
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
    try {
      await persistInstall(pool, existingId, grant, commerceOrgId);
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
