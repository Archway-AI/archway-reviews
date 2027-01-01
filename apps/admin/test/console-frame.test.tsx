// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioAuth } from "../src/studio/auth.ts";
import { useConsoleFrame } from "../src/studio/console-frame.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { STUDIO_ROUTE_IDS } from "../src/studio/routes.ts";
import { parseStudioSession, type StudioSession } from "../src/studio/session.ts";
import { StudioApp, type StudioViews } from "../src/studio/StudioApp.tsx";
import { Page, PageHeader } from "../src/studio/ui.tsx";
import { CONSOLE_URL, FRAME_ANSWER } from "./console-frame-fixture.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounts = 0;
const Stub = () => {
  useEffect(() => void (mounts += 1), []);
  return (
    <Page>
      <PageHeader title="Reviews" description="Moderate what shoppers wrote." />
      <p data-stub-view="">page</p>
    </Page>
  );
};
const views = Object.fromEntries(
  STUDIO_ROUTE_IDS.map((route) => [route, Stub]),
) as unknown as StudioViews;

const live = (overrides: Partial<StudioSession> = {}): StudioSession => ({
  ...parseStudioSession({ mode: "live", consoleUrl: CONSOLE_URL }),
  ...overrides,
});

function signedIn(): StudioAuth {
  return {
    oidc: { issuer: CONSOLE_URL, clientId: "reviews", audience: "reviews", scopes: "openid" },
    status: () => "signed-in",
    subscribe: () => () => {},
    getAccessToken: () => "person-token",
    markUnauthorized: vi.fn(),
    signIn: async () => "redirected",
    completeSignIn: async () => ({ ok: true, returnTo: "/" }),
    signOut: vi.fn(),
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  mounts = 0;
  document.documentElement.removeAttribute("data-ds-mode");
  vi.unstubAllGlobals();
});

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

async function open(
  respond: () => Promise<Response>,
  session: StudioSession = live(),
  auth: StudioAuth | null = signedIn(),
) {
  const fetchSpy = vi.fn<typeof fetch>(respond);
  vi.stubGlobal("fetch", fetchSpy);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <StudioApp
        session={session}
        client={createSampleReviewsAdminClient()}
        views={views}
        {...(auth ? { auth } : {})}
        initialLocation={{ route: "reviews", tab: null, focus: false, embedded: false }}
      />,
    ),
  );
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  await settle();
  const frameCalls = () =>
    fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/api/console/frame"));
  return { container, frameCalls, auth };
}

const answer = async () => new Response(JSON.stringify({ frame: FRAME_ANSWER }));

const hrefs = (container: HTMLElement, selector: string) =>
  [...container.querySelectorAll(selector)].map((a) => a.getAttribute("href"));

const button = (label: string) =>
  [
    ...document.querySelectorAll<HTMLElement>(
      "button, [role='option'], [role='menuitem'], [role='menuitemradio']",
    ),
  ].find((node) => node.textContent?.startsWith(label));

/** The account menu opens from the keyboard, which needs no pointer geometry. */
async function openAccount(container: HTMLElement) {
  const trigger = container.querySelector<HTMLElement>("button.aui-frame__person");
  act(
    () =>
      void trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
  );
  await settle();
}

describe("Reviews in the shared menu", () => {
  it("hides the last organization immediately while the next frame loads", async () => {
    let respond!: (result: Response) => void;
    const pending = new Promise<Response>((resolve) => (respond = resolve));
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ frame: FRAME_ANSWER })))
      .mockReturnValueOnce(pending);
    const container = document.createElement("div");
    const root = createRoot(container);
    cleanup = () => act(() => root.unmount());
    function Header({ person }: { person: string }) {
      const frame = useConsoleFrame({ consoleUrl: CONSOLE_URL, token: person, fetchImpl: request });
      return <span>{typeof frame === "object" ? frame.org.name : frame}</span>;
    }

    await act(async () => root.render(<Header person="first" />));
    expect(container.textContent).toBe("Fieldwork Group");
    await act(async () => root.render(<Header person="second" />));
    expect(container.textContent).toBe("loading");
    await act(async () => {
      const frame = {
        ...FRAME_ANSWER,
        org: { ...FRAME_ANSWER.org, id: "other", name: "New team" },
      };
      respond(new Response(JSON.stringify({ frame })));
    });
    expect(container.textContent).toBe("New team");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps the same pages, addresses and current page, and asks with the person's token", async () => {
    const { container, frameCalls } = await open(answer);
    expect(container.querySelector("[data-rail]")).toBeNull();
    expect(hrefs(container, ".aui-frame__menu a")).toEqual(
      expect.arrayContaining([
        "/",
        "/reviews",
        "/widgets",
        "/collect",
        "/cro",
        "/catalog",
        "/activity",
        "/settings",
      ]),
    );
    expect(hrefs(container, ".aui-frame__menu a[aria-current='page']")).toEqual(["/reviews"]);
    await openAccount(container);
    expect(hrefs(document.body, "a[role='menuitem']")).toEqual([`${CONSOLE_URL}/account`]);
    expect(frameCalls()).toHaveLength(1);
    expect(frameCalls()[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer person-token" });
  });

  it("moves between pages without leaving the app", async () => {
    const { container } = await open(answer);
    const link = container.querySelector<HTMLAnchorElement>(".aui-frame__menu a[href='/widgets']");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => void link?.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(hrefs(container, ".aui-frame__menu a[aria-current='page']")).toEqual(["/widgets"]);
    expect(container.querySelector("[data-route='widgets']")).not.toBeNull();
  });

  it("keeps one sample badge beside the title after navigation", async () => {
    const { container } = await open(answer, live({ mode: "sample", consoleUrl: null }), null);
    const badge = () => container.querySelectorAll("h1 + [data-workspace-mode=sample]");
    expect(badge()).toHaveLength(1);
    act(() =>
      container.querySelector<HTMLAnchorElement>(".aui-frame__menu a[href='/widgets']")?.click(),
    );
    await settle();
    expect(container.querySelector("h1")?.textContent).toBe("Widgets");
    expect(badge()).toHaveLength(1);
  });
  it("jumps from the header's search and signs out from the account menu", async () => {
    const { container, auth } = await open(answer);
    expect(container.querySelector(".aui-frame__actions")).toBeNull();
    act(() => button("Search Reviews")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect(button("Edit widgets in focus mode")).toBeDefined();
    act(() => button("Edit widgets in focus mode")?.click());
    await settle();
    expect(container.querySelector("[data-route='widgets']")).not.toBeNull();
    await openAccount(container);
    act(() => button("Dark")?.click());
    await settle();
    expect(document.documentElement.getAttribute("data-ds-mode")).toBe("dark");
    act(() => button("Auto")?.click());
    expect(localStorage.getItem("archway-shell:theme")).toBe("auto");
    act(() => button("Sign out")?.click());
    expect(auth?.signOut).toHaveBeenCalledTimes(1);
  });

  it("draws the frame at once, and Console's answer does not remount the page", async () => {
    let respond!: (response: Response) => void;
    const { container } = await open(() => new Promise<Response>((resolve) => (respond = resolve)));
    const page = container.querySelector("[data-stub-view]");
    expect(container.querySelector(".aui-frame")).not.toBeNull();
    expect(container.querySelector("[data-rail]")).toBeNull();
    expect(container.querySelector(".aui-frame__org .aui-frame-menu__label")?.textContent).toBe(
      "Loading organization",
    );
    /* The store the app itself knows, named before Console has said anything. */
    expect(
      container.querySelector(".aui-frame__store .aui-frame-menu__label")?.textContent,
    ).toContain("fieldworkgoods.myshopify.com");

    await act(async () => respond(await answer()));
    await settle();
    expect(container.querySelector(".aui-frame__org .aui-frame-menu__label")?.textContent).toBe(
      "Fieldwork Group",
    );
    expect(container.querySelector("[data-stub-view]")).toBe(page);
    expect(mounts).toBe(1);
  });

  it("keeps the mounted Overview address and store when Console returns a bare app URL", async () => {
    const store = "6f2c3b1a-1111-4222-8333-944455556666";
    const home = `/studio?store_id=${store}`;
    const previous = window.location.href;
    window.history.replaceState(null, "", `/studio/reviews?store_id=${store}&tab=published`);
    try {
      let respond!: (response: Response) => void;
      const { container } = await open(
        () => new Promise<Response>((resolve) => (respond = resolve)),
        live({ basePath: "/studio" }),
        { ...signedIn(), getStoreId: () => store },
      );
      const checkHome = () => {
        expect(hrefs(container, '[data-part="apps"] a')).toContain(home);
        expect(hrefs(container, ".aui-frame__menu a")).toContain(home);
      };
      checkHome();
      const frame = {
        ...FRAME_ANSWER,
        stores: [{ ...FRAME_ANSWER.stores[0], id: store }],
        apps: [{ ...FRAME_ANSWER.apps[0], name: "Store reviews", storeIds: [store] }],
      };
      await act(async () => respond(new Response(JSON.stringify({ frame }))));
      await settle();
      expect(container.querySelector('[data-part="apps"] a')?.textContent).toContain(
        "Store reviews",
      );
      checkHome();
    } finally {
      window.history.replaceState(null, "", previous);
    }
  });

  it("names each page once and leaves its padding to the frame", async () => {
    const { container } = await open(answer);
    expect([...container.querySelectorAll("h1")].map((h1) => h1.textContent)).toEqual(["Reviews"]);
    expect(container.querySelector("[data-route] p")?.textContent).toBe(
      "Moderate what shoppers wrote.",
    );
    expect(container.querySelector("[data-route] > div")?.className).not.toContain("p-4");
  });

  it.each([
    ["has nothing to say", async () => new Response(JSON.stringify({ frame: null }))],
    ["is missing the route", async () => new Response("{}", { status: 404 })],
    ["fails", async () => Promise.reject(new Error("down"))],
  ])("keeps one frame, without Console's parts, when the server %s", async (_name, respond) => {
    const peerApps = [
      { id: "campaigns", label: "Campaigns", href: "https://campaigns.example.test" } as const,
    ];
    const { container, frameCalls } = await open(respond, live({ peerApps }));
    expect(frameCalls()).toHaveLength(1);
    expect(container.querySelector(".aui-frame")).not.toBeNull();
    expect(container.querySelector("[data-rail]")).toBeNull();
    expect(container.querySelector(".aui-frame__org .aui-frame-menu__label")?.textContent).toBe(
      "Organization unavailable",
    );
    expect(container.querySelector("[data-stub-view]")).not.toBeNull();
    await openAccount(container);
    expect(button("Sign out")).toBeDefined();
    expect(button("My settings")).toBeUndefined();
    // Console and the other apps stay within reach while Console does not answer.
    expect(hrefs(document.body, "a[role='menuitem']")).toEqual([`${CONSOLE_URL}/`]);
    expect(hrefs(container, ".aui-frame__menu a")).toContain("https://campaigns.example.test");
  });

  it("links to Console's own pages when its address was given with a path", async () => {
    const { container } = await open(answer, live({ consoleUrl: `${CONSOLE_URL}/org?x=1` }));
    await openAccount(container);
    expect(hrefs(document.body, "a[role='menuitem']")).toEqual([`${CONSOLE_URL}/account`]);
  });

  it.each([
    ["in its own window", live({ shadowMode: true })],
    ["in another product", live({ embedded: true, shadowMode: true })],
    ["in Shopify", live({ embedded: true, shopifyEmbedded: true, shadowMode: true })],
  ])("shows one Shadow warning and no Live store badge %s", async (_name, session) => {
    const { container } = await open(answer, session);
    expect(container.querySelector('[data-workspace-mode="live"]')).toBeNull();
    expect(container.querySelectorAll("[data-shadow-badge]")).toHaveLength(1);
    expect(container.querySelector("[data-shadow-banner]")?.textContent).toContain(
      "Before testing, confirm with your admin that customer emails and storefront changes are blocked.",
    );
  });

  it.each([
    ["inside another product's frame", live({ embedded: true })],
    ["inside Shopify", live({ embedded: true, shopifyEmbedded: true })],
  ])("leaves the menu to the host %s", async (_name, session) => {
    const { container, frameCalls } = await open(answer, session);
    expect(frameCalls()).toHaveLength(0);
    expect(container.querySelector(".aui-frame")).toBeNull();
    expect(container.querySelector('[data-workspace-mode="live"]')).toBeNull();
    expect(container.textContent).not.toContain("Live store");
    expect(container.querySelector("[data-shadow-banner]")).toBeNull();
    expect(container.querySelector("[data-stub-view]")).not.toBeNull();
  });

  it.each([
    ["without Console", live({ consoleUrl: null }), signedIn(), true],
    ["when a gateway signs people in", live(), null, false],
    ["with sample data", live({ mode: "sample", consoleUrl: null }), null, false],
  ])("draws the same menu by itself %s", async (_name, session, auth, canSignOut) => {
    const { container, frameCalls } = await open(answer, session, auth);
    expect(frameCalls()).toHaveLength(0);
    expect(hrefs(container, ".aui-frame__menu a[aria-current='page']")).toEqual(["/reviews"]);
    expect(
      container.querySelector(".aui-frame__org .aui-frame-menu__label")?.textContent,
    ).toBeTruthy();
    expect(container.querySelector(".aui-frame__org button")).toBeNull();
    expect(container.querySelector("[data-workspace-mode='sample']") !== null).toBe(
      session.mode === "sample",
    );
    await openAccount(container);
    expect(button("Dark")).toBeDefined();
    expect(button("Sign out") !== undefined).toBe(canSignOut);
  });
});
