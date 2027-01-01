// @vitest-environment happy-dom
// Console opens Studio with `?store_id=`. A tab that is signed in for another store must never show
// that other store under this address.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStudioAuth, isOtherStore, type StudioAuthEnv } from "../src/studio/auth.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession, type StudioOidcConfig } from "../src/studio/session.ts";
import { StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONSOLE = "https://console.example.test";
const RESOURCE = "https://api.reviews.example.test";
const STORE_A = "6f2c3b1a-1111-4222-8333-944455556666";
const STORE_B = "7a3d4c2b-2222-4333-9444-a55566667777";
const OIDC: StudioOidcConfig = {
  issuer: CONSOLE,
  clientId: "archway-reviews-client",
  audience: RESOURCE,
  scopes: "profile",
  authorizeEndpoint: `${CONSOLE}/api/auth/oauth2/authorize`,
  resource: RESOURCE,
};

const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** Console answers for a store that it does not open with a token without a store. */
const tokenFor = (store: string | null) =>
  `${segment({ alg: "RS256" })}.${segment({ sub: "usr_1", name: "Maya Wu", ...(store ? { store_id: store } : {}) })}.sig`;

function View() {
  return <p data-view="">Reviews of the signed-in store</p>;
}
const VIEWS = new Proxy({}, { get: () => View }) as StudioViews;

let unmount = () => {};
beforeEach(() => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
});
afterEach(() => {
  unmount();
  unmount = () => {};
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

/** One browser tab. `open` loads an address, `comeBack` returns from Console. */
function tab(oidc: typeof OIDC | Omit<typeof OIDC, "resource"> = OIDC) {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  let granted: string | null = STORE_A;
  let sentTo: URL | null = null;

  function auth() {
    const env: StudioAuthEnv = {
      storage,
      location: {
        origin: window.location.origin,
        pathname: window.location.pathname,
        search: window.location.search,
        hash: "",
        assign: (url: string | URL) => void (sentTo = new URL(url)),
      },
      isTopLevel: () => true,
      crypto: globalThis.crypto,
      fetchImpl: vi.fn<typeof fetch>(async () =>
        Response.json({ accessToken: tokenFor(granted), expiresIn: 600 }),
      ),
      now: () => 2_000_000,
    };
    return createStudioAuth(oidc, env);
  }

  async function open(address: string) {
    unmount();
    sentTo = null;
    window.history.replaceState(null, "", address);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    unmount = () => {
      act(() => root.unmount());
      host.remove();
    };
    act(() =>
      root.render(
        <StudioApp
          session={{
            ...sampleStudioSession(),
            mode: "live",
            oidc,
            consoleUrl: CONSOLE,
            embedded: address.includes("embedded=1"),
          }}
          client={createSampleReviewsAdminClient()}
          views={VIEWS}
          auth={auth()}
        />,
      ),
    );
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
    return host;
  }

  async function comeBack(store: string | null) {
    granted = store;
    const query = new URLSearchParams({ code: "code", state: sentTo!.searchParams.get("state")! });
    window.history.replaceState(null, "", `/auth/callback?${query}`);
    const { returnTo } = await auth().completeSignIn();
    return open(returnTo);
  }

  return {
    open,
    comeBack,
    askedFor: () => sentTo?.searchParams.get("store_id") ?? null,
    async signedInFor(store: string) {
      await open(`/reviews?store_id=${store}`);
      await comeBack(store);
    },
  };
}

describe("Console opens Studio for another store than the tab is signed in for", () => {
  it.each(["", "&store_id=unknown", `&store_id=${STORE_A}&store_id=${STORE_B}`])(
    "asks for a store instead of adopting the last one on an incomplete organization link (%s)",
    async (suffix) => {
      const browser = tab();
      await browser.signedInFor(STORE_A);
      const page = await browser.open(`/reviews?org_id=another${suffix}`);
      expect(
        page.querySelector("[data-view], [data-sign-in], [data-sign-in-redirecting]"),
      ).toBeNull();
      expect(page.querySelector(`a[href="${CONSOLE}/stores"]`)?.textContent).toBe(
        "Choose a store in Console",
      );
    },
  );

  it("opens a complete Console link for the current store without an extra prompt", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);
    const page = await browser.open(`/reviews?org_id=current&store_id=${STORE_A}`);
    expect(page.querySelector("[data-view]")).not.toBeNull();
    expect(page.querySelector("[data-auth-screen]")).toBeNull();
    expect(browser.askedFor()).toBeNull();
  });

  it("asks for that store and shows nothing of the old one meanwhile", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);

    const page = await browser.open(`/reviews?store_id=${STORE_B}`);

    expect(browser.askedFor()).toBe(STORE_B);
    expect(page.querySelector("[data-view]")).toBeNull();
    expect(page.querySelector("[role=status]")?.textContent).toBe("Opening Reviews…");
    expect(page.querySelector("button, form, [data-auth-screen]")).toBeNull();
    expect((await browser.comeBack(STORE_B)).querySelector("[data-view]")).not.toBeNull();
  });

  it.each([
    ["without a store", null],
    ["for another store", STORE_A],
  ])(
    "says that Console did not open it when the answer is %s, and asks only once",
    async (_, answer) => {
      const browser = tab();
      await browser.signedInFor(STORE_A);
      await browser.open(`/reviews?store_id=${STORE_B}`);

      const page = await browser.comeBack(answer);

      expect(browser.askedFor()).toBeNull();
      expect(page.querySelector("[data-view]")).toBeNull();
      expect(page.querySelector("[role=alert]")?.textContent).toContain(
        "Console didn't open this store",
      );
      expect(page.querySelector(`a[href="${CONSOLE}/stores"]`)?.textContent).toBe(
        "Choose another store",
      );
      // The way back to the first store is open at once.
      await browser.open(`/reviews?store_id=${STORE_A}`);
      if (answer === null) {
        expect(browser.askedFor()).toBe(STORE_A);
        await browser.comeBack(STORE_A);
      }
      expect(document.querySelector("[data-view]")).not.toBeNull();
    },
  );

  it("does not blame the store when somebody comes back before Console answered", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);
    await browser.open(`/reviews?store_id=${STORE_B}`);

    const page = await browser.open(`/reviews?store_id=${STORE_B}`);

    expect(page.querySelector("[data-view]")).toBeNull();
    expect(page.querySelector("[role=alert]")).toBeNull();
    expect(page.querySelector("[data-sign-in]")).not.toBeNull();
  });

  it.each(["", "&embedded=1"])(
    "keeps the store in the links of the menu, so a new tab opens the same one (%s)",
    async (embedded) => {
      const browser = tab();
      await browser.signedInFor(STORE_A);

      const page = await browser.open(`/reviews?store_id=${STORE_A}${embedded}`);

      const links = [...page.querySelectorAll<HTMLAnchorElement>("nav a")].map((a) => a.href);
      expect(page.querySelector("[data-embedded-nav]") !== null).toBe(embedded !== "");
      expect(links.length).toBeGreaterThan(5);
      for (const link of links)
        expect(new URL(link).searchParams.get("store_id"), link).toBe(STORE_A);
    },
  );

  it("offers Console's stores only where Console does the sign-in", async () => {
    const { resource: _, ...other } = OIDC;
    const browser = tab(other);
    await browser.signedInFor(STORE_A);
    await browser.open(`/reviews?store_id=${STORE_B}`);

    const page = await browser.comeBack(STORE_A);

    expect(page.querySelector("[data-sign-in]")).not.toBeNull();
    expect(page.textContent).not.toContain("Choose another store");
  });

  it("loads again when Back restores a page that was on its way to Console", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);
    await browser.open(`/reviews?store_id=${STORE_B}`);
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(reload).toHaveBeenCalledOnce();
    reload.mockRestore();
  });

  it("does not expect a store from a provider that never names one", () => {
    const { resource: _, ...other } = OIDC;
    expect(isOtherStore(OIDC, STORE_B, null)).toBe(true);
    expect(isOtherStore(other, STORE_B, null)).toBe(false);
    expect(isOtherStore(other, STORE_B, STORE_A)).toBe(true);
    expect(isOtherStore(OIDC, null, null)).toBe(false);
  });

  it("opens at once when the tab is signed in for that store, or when no store is named", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);

    for (const address of [`/reviews?store_id=${STORE_A}`, "/reviews"]) {
      const page = await browser.open(address);
      expect(browser.askedFor()).toBeNull();
      expect(page.querySelector("[data-view]")).not.toBeNull();
    }
  });
});
