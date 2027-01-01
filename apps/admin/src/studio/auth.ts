import { extractJwtStoreId, extractOidcDisplayName, readJwtDisplayClaims } from "./jwt-claims.ts";
import type { StudioOidcConfig } from "./session.ts";

export { extractJwtStoreId, extractOidcDisplayName, readJwtDisplayClaims };

/**
 * Archway Console sign-in for standalone live Studio: OAuth 2.1 Authorization Code with PKCE (S256).
 * The access token lives in sessionStorage for this tab only, never localStorage.
 */

export const AUTH_CALLBACK_PATH = "/auth/callback";
export const AUTO_SIGN_IN_COOLDOWN_MS = 60_000;
const TOKEN_KEY = "archway-reviews-studio:access-token";
const PENDING_KEY = "archway-reviews-studio:pending-sign-in";
export const LAUNCH_GUARD_KEY = "archway-reviews-studio:auto-sign-in-guard";
export const SIGNED_OUT_KEY = "archway-reviews-studio:signed-out";
const EXPIRY_SKEW_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StudioStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Sign-in cannot persist its PKCE state, usually because the browser blocks site storage. */
export class StorageUnavailableError extends Error {
  override readonly name = "StorageUnavailableError";
  constructor() {
    super("Browser storage is unavailable.");
  }
}

/** Reading `window.sessionStorage` itself can throw (blocked cookies, sandboxed frames). */
export function safeSessionStorage(): StudioStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

export function safeLocalStorage(): StudioStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function safeGetItem(storage: StudioStorage | null, key: string): string | null {
  try {
    return storage ? storage.getItem(key) : null;
  } catch {
    return null;
  }
}

/** Returns false when the value could not be stored. */
export function safeSetItem(storage: StudioStorage | null, key: string, value: string): boolean {
  try {
    if (!storage) return false;
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

export function safeRemoveItem(storage: StudioStorage | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing to clear when storage is blocked.
  }
}

export type StudioAuthStatus = "signed-in" | "signed-out" | "unauthorized";

export type SilentSignInReason =
  | "signed_out"
  | "auth_error"
  | "store_refused"
  | "cooldown"
  | "framed"
  | "storage_unavailable"
  | "expired";

export type SilentSignInPlan =
  | {
      readonly action: "auto_sign_in";
      readonly targetKey: string;
      readonly storeId: string | null;
    }
  | {
      readonly action: "manual_sign_in";
      readonly reason: SilentSignInReason;
      readonly message?: string;
    };

export interface StudioAuth {
  readonly oidc: StudioOidcConfig | null;
  status(): StudioAuthStatus;
  subscribe(listener: () => void): () => void;
  getAccessToken(): string | null;
  /** Optional display name learned from the OIDC token / ID token claims. */
  getOperatorName?(): string | null;
  /** Optional verified store UUID from the active access token's `store_id` claim. */
  getStoreId?(): string | null;
  /** Evaluates whether unauthenticated entry should silently redirect to Console or render a calm fallback. */
  planAutoSignIn?(options?: { readonly signInFailed?: boolean }): SilentSignInPlan;
  /** Records the 60s anti-loop guard and starts silent Console OIDC PKCE sign-in. */
  startAutoSignIn?(targetKey: string): Promise<"redirected" | "framed" | "unavailable">;
  /** Records a 401 from the API: the stored token, if any, is dropped. */
  markUnauthorized(): void;
  /** Redirects to Console. Returns "framed" when Studio is not the top-level window. */
  signIn(): Promise<"redirected" | "framed" | "unavailable">;
  /** Finishes sign-in on `/auth/callback`. Returns the in-app path to continue at. */
  completeSignIn(): Promise<{ readonly ok: boolean; readonly returnTo: string }>;
  signOut(): void;
}

export interface StudioAuthEnv {
  readonly storage: StudioStorage | null;
  readonly location: Pick<Location, "origin" | "pathname" | "search" | "hash" | "assign">;
  readonly isTopLevel: () => boolean;
  readonly crypto: Pick<Crypto, "getRandomValues" | "subtle">;
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly replaceUrl?: (url: string) => void;
}

interface StoredToken {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly operatorName?: string;
}

interface PendingSignIn {
  readonly state: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
}

interface LaunchGuard {
  readonly key: string;
  readonly at: number;
  /** Console answered this sign-in, but not for the store that was asked for. */
  readonly refused?: true;
}

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(crypto: StudioAuthEnv["crypto"], bytes: number): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A 43-character verifier and its S256 challenge (RFC 7636). */
export async function createPkcePair(
  crypto: StudioAuthEnv["crypto"],
): Promise<{ readonly codeVerifier: string; readonly codeChallenge: string }> {
  const codeVerifier = randomToken(crypto, 32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  return { codeVerifier, codeChallenge: base64Url(new Uint8Array(digest)) };
}

/** `store:<uuid>` when Console launched Studio with `?store_id=<uuid>`. */
export function storeScopeHint(search: string): string | null {
  const storeId = storeIdParam(search);
  return storeId ? `store:${storeId}` : null;
}

/** Validated lowercase UUID from a single `?store_id=<uuid>` query parameter, or null. */
export function storeIdParam(search: string): string | null {
  const values = new URLSearchParams(search).getAll("store_id");
  if (values.length !== 1) return null;
  const storeId = values[0]?.trim() ?? "";
  return storeId && UUID.test(storeId) ? storeId.toLowerCase() : null;
}

function displayString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 320 && !/\p{Cc}/u.test(trimmed) ? trimmed : null;
}

/** True when URL query params indicate an explicit sign-out (`?signed_out=1` or `?signed_out=true`). */
export function isExplicitSignOutParam(search: string): boolean {
  const value = new URLSearchParams(search).get("signed_out")?.trim().toLowerCase() ?? "";
  return value === "1" || value === "true";
}

/**
 * Reads an auth error marker from URL query params (`auth_error`, `error`).
 * Returns a calm, bounded operator-facing message without echoing untrusted text.
 */
export function readAuthErrorParam(search: string): string | null {
  const params = new URLSearchParams(search);
  const authError = params.get("auth_error")?.trim() ?? "";
  const oauthError = params.get("error")?.trim() ?? "";
  if (!authError && !oauthError) return null;
  if (oauthError === "access_denied") {
    return "Console sign-in was cancelled or access was denied. Sign in again to continue.";
  }
  return "Console sign-in could not be completed. Sign in again to continue.";
}

/** Removes transient auth-state query parameters while preserving route, `store_id`, `tab`, and hash. */
export function stripAuthParams(pathname: string, search: string, hash = ""): string {
  const cleanPath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/";
  const params = new URLSearchParams(search);
  params.delete("signed_out");
  params.delete("auth_error");
  params.delete("error");
  params.delete("error_description");
  const query = params.toString();
  return `${cleanPath}${query ? `?${query}` : ""}${hash}`;
}

/** Builds a clean path marked with `?signed_out=1` so post-logout reloads stay on the sign-in fallback. */
export function withSignedOutParam(pathname: string, search: string): string {
  const cleanPath = pathname.startsWith("/") && !pathname.startsWith("//") ? pathname : "/";
  const params = new URLSearchParams(search);
  params.delete("auth_error");
  params.delete("error");
  params.delete("error_description");
  params.set("signed_out", "1");
  return `${cleanPath}?${params.toString()}`;
}

export function isSignedOutMarker(storage: StudioStorage | null): boolean {
  return safeGetItem(storage, SIGNED_OUT_KEY) === "1";
}

export function markSignedOut(storage: StudioStorage | null): void {
  safeSetItem(storage, SIGNED_OUT_KEY, "1");
}

export function clearSignedOut(storage: StudioStorage | null): void {
  safeRemoveItem(storage, SIGNED_OUT_KEY);
}

function activeGuard(
  storage: StudioStorage | null,
  targetKey: string,
  now: number,
): LaunchGuard | null {
  const guard = readJson<LaunchGuard>(storage, LAUNCH_GUARD_KEY);
  return guard &&
    typeof guard.key === "string" &&
    typeof guard.at === "number" &&
    guard.key === targetKey &&
    now >= guard.at &&
    now - guard.at < AUTO_SIGN_IN_COOLDOWN_MS
    ? guard
    : null;
}

export function canAutoStartSignIn(
  storage: StudioStorage | null,
  targetKey: string,
  now: number,
): boolean {
  return storage !== null && activeGuard(storage, targetKey, now) === null;
}

export function markAutoStartSignIn(
  storage: StudioStorage | null,
  targetKey: string,
  now: number,
): boolean {
  return safeSetItem(storage, LAUNCH_GUARD_KEY, JSON.stringify({ key: targetKey, at: now }));
}

/**
 * Whether a sign-in is for another store than the one asked for. Console answers for a store that it
 * does not open with a token without a store. Other providers never name one, so there no store in
 * the token means nothing.
 */
export function isOtherStore(
  oidc: StudioOidcConfig | null,
  requested: string | null,
  granted: string | null,
): boolean {
  if (requested === null || requested === granted) return false;
  return granted !== null || Boolean(oidc?.resource);
}

/** The store that the address of this page names. */
export function addressStoreId(): string | null {
  return typeof window === "undefined" ? null : storeIdParam(window.location.search);
}

/** The same address with its store named, so a new tab and the next sign-in stay in that store. */
export function withStoreParam(pathAndQuery: string, storeId: string | null): string {
  if (!storeId) return pathAndQuery;
  const url = new URL(pathAndQuery, "https://studio.invalid");
  url.searchParams.set("store_id", storeId);
  return url.pathname + url.search + url.hash;
}

export function clearAutoStartSignIn(storage: StudioStorage | null): void {
  safeRemoveItem(storage, LAUNCH_GUARD_KEY);
}

/**
 * Decides whether an unauthenticated standalone Studio entry should silently start Console OIDC
 * PKCE sign-in or render a calm non-looping fallback screen.
 */
export function planSilentSignIn(input: {
  readonly search: string;
  readonly status: StudioAuthStatus;
  readonly isTopLevel: boolean;
  readonly hasStorage: boolean;
  readonly signedOutMarker: boolean;
  readonly signInFailed?: boolean;
  readonly canAutoStart: (targetKey: string) => boolean;
  readonly storeRefused?: (targetKey: string) => boolean;
}): SilentSignInPlan {
  if (!input.isTopLevel) {
    return { action: "manual_sign_in", reason: "framed" };
  }
  if (input.signInFailed) {
    return {
      action: "manual_sign_in",
      reason: "auth_error",
      message: "Sign-in didn't finish. Try again.",
    };
  }
  if (isExplicitSignOutParam(input.search) || input.signedOutMarker) {
    return { action: "manual_sign_in", reason: "signed_out" };
  }
  const authErrorMessage = readAuthErrorParam(input.search);
  if (authErrorMessage) {
    return { action: "manual_sign_in", reason: "auth_error", message: authErrorMessage };
  }
  if (input.status === "unauthorized") {
    return { action: "manual_sign_in", reason: "expired" };
  }
  if (!input.hasStorage) {
    return { action: "manual_sign_in", reason: "storage_unavailable" };
  }
  const storeId = storeIdParam(input.search);
  const targetKey = storeId ? `store:${storeId}` : "console:passthrough";
  if (input.storeRefused?.(targetKey)) {
    return {
      action: "manual_sign_in",
      reason: "store_refused",
      message:
        "Archway Console didn't open this store. Its organization must be the one open in Console, Reviews must be on for it, and you must be an owner or admin.",
    };
  }
  if (!input.canAutoStart(targetKey)) {
    return { action: "manual_sign_in", reason: "cooldown" };
  }
  return { action: "auto_sign_in", targetKey, storeId };
}

export function authorizeUrl(
  oidc: StudioOidcConfig,
  input: {
    readonly redirectUri: string;
    readonly state: string;
    readonly codeChallenge: string;
    readonly storeScope: string | null;
    readonly storeId?: string | null;
  },
): string {
  const url = new URL(oidc.authorizeEndpoint ?? `${oidc.issuer}/oauth/authorize`);
  const scopes = input.storeScope ? `${oidc.scopes} ${input.storeScope}` : oidc.scopes;
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: oidc.clientId,
    redirect_uri: input.redirectUri,
    scope: scopes,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
    ...(input.storeId ? { store_id: input.storeId } : {}),
    ...(oidc.resource
      ? { resource: oidc.resource }
      : oidc.audience
        ? { audience: oidc.audience }
        : {}),
  }).toString();
  return url.href;
}

function readJson<T>(storage: StudioAuthEnv["storage"], key: string): T | null {
  try {
    const raw = safeGetItem(storage, key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function safeReturnTo(path: string, basePath = ""): string {
  const prefix = basePath.replace(/\/+$/, "");
  const fallback = prefix || "/";
  const callbackPath = `${prefix}${AUTH_CALLBACK_PATH}`;
  return path.startsWith("/") &&
    !path.startsWith("//") &&
    !path.startsWith(AUTH_CALLBACK_PATH) &&
    !path.startsWith(callbackPath)
    ? path
    : fallback;
}

export function createStudioAuth(
  oidc: StudioOidcConfig | null,
  env: StudioAuthEnv,
  basePath = "",
): StudioAuth {
  const prefix = basePath.replace(/\/+$/, "");
  const callbackPath = `${prefix}${AUTH_CALLBACK_PATH}`;
  const listeners = new Set<() => void>();
  let unauthorized = false;
  const emit = () => {
    for (const listener of listeners) listener();
  };

  function readStoredToken(): StoredToken | null {
    const stored = readJson<StoredToken>(env.storage, TOKEN_KEY);
    if (
      !stored ||
      typeof stored.accessToken !== "string" ||
      typeof stored.expiresAt !== "number" ||
      stored.expiresAt - EXPIRY_SKEW_MS <= env.now()
    )
      return null;
    return stored;
  }

  function getAccessToken(): string | null {
    return readStoredToken()?.accessToken ?? null;
  }

  function getOperatorName(): string | null {
    const stored = readStoredToken();
    if (!stored) return null;
    const fromJwt = extractOidcDisplayName(readJwtDisplayClaims(stored.accessToken));
    if (fromJwt) return fromJwt;
    return displayString(stored.operatorName);
  }

  function getStoreId(): string | null {
    return extractJwtStoreId(getAccessToken());
  }

  function clear(): void {
    safeRemoveItem(env.storage, TOKEN_KEY);
  }

  async function beginSignIn(
    autoTargetKey?: string,
  ): Promise<"redirected" | "framed" | "unavailable"> {
    if (!oidc) return "unavailable";
    // Identity providers refuse to render in frames, and a framed redirect would strand the user.
    if (!env.isTopLevel()) return "framed";
    if (!env.storage) throw new StorageUnavailableError();
    clearSignedOut(env.storage);
    if (autoTargetKey) {
      if (!markAutoStartSignIn(env.storage, autoTargetKey, env.now())) {
        throw new StorageUnavailableError();
      }
    } else {
      clearAutoStartSignIn(env.storage);
    }
    const { codeVerifier, codeChallenge } = await createPkcePair(env.crypto);
    const state = randomToken(env.crypto, 16);
    const cleanTarget = stripAuthParams(
      env.location.pathname,
      env.location.search,
      env.location.hash,
    );
    const pending: PendingSignIn = {
      state,
      codeVerifier,
      returnTo: safeReturnTo(cleanTarget, prefix),
    };
    if (!safeSetItem(env.storage, PENDING_KEY, JSON.stringify(pending)))
      throw new StorageUnavailableError();
    const namedStoreId = oidc.resource ? storeIdParam(env.location.search) : null;
    env.location.assign(
      authorizeUrl(oidc, {
        redirectUri: env.location.origin + callbackPath,
        state,
        codeChallenge,
        storeScope: oidc.resource ? null : storeScopeHint(env.location.search),
        ...(namedStoreId ? { storeId: namedStoreId } : {}),
      }),
    );
    return "redirected";
  }

  return {
    oidc,
    status() {
      if (unauthorized) return "unauthorized";
      return getAccessToken() ? "signed-in" : "signed-out";
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getAccessToken,
    getOperatorName,
    getStoreId,
    planAutoSignIn(options = {}) {
      return planSilentSignIn({
        search: env.location.search,
        status: unauthorized ? "unauthorized" : getAccessToken() ? "signed-in" : "signed-out",
        isTopLevel: env.isTopLevel(),
        hasStorage: env.storage !== null,
        signedOutMarker: isSignedOutMarker(env.storage),
        signInFailed: options.signInFailed === true,
        canAutoStart: (targetKey) => canAutoStartSignIn(env.storage, targetKey, env.now()),
        storeRefused: (targetKey) =>
          activeGuard(env.storage, targetKey, env.now())?.refused === true,
      });
    },
    async startAutoSignIn(targetKey) {
      return beginSignIn(targetKey);
    },
    markUnauthorized() {
      clear();
      if (unauthorized) return;
      unauthorized = true;
      emit();
    },
    async signIn() {
      return beginSignIn();
    },
    async completeSignIn() {
      const pending = readJson<PendingSignIn>(env.storage, PENDING_KEY);
      safeRemoveItem(env.storage, PENDING_KEY);
      const params = new URLSearchParams(env.location.search);
      const code = params.get("code");
      const returnTo = safeReturnTo(pending?.returnTo ?? (prefix || "/"), prefix);
      if (!oidc || !pending || !code || params.get("state") !== pending.state)
        return { ok: false, returnTo };
      const response = await env
        .fetchImpl(`${env.location.origin}${prefix}/api/auth/token`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            code,
            codeVerifier: pending.codeVerifier,
            redirectUri: env.location.origin + callbackPath,
          }),
          credentials: "same-origin",
          redirect: "error",
        })
        .catch(() => null);
      const body = response?.ok
        ? ((await response.json().catch(() => null)) as Record<string, unknown> | null)
        : null;
      const accessToken = body?.accessToken;
      const expiresIn = body?.expiresIn;
      const operatorName = displayString(body?.operatorName);
      if (typeof accessToken !== "string" || typeof expiresIn !== "number")
        return { ok: false, returnTo };
      const stored: StoredToken = {
        accessToken,
        expiresAt: env.now() + expiresIn * 1000,
        ...(operatorName ? { operatorName } : {}),
      };
      // A token that cannot be kept would loop the user through sign-in, so report failure.
      if (!safeSetItem(env.storage, TOKEN_KEY, JSON.stringify(stored)))
        return { ok: false, returnTo };
      const askedFor = storeIdParam(new URL(returnTo, env.location.origin).search);
      if (isOtherStore(oidc, askedFor, extractJwtStoreId(accessToken))) {
        // Remembered, or Studio and Console would send the person back and forth without an end.
        const guard: LaunchGuard = { key: `store:${askedFor}`, at: env.now(), refused: true };
        safeSetItem(env.storage, LAUNCH_GUARD_KEY, JSON.stringify(guard));
      } else clearAutoStartSignIn(env.storage);
      clearSignedOut(env.storage);
      unauthorized = false;
      emit();
      return { ok: true, returnTo };
    },
    signOut() {
      clear();
      safeRemoveItem(env.storage, PENDING_KEY);
      clearAutoStartSignIn(env.storage);
      markSignedOut(env.storage);
      env.replaceUrl?.(withSignedOutParam(env.location.pathname, env.location.search));
      unauthorized = false;
      emit();
    },
  };
}

export type LocalSignInResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** `api_secret_mismatch`: the password was right, but the API refuses Studio's signature. */
      readonly reason: "wrong_password" | "api_secret_mismatch" | "unavailable";
    }
  | { readonly ok: false; readonly reason: "rate_limited"; readonly retryAfterSec: number };

/**
 * The built-in admin password sign-in. The session is an HttpOnly cookie the browser holds, so this
 * only tracks whether the server said it is valid.
 */
export interface LocalStudioAuth extends StudioAuth {
  signInWithPassword(password: string): Promise<LocalSignInResult>;
}

export function isLocalAuth(auth: StudioAuth | null | undefined): auth is LocalStudioAuth {
  return auth != null && "signInWithPassword" in auth;
}

export function createLocalStudioAuth(options: {
  readonly signedIn: boolean;
  readonly origin: string;
  readonly basePath: string;
  readonly fetchImpl: typeof fetch;
}): LocalStudioAuth {
  const prefix = `${options.origin}${options.basePath.replace(/\/+$/, "")}/api/auth/local`;
  const listeners = new Set<() => void>();
  let state: StudioAuthStatus = options.signedIn ? "signed-in" : "signed-out";
  const set = (next: StudioAuthStatus) => {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener();
  };
  const post = (path: string, body?: string) =>
    options
      .fetchImpl(`${prefix}${path}`, {
        method: "POST",
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
        credentials: "same-origin",
        redirect: "error",
      })
      .catch(() => null);
  return {
    oidc: null,
    status: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getAccessToken: () => null,
    markUnauthorized: () => set("unauthorized"),
    signIn: async () => "unavailable",
    completeSignIn: async () => ({ ok: false, returnTo: options.basePath || "/" }),
    signOut() {
      void post("/logout").then(() => set("signed-out"));
    },
    async signInWithPassword(password) {
      const response = await post("/login", JSON.stringify({ password }));
      if (response?.ok) {
        set("signed-in");
        return { ok: true };
      }
      if (response?.status === 401) return { ok: false, reason: "wrong_password" };
      const failure = await response
        ?.clone()
        .json()
        .catch(() => null);
      if ((failure as { error?: unknown } | null)?.error === "api_secret_mismatch")
        return { ok: false, reason: "api_secret_mismatch" };
      if (response?.status === 429) {
        const retryAfterSec = Number(response.headers.get("retry-after"));
        return {
          ok: false,
          reason: "rate_limited",
          retryAfterSec: Number.isInteger(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec : 60,
        };
      }
      return { ok: false, reason: "unavailable" };
    },
  };
}

export function browserAuthEnv(): StudioAuthEnv {
  return {
    storage: safeSessionStorage(),
    location: window.location,
    isTopLevel: () => {
      try {
        return window.self === window.top;
      } catch {
        return false;
      }
    },
    crypto: window.crypto,
    fetchImpl: (input, init) => fetch(input, init),
    now: () => Date.now(),
    replaceUrl: (url) => {
      try {
        window.history.replaceState(null, "", url);
      } catch {
        // Ignore history restrictions in sandboxed environments.
      }
    },
  };
}
