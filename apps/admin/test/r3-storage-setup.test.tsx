import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStudioAuth,
  safeGetItem,
  safeLocalStorage,
  safeRemoveItem,
  safeSessionStorage,
  safeSetItem,
  StorageUnavailableError,
  type StudioAuthEnv,
} from "../src/studio/auth.ts";
import type { StudioOidcConfig } from "../src/studio/session.ts";
import {
  applyConfirmation,
  readConfirmedSteps,
  syncConfirmations,
  type ConfirmationState,
} from "../src/studio/setup.ts";
import { confirmationKey, SignInScreen, STORAGE_BLOCKED_COPY } from "../src/studio/StudioApp.tsx";
import type { TenantBinding } from "../src/studio/runtime.tsx";

const OIDC: StudioOidcConfig = {
  issuer: "https://console.example.test",
  clientId: "reviews-studio",
  scopes: "openid",
  audience: null,
} as StudioOidcConfig;

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

function blockedWindow() {
  const win = {
    get sessionStorage(): Storage {
      throw new DOMException("denied", "SecurityError");
    },
    get localStorage(): Storage {
      throw new DOMException("denied", "SecurityError");
    },
  };
  vi.stubGlobal("window", win);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get(): Storage {
      throw new DOMException("denied", "SecurityError");
    },
  });
  return win;
}

function authEnv(storage: StudioAuthEnv["storage"]): StudioAuthEnv {
  return {
    storage,
    location: {
      origin: "https://studio.test",
      pathname: "/",
      search: "",
      hash: "",
      assign: vi.fn(),
      replace: vi.fn(),
    },
    isTopLevel: () => true,
    crypto: globalThis.crypto,
    fetchImpl: vi.fn() as never,
    now: () => 1_000,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "localStorage");
});

describe("safe storage helpers", () => {
  it("do not throw when the storage getters throw", () => {
    blockedWindow();
    expect(safeSessionStorage()).toBeNull();
    expect(safeLocalStorage()).toBeNull();
    expect(safeGetItem(safeSessionStorage(), "k")).toBeNull();
    expect(safeSetItem(safeSessionStorage(), "k", "v")).toBe(false);
    expect(() => safeRemoveItem(safeSessionStorage(), "k")).not.toThrow();
  });

  it("swallow errors from the storage methods", () => {
    const throwing = {
      getItem: () => {
        throw new Error("x");
      },
      setItem: () => {
        throw new Error("x");
      },
      removeItem: () => {
        throw new Error("x");
      },
    };
    expect(safeGetItem(throwing, "k")).toBeNull();
    expect(safeSetItem(throwing, "k", "v")).toBe(false);
    expect(() => safeRemoveItem(throwing, "k")).not.toThrow();
  });

  it("builds an auth that reports signed-out instead of crashing", async () => {
    blockedWindow();
    const auth = createStudioAuth(OIDC, authEnv(safeSessionStorage()));
    expect(auth.status()).toBe("signed-out");
    expect(auth.getAccessToken()).toBeNull();
    expect(() => auth.signOut()).not.toThrow();
    expect(() => auth.markUnauthorized()).not.toThrow();
    await expect(auth.completeSignIn()).resolves.toMatchObject({ ok: false });
  });
});

describe("beginSignIn with blocked storage", () => {
  it("throws a typed error when storage is null", async () => {
    const env = authEnv(null);
    await expect(createStudioAuth(OIDC, env).signIn()).rejects.toBeInstanceOf(
      StorageUnavailableError,
    );
    expect(env.location.assign).not.toHaveBeenCalled();
  });

  it("throws the typed error when setItem fails and does not redirect", async () => {
    const env = authEnv({
      getItem: () => null,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: () => {},
    });
    await expect(createStudioAuth(OIDC, env).signIn()).rejects.toBeInstanceOf(
      StorageUnavailableError,
    );
    expect(env.location.assign).not.toHaveBeenCalled();
  });

  it("still redirects with working storage", async () => {
    const env = authEnv(new MemoryStorage());
    await expect(createStudioAuth(OIDC, env).signIn()).resolves.toBe("redirected");
  });

  it("renders the sign-in button enabled and without the storage message by default", () => {
    const html = renderToStaticMarkup(
      <SignInScreen auth={createStudioAuth(OIDC, authEnv(null))} />,
    );
    expect(html).not.toContain(STORAGE_BLOCKED_COPY);
    expect(html).not.toMatch(/data-sign-in=""[^>]*disabled/);
  });

  it("uses the exact actionable copy", () => {
    expect(STORAGE_BLOCKED_COPY).toBe(
      "Browser storage is blocked. Allow site storage or open in a regular window to sign in.",
    );
  });
});

function useMemoryLocalStorage() {
  const storage = new MemoryStorage();
  vi.stubGlobal("localStorage", storage);
  return storage;
}

describe("setup confirmations keyed by tenant", () => {
  const empty: ConfirmationState = { key: null, steps: new Set() };

  it("derives the key from the tenant binding, never the store domain", () => {
    const store = { name: "S", domain: "", timezone: "UTC" };
    const bindings: Record<string, TenantBinding> = {
      sample: { state: "sample", store },
      verifying: { state: "verifying", store },
      unverified: { state: "unverified", store, error: new Error("x") },
      verified: { state: "verified", store, tenantId: "t-1" },
      mismatch: { state: "mismatch", store, tenantId: "t-2", expectedDomain: "a.test" },
    };
    expect(confirmationKey(bindings.sample!)).toBe("sample");
    expect(confirmationKey(bindings.verifying!)).toBeNull();
    expect(confirmationKey(bindings.unverified!)).toBeNull();
    expect(confirmationKey(bindings.verified!)).toBe("t-1");
    expect(confirmationKey(bindings.mismatch!)).toBe("t-2");
  });

  it("does not read or persist before the tenant id is known", () => {
    const storage = useMemoryLocalStorage();
    storage.setItem("archway-reviews:setup-confirmed", JSON.stringify({ "": ["app_embed"] }));
    const state = syncConfirmations(empty, null);
    expect(state.steps.size).toBe(0);
    const after = applyConfirmation(state, null, "app_embed", true);
    expect(after).toBe(state);
    expect(storage.getItem("archway-reviews:setup-confirmed")).toBe(
      JSON.stringify({ "": ["app_embed"] }),
    );
  });

  it("stores under the tenant id and switches when the tenant changes", () => {
    const storage = useMemoryLocalStorage();
    let state = syncConfirmations(empty, "t-1");
    state = applyConfirmation(state, "t-1", "app_embed", true);
    expect([...state.steps]).toEqual(["app_embed"]);
    expect(JSON.parse(storage.getItem("archway-reviews:setup-confirmed")!)).toEqual({
      "t-1": ["app_embed"],
    });

    state = syncConfirmations(state, "t-2");
    expect(state.steps.size).toBe(0);
    state = applyConfirmation(state, "t-2", "theme_blocks", true);
    expect(JSON.parse(storage.getItem("archway-reviews:setup-confirmed")!)).toEqual({
      "t-1": ["app_embed"],
      "t-2": ["theme_blocks"],
    });

    state = syncConfirmations(state, "t-1");
    expect([...state.steps]).toEqual(["app_embed"]);
    state = syncConfirmations(state, null);
    expect(state.steps.size).toBe(0);
  });

  it("uses the key sample in sample mode", () => {
    const storage = useMemoryLocalStorage();
    const state = applyConfirmation(
      syncConfirmations(empty, "sample"),
      "sample",
      "app_embed",
      true,
    );
    expect(JSON.parse(storage.getItem("archway-reviews:setup-confirmed")!)).toEqual({
      sample: ["app_embed"],
    });
    expect([...readConfirmedSteps("sample")]).toEqual([...state.steps]);
  });

  it("keeps working in memory when local storage is blocked", () => {
    blockedWindow();
    const state = applyConfirmation(syncConfirmations(empty, "t-1"), "t-1", "app_embed", true);
    expect([...state.steps]).toEqual(["app_embed"]);
    expect(readConfirmedSteps("t-1").size).toBe(0);
  });
});
