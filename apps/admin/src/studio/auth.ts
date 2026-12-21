import type { StudioOidcConfig } from "./session.ts";

/**
 * Archway Console sign-in for standalone live Studio: OAuth 2.1 Authorization Code with PKCE (S256).
 * The access token lives in sessionStorage for this tab only, never localStorage.
 */

export const AUTH_CALLBACK_PATH = "/auth/callback";
const TOKEN_KEY = "archway-reviews-studio:access-token";
const PENDING_KEY = "archway-reviews-studio:pending-sign-in";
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

export interface StudioAuth {
  readonly oidc: StudioOidcConfig | null;
  status(): StudioAuthStatus;
  subscribe(listener: () => void): () => void;
  getAccessToken(): string | null;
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
}

interface StoredToken {
  readonly accessToken: string;
  readonly expiresAt: number;
}

interface PendingSignIn {
  readonly state: string;
  readonly codeVerifier: string;
  readonly returnTo: string;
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
  const storeId = new URLSearchParams(search).get("store_id");
  return storeId && UUID.test(storeId) ? `store:${storeId.toLowerCase()}` : null;
}

export function authorizeUrl(
  oidc: StudioOidcConfig,
  input: {
    readonly redirectUri: string;
    readonly state: string;
    readonly codeChallenge: string;
    readonly storeScope: string | null;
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

  function getAccessToken(): string | null {
    const stored = readJson<StoredToken>(env.storage, TOKEN_KEY);
    if (
      !stored ||
      typeof stored.accessToken !== "string" ||
      typeof stored.expiresAt !== "number" ||
      stored.expiresAt - EXPIRY_SKEW_MS <= env.now()
    )
      return null;
    return stored.accessToken;
  }

  function clear(): void {
    safeRemoveItem(env.storage, TOKEN_KEY);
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
    markUnauthorized() {
      clear();
      if (unauthorized) return;
      unauthorized = true;
      emit();
    },
    async signIn() {
      if (!oidc) return "unavailable";
      // Identity providers refuse to render in frames, and a framed redirect would strand the user.
      if (!env.isTopLevel()) return "framed";
      if (!env.storage) throw new StorageUnavailableError();
      const { codeVerifier, codeChallenge } = await createPkcePair(env.crypto);
      const state = randomToken(env.crypto, 16);
      const pending: PendingSignIn = {
        state,
        codeVerifier,
        returnTo: safeReturnTo(
          env.location.pathname + env.location.search + env.location.hash,
          prefix,
        ),
      };
      if (!safeSetItem(env.storage, PENDING_KEY, JSON.stringify(pending)))
        throw new StorageUnavailableError();
      env.location.assign(
        authorizeUrl(oidc, {
          redirectUri: env.location.origin + callbackPath,
          state,
          codeChallenge,
          storeScope: oidc.resource ? null : storeScopeHint(env.location.search),
        }),
      );
      return "redirected";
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
      if (typeof accessToken !== "string" || typeof expiresIn !== "number")
        return { ok: false, returnTo };
      const stored: StoredToken = { accessToken, expiresAt: env.now() + expiresIn * 1000 };
      // A token that cannot be kept would loop the user through sign-in, so report failure.
      if (!safeSetItem(env.storage, TOKEN_KEY, JSON.stringify(stored)))
        return { ok: false, returnTo };
      unauthorized = false;
      emit();
      return { ok: true, returnTo };
    },
    signOut() {
      clear();
      safeRemoveItem(env.storage, PENDING_KEY);
      unauthorized = false;
      emit();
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
  };
}
