// @vitest-environment happy-dom
// Console opens Studio with `?store_id=`. A tab that is signed in for another store must never show
// that other store under this address.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStudioAuth, type StudioAuthEnv } from "../src/studio/auth.ts";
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
const tokenFor = (store: string) =>
  `${segment({ alg: "RS256" })}.${segment({ sub: "usr_1", name: "Maya Wu", store_id: store })}.sig`;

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
function tab() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  let granted = STORE_A;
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
    return createStudioAuth(OIDC, env);
  }

  async function open(address: string, failed: { message: string } | null = null) {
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
          session={{ ...sampleStudioSession(), mode: "live", oidc: OIDC, consoleUrl: CONSOLE }}
          client={createSampleReviewsAdminClient()}
          views={VIEWS}
          auth={auth()}
          signInFailed={failed !== null}
          signInErrorMessage={failed?.message ?? null}
        />,
      ),
    );
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 25)));
    return host;
  }

  async function comeBack(answer: { store: string } | { error: string }) {
    const state = sentTo!.searchParams.get("state")!;
    if ("store" in answer) granted = answer.store;
    const query = "store" in answer ? { code: "code", state } : { error: answer.error, state };
    window.history.replaceState(null, "", `/auth/callback?${new URLSearchParams(query)}`);
    const { ok, returnTo } = await auth().completeSignIn();
    if (ok) return open(returnTo);
    return open(`${returnTo}&error=access_denied`, { message: "Access was denied." });
  }

  return {
    open,
    comeBack,
    askedFor: () => sentTo?.searchParams.get("store_id") ?? null,
    async signedInFor(store: string) {
      await open(`/reviews?store_id=${store}`);
      await comeBack({ store });
    },
  };
}

describe("Console opens Studio for another store than the tab is signed in for", () => {
  it("asks for that store and shows nothing of the old one meanwhile", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);

    const page = await browser.open(`/reviews?store_id=${STORE_B}`);

    expect(browser.askedFor()).toBe(STORE_B);
    expect(page.querySelector("[data-view]")).toBeNull();
    expect(page.textContent).toContain("Connecting to Archway Console");
    expect(
      (await browser.comeBack({ store: STORE_B })).querySelector("[data-view]"),
    ).not.toBeNull();
  });

  it("says so when Console refuses that store, and leads to the other stores", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);
    await browser.open(`/reviews?store_id=${STORE_B}`);

    const page = await browser.comeBack({ error: "access_denied" });

    expect(page.querySelector("[data-view]")).toBeNull();
    expect(page.querySelector("[role=alert]")?.textContent).toContain("Access was denied.");
    expect(page.querySelector(`a[href="${CONSOLE}/stores"]`)?.textContent).toBe(
      "Choose another store",
    );
  });

  it("stops after one try when Console answers with another store", async () => {
    const browser = tab();
    await browser.signedInFor(STORE_A);
    await browser.open(`/reviews?store_id=${STORE_B}`);

    const page = await browser.comeBack({ store: STORE_A });

    expect(browser.askedFor()).toBeNull();
    expect(page.querySelector("[data-view]")).toBeNull();
    expect(page.querySelector("[data-sign-in]")).not.toBeNull();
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
