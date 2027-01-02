// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { disclosureProblem } from "../../../src/domain/incentive-disclosure.ts";
import { validateIncentiveProgramInput } from "../../../src/domain/incentive-program.ts";
import { samplingDisclosureProblem } from "../../../src/domain/sampling.ts";
import type { AdminIncentiveProgramInput } from "../src/client.ts";
import { buildStudioSession } from "../src/studio/server.ts";
import { parseStudioSession, sampleStudioSession } from "../src/studio/session.ts";
import { IncentiveForm, validateIncentive } from "../src/studio/views/CollectView.tsx";
import {
  INCENTIVE_DISCLOSURE_STYLES,
  incentiveDisclosureText,
  SAMPLING_DISCLOSURE_PRESETS,
} from "../src/studio/views/disclosure-presets.tsx";
import { buildEmbedSnippets, EMBED_FRAMEWORKS } from "../src/studio/views/install.tsx";
import { QuickLinksCard } from "../src/studio/views/QuickLinksCard.tsx";
import { HeadlessEmbedCard } from "../src/studio/views/WidgetsView.tsx";
import { byText, click, mount, runtimeFor, setValue } from "./dom-harness.tsx";
import { setupStatus } from "./setup-fixture.ts";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const SITE = new URL("https://studio.test/");
/** What the browser receives: the server session after a JSON round trip and the client parser. */
const browserSession = (env: Record<string, string>) =>
  parseStudioSession(JSON.parse(JSON.stringify(buildStudioSession(SITE, env))));
const COMPOSE = { REVIEWS_API_URL: "http://api:3000", STUDIO_ALLOW_HTTP_API: "true" };

describe("browser-facing widget API address", () => {
  it("renders the quickstart's local REVIEWS_PUBLIC_API_URL instead of a placeholder", () => {
    const session = browserSession({
      ...COMPOSE,
      REVIEWS_PUBLIC_API_URL: "http://localhost:3000",
    });
    expect(session.mode).toBe("live");
    expect(session.widgetApiUrl).toBe("http://localhost:3000/");
    expect(session.playgroundUrl).toBe("http://localhost:4430/");
    // Checkout and account extensions still need HTTPS, so their address stays unset.
    expect(session.publicApiUrl).toBeNull();
  });

  it("never shows the private Compose hostname to shoppers", () => {
    const session = browserSession(COMPOSE);
    expect(session.widgetApiUrl).toBeNull();
    expect(session.playgroundUrl).toBeNull();
    expect(JSON.stringify(session)).not.toContain("api:3000");
    expect(
      browserSession({ ...COMPOSE, REVIEWS_PUBLIC_API_URL: "http://api:3000" }).widgetApiUrl,
    ).toBeNull();
  });

  it("uses a loopback REVIEWS_API_URL when no public address is set", () => {
    expect(browserSession({ REVIEWS_API_URL: "http://127.0.0.1:3000" }).widgetApiUrl).toBe(
      "http://127.0.0.1:3000/",
    );
  });

  it("prefers the public HTTPS address and an explicit playground", () => {
    const session = browserSession({
      ...COMPOSE,
      REVIEWS_PUBLIC_API_URL: "https://reviews.acme.example/api",
      STUDIO_PLAYGROUND_URL: "https://playground.acme.example/",
    });
    expect(session.widgetApiUrl).toBe("https://reviews.acme.example/api");
    expect(session.publicApiUrl).toBe("https://reviews.acme.example/api");
    expect(session.playgroundUrl).toBe("https://playground.acme.example/");
  });

  it("refuses an address with credentials or a non-loopback plain HTTP host from the client", () => {
    for (const bad of ["http://user:pw@localhost:3000", "http://reviews.acme.example", "ftp://x"])
      expect(parseStudioSession({ widgetApiUrl: bad }).widgetApiUrl, bad).toBeNull();
  });
});

describe("storefront snippets", () => {
  const snippets = buildEmbedSnippets({
    publicKey: "pk_live_123",
    apiUrl: "http://localhost:3000/",
    pageSize: 12,
    theme: "dark",
    locale: "fr",
  });

  it("gives every framework the store's real key and API origin and no legacy loader", () => {
    expect(EMBED_FRAMEWORKS.map((f) => f.id)).toEqual(["html", "react", "next", "liquid"]);
    for (const { id } of EMBED_FRAMEWORKS) {
      expect(snippets[id], id).toContain("pk_live_123");
      expect(snippets[id], id).toContain("http://localhost:3000");
      expect(snippets[id], id).not.toContain("http://localhost:3000/");
      expect(snippets[id], id).not.toContain("hydrateReviewsWidgets");
      expect(snippets[id], id).not.toContain("reviews.example.com");
      expect(snippets[id], id).toContain('page-size="12"');
      expect(snippets[id], id).toContain('theme="dark"');
    }
  });

  it("writes the HTML embed as Web Components with a page config", () => {
    expect(snippets.html).toContain("window.ArchwayReviewsConfig = {");
    expect(snippets.html).toContain('publicKey: "pk_live_123",');
    expect(snippets.html).toContain('apiOrigin: "http://localhost:3000",');
    expect(snippets.html).toContain('<script src="/assets/archway-reviews.js" defer></script>');
    expect(snippets.html).toContain("<archway-star-badge");
    expect(snippets.html).toContain('locale="fr"');
    expect(snippets.html).toContain("></archway-reviews>");
  });

  it("loads the elements only in the browser for React, Hydrogen and Next.js", () => {
    for (const code of [snippets.react, snippets.next]) {
      expect(code).toContain('import type {} from "@archwayai/reviews-widgets/react";');
      expect(code).toContain('void import("@archwayai/reviews-widgets/elements")');
      expect(code).toContain("ArchwayElement.defaults = {");
      expect(code).toContain("<archway-reviews");
      expect(code).toContain("product-id={productId}");
    }
    expect(snippets.next.split("\n")[0]).toBe('"use client";');
    expect(snippets.next).toContain("export default function ProductReviews");
    expect(snippets.react).not.toContain("use client");
  });

  it("writes Liquid that follows the product and the shopper's language", () => {
    expect(snippets.liquid).toContain("Archway Reviews Core app embed");
    expect(snippets.liquid).toContain('product-id="{{ product.id }}"');
    expect(snippets.liquid).toContain('locale="{{ request.locale.iso_code }}"');
    expect(snippets.liquid).not.toContain("<script");
  });

  it("switches frameworks in the Install card and offers the playground", () => {
    const view = mount(
      <HeadlessEmbedCard
        publicKey="pk_live_123"
        apiUrl="http://localhost:3000/"
        playgroundUrl="http://localhost:4430/"
        pageSize={10}
        defaultOpen
      />,
    );
    mounted.push(view);
    const code = () => view.container.querySelector("pre")?.textContent ?? "";
    expect(code()).toContain("window.ArchwayReviewsConfig");
    click(byText(view.container, "button", "Next.js"));
    expect(code().startsWith('"use client";')).toBe(true);
    click(byText(view.container, "button", "Shopify Liquid"));
    expect(code()).toContain("{{ product.id }}");
    const link = byText<HTMLAnchorElement>(view.container, "a", "Open interactive playground");
    const href = new URL(link.href);
    expect(href.origin).toBe("http://localhost:4430");
    expect(href.searchParams.get("api")).toBe("http://localhost:3000");
    expect(href.searchParams.get("pk")).toBe("pk_live_123");
    expect(view.container.querySelector("[data-environment-hint]")).toBeNull();
  });

  it("asks for REVIEWS_PUBLIC_API_URL when no browser address is known", () => {
    const view = mount(
      <HeadlessEmbedCard publicKey="pk_live_123" apiUrl={null} pageSize={10} defaultOpen />,
    );
    mounted.push(view);
    const hint = view.container.querySelector("[data-environment-hint]");
    expect(hint?.textContent).toContain("REVIEWS_PUBLIC_API_URL=http://localhost:3000");
    expect(view.container.textContent).not.toContain("Open interactive playground");
  });
});

const PERCENT: AdminIncentiveProgramInput = {
  enabled: true,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText:
    "Reviewer received a thank-you coupon after submitting an honest review (equal reward for all ratings).",
};

const standard = (rewardType: AdminIncentiveProgramInput["rewardType"]) =>
  incentiveDisclosureText("standard", { rewardType, rewardValue: 10, currencyCode: null });

describe("incentive disclosure presets", () => {
  it("passes the API copy checks for every style, reward and value", () => {
    const rewards: Pick<
      AdminIncentiveProgramInput,
      "rewardType" | "rewardValue" | "currencyCode"
    >[] = [
      ...[1, 4, 5, 10, 45, 50].map((v) => ({
        rewardType: "percentage_off" as const,
        rewardValue: v,
        currencyCode: null,
      })),
      ...[50, 400, 500, 4500].flatMap((v) =>
        ["USD", "EUR", "JPY", "CAD"].map((c) => ({
          rewardType: "fixed_amount_off" as const,
          rewardValue: v,
          currencyCode: c,
        })),
      ),
      { rewardType: "fixed_amount_off", rewardValue: Number.NaN, currencyCode: "U" },
      { rewardType: "free_shipping", rewardValue: 0, currencyCode: null },
      ...[1, 5, 250, 1_000_000].map((v) => ({
        rewardType: "loyalty_points" as const,
        rewardValue: v,
        currencyCode: null,
      })),
    ];
    for (const reward of rewards)
      for (const { id } of INCENTIVE_DISCLOSURE_STYLES) {
        const requireMedia = id === "media_required";
        const text = incentiveDisclosureText(id, { ...reward, requireMedia });
        expect(disclosureProblem(text), text).toBeNull();
        const candidate = { ...PERCENT, ...reward, requireMedia, disclosureText: text };
        expect(validateIncentive(candidate).disclosureText, text).toBeUndefined();
        if (!requireMedia)
          expect(validateIncentive({ ...candidate, requireMedia: true }).disclosureText).toBe(
            "Use the Photo/video required disclosure while Ask for a photo or video first is turned on.",
          );
        if (
          Number.isInteger(reward.rewardValue) &&
          (reward.rewardType !== "fixed_amount_off" || reward.currencyCode?.length === 3)
        ) {
          expect(() => validateIncentiveProgramInput(candidate), text).not.toThrow();
        }
      }
    for (const { text } of SAMPLING_DISCLOSURE_PRESETS)
      expect(samplingDisclosureProblem(text), text).toBeNull();
  });

  it("writes the vetted standard text for each reward type", () => {
    expect(standard("percentage_off")).toBe(
      "Reviewer received a thank-you coupon for 10% off after submitting an honest review (equal reward for all ratings).",
    );
    expect(
      incentiveDisclosureText("standard", {
        rewardType: "fixed_amount_off",
        rewardValue: 1000,
        currencyCode: "USD",
      }),
    ).toBe(
      "Reviewer received a thank-you coupon for $10.00 off after submitting an honest review (equal reward for all ratings).",
    );
    expect(standard("fixed_amount_off")).toBe(PERCENT.disclosureText);
    expect(standard("loyalty_points")).toBe(
      "Reviewer received 10 loyalty points after submitting an honest review (equal reward for all ratings).",
    );
    expect(standard("free_shipping")).toBe(
      "Reviewer received a free-shipping reward after submitting an honest review (equal reward for all ratings).",
    );
  });

  it("picks a style without a text box and keeps a preset in step with the reward", () => {
    const onChange = vi.fn();
    const view = mount(<IncentiveForm draft={PERCENT} onChange={onChange} errors={{}} />);
    mounted.push(view);
    const pressed = () =>
      view.container.querySelector('[aria-label="Disclosure style"] [aria-pressed="true"]')
        ?.textContent;
    expect(pressed()).toBe("Standard");
    expect(view.container.querySelector("textarea")).toBeNull();
    const previews = view.container.querySelectorAll("figure[data-disclosure-preview]");
    expect(previews).toHaveLength(2);
    expect(previews[0]?.querySelector("figcaption")?.textContent).toBe(
      "Review requests and collection form",
    );
    expect(previews[0]?.querySelector("p")?.textContent).toBe(PERCENT.disclosureText);
    expect(previews[1]?.querySelector("figcaption")?.textContent).toBe(
      "Badge shown beside incentivized reviews",
    );
    expect(previews[1]?.querySelector("p")?.textContent).toBe("Incentivized review");

    click(byText(view.container, "button", "Concise"));
    const concise =
      "Reviewer received a thank-you coupon for 10% off (same reward for every rating).";
    expect(onChange).toHaveBeenLastCalledWith({ ...PERCENT, disclosureText: concise });

    view.rerender(
      <IncentiveForm
        draft={{ ...PERCENT, disclosureText: concise }}
        onChange={onChange}
        errors={{}}
      />,
    );
    expect(pressed()).toBe("Concise");
    const percent = view.container.querySelector<HTMLInputElement>('input[type="number"]')!;
    // Changing the value rewrites the concise disclosure with it.
    setValue(percent, "15");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        rewardValue: 15,
        disclosureText:
          "Reviewer received a thank-you coupon for 15% off (same reward for every rating).",
      }),
    );

    // Picking Photo/video required turns on requireMedia so the saved program stays API-valid.
    click(byText(view.container, "button", "Photo/video required"));
    const mediaText =
      "Reviewer received a thank-you coupon for 10% off after submitting an honest review with a photo or video (equal reward for all ratings).";
    expect(onChange).toHaveBeenLastCalledWith({
      ...PERCENT,
      requireMedia: true,
      disclosureText: mediaText,
    });

    // Unchecking requireMedia steps the disclosure back to Standard so it never becomes invalid.
    view.rerender(
      <IncentiveForm
        draft={{ ...PERCENT, requireMedia: true, disclosureText: mediaText }}
        onChange={onChange}
        errors={{}}
      />,
    );
    expect(pressed()).toBe("Photo/video required");
    click(byText(view.container, "button", "Concise"));
    expect(onChange).toHaveBeenLastCalledWith({ ...PERCENT, disclosureText: concise });
    click(byText(view.container, "button", "Standard"));
    expect(onChange).toHaveBeenLastCalledWith({
      ...PERCENT,
      disclosureText:
        "Reviewer received a thank-you coupon for 10% off after submitting an honest review (equal reward for all ratings).",
    });
    click(view.container.querySelector<HTMLElement>('[role="checkbox"]')!);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        requireMedia: false,
        disclosureText:
          "Reviewer received a thank-you coupon for 10% off after submitting an honest review (equal reward for all ratings).",
      }),
    );
  });

  it("shows legacy non-catalog wording read-only with an error until a vetted preset is chosen", () => {
    const legacy = {
      ...PERCENT,
      disclosureText: "Every reviewer gets a thank-you code, any rating.",
    };
    const errors = validateIncentive(legacy);
    expect(errors.disclosureText).toMatch(/vetted FTC 16 CFR 465/);
    const onChange = vi.fn();
    const view = mount(<IncentiveForm draft={legacy} onChange={onChange} errors={errors} />);
    mounted.push(view);
    expect(view.container.querySelector("textarea")).toBeNull();
    expect(view.container.querySelector("[data-disclosure-preview]")?.textContent).toContain(
      legacy.disclosureText,
    );
    expect(view.container.querySelector('[role="alert"]')?.textContent).toMatch(
      /vetted FTC 16 CFR 465/,
    );
    click(byText(view.container, "button", "Photo/video required"));
    expect(onChange).toHaveBeenLastCalledWith({
      ...legacy,
      requireMedia: true,
      disclosureText:
        "Reviewer received a thank-you coupon for 10% off after submitting an honest review with a photo or video (equal reward for all ratings).",
    });
  });
});

describe("Quick links", () => {
  const standalone = setupStatus({
    host: { kind: "commerce", shopDomain: null, storefrontBaseUrl: null },
    counts: { ...setupStatus().counts, publishedReviews: 0 },
  });

  it("gives a standalone store its key, the install code and the importer", () => {
    const runtime = {
      ...runtimeFor({}),
      session: sampleStudioSession({
        widgetApiUrl: "http://localhost:3000/",
        playgroundUrl: "http://localhost:4430/",
      }),
    };
    const view = mount(<QuickLinksCard status={standalone} showImport />, { runtime });
    mounted.push(view);
    const key = view.container.querySelector<HTMLInputElement>("input");
    expect(key?.value).toBe("pk_sample_fieldwork");
    click(byText(view.container, "button", "Add widgets to your store"));
    expect(runtime.navigate).toHaveBeenLastCalledWith("widgets", { tab: "install" });
    click(byText(view.container, "button", "Import a CSV from Judge.me, Okendo or Yotpo"));
    expect(runtime.navigate).toHaveBeenLastCalledWith("catalog", { tab: "importers" });
    expect(view.container.textContent).toContain("Open interactive playground");
  });

  it("stays out of Shopify, where the theme app embed carries the key", () => {
    const view = mount(<QuickLinksCard status={setupStatus()} showImport />);
    mounted.push(view);
    expect(view.container.querySelector("[data-quick-links]")).toBeNull();
  });
});
