import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { STUDIO_ROUTE_IDS, type StudioRouteId } from "../src/studio/routes.ts";
import { buildStudioSession, type StudioEnv } from "../src/studio/server.ts";
import { parseStudioSession, type StudioSession } from "../src/studio/session.ts";
import { StudioApp } from "../src/studio/StudioApp.tsx";
import { ApplyApproval, Page, useStoreTime } from "../src/studio/ui.tsx";

const SHOP = "made-up-shop.myshopify.com";
const LIVE: StudioEnv = { REVIEWS_API_URL: "https://api.example.test", SHOPIFY_API_KEY: "key" };
const FRAMES = {
  standalone: "",
  shopify: `?shop=${SHOP}&host=YWRtaW4uc2hvcGlmeS5jb20`,
};
const SENTENCE = "Times are shown in your time zone.";

function TimedPage() {
  const formatTime = useStoreTime(true);
  return (
    <Page>
      <time>{formatTime("2026-12-24T23:35:00Z")}</time>
      <ApplyApproval summary="Apply" onApprove={() => undefined} />
    </Page>
  );
}

const views = {} as Record<StudioRouteId, ComponentType>;
for (const id of STUDIO_ROUTE_IDS) views[id] = TimedPage;

/** The session as the browser reads it: built by the server, sent as JSON, parsed again. */
function browserSession(env: StudioEnv, query: string): StudioSession {
  const built = buildStudioSession(new URL(`https://studio.example.test/${query}`), env);
  return parseStudioSession(JSON.parse(JSON.stringify(built)));
}

function screen(session: StudioSession, route: StudioRouteId = "reviews") {
  const html = renderToStaticMarkup(
    createElement(StudioApp, {
      session,
      views,
      client: {} as ReviewsAdminClient,
      initialLocation: { route, tab: null, focus: false, embedded: false },
    }),
  ).replace(/\s/g, " ");
  return {
    time: /<time>(.*?)<\/time>/.exec(html)?.[1],
    zoneField: /data-apply-timezone=""[^>]*>(.*?)</.exec(html)?.[1],
    sentences: html.split(SENTENCE).length - 1,
  };
}

describe("times in the Studio", () => {
  beforeEach(() => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 26));
    return () => clock.mockRestore();
  });

  beforeEach(() => {
    vi.stubEnv("TZ", "Asia/Tokyo");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe.each(Object.entries(FRAMES))("%s", (_frame, query) => {
    it.each([
      ["no setting", {}],
      ["a setting that is not a zone", { REVIEWS_STORE_TIMEZONE: "Central Time" }],
    ])("uses the viewer's zone and says so once with %s", (_case, env) => {
      const shown = screen(browserSession({ ...LIVE, ...env }, query));
      expect(shown.time).toBe("25 Dec, 08:35");
      expect(shown.sentences).toBe(1);
      expect(shown.zoneField).toBe("Not known");
    });

    it.each([
      ["America/Chicago", "24 Dec, 17:35"],
      ["UTC", "24 Dec, 23:35"],
    ])("keeps a set store zone of %s", (zone, time) => {
      const shown = screen(browserSession({ ...LIVE, REVIEWS_STORE_TIMEZONE: zone }, query));
      expect(shown.time).toBe(time);
      expect(shown.sentences).toBe(0);
      expect(shown.zoneField).toBe(zone);
    });
  });

  it("keeps the shop's identity in Shopify when its zone is not known", () => {
    const session = browserSession(LIVE, FRAMES.shopify);
    expect(session).toMatchObject({ storeName: SHOP, storeDomain: SHOP });
  });

  it("keeps the shop's identity when this browser does not know the store's zone", () => {
    const session = parseStudioSession({
      ...browserSession(LIVE, FRAMES.shopify),
      timezone: "Nowhere/Newly_Named",
    });
    expect(session).toMatchObject({ storeName: SHOP, storeDomain: SHOP, timezone: null });
  });

  it("says nothing about time zones on a page without times", () => {
    expect(screen(browserSession(LIVE, ""), "widgets").sentences).toBe(0);
  });
});
