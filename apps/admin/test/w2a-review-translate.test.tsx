// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminTranslateReviewResult,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { TranslateReview } from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, selectValue, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

async function publishedItem() {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const item = page.items[0];
  if (!item) throw new Error("sample has no published review");
  return item;
}

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

async function open(translateReview: ReviewsAdminClient["translateReview"]) {
  const item = await publishedItem();
  const view = mount(
    <div>
      <p tabIndex={-1} data-original-review="">
        {item.body}
      </p>
      <TranslateReview
        item={item}
        onShowOriginal={() =>
          document.querySelector<HTMLElement>("[data-original-review]")!.focus()
        }
      />
    </div>,
    {
      client: { ...sample, translateReview },
    },
  );
  mounted.push(view);
  const translate = () => {
    click(byText(view.container, "button", /^Translate$/));
    return settle();
  };
  return { ...view, item, translate };
}

const apiError = (status: number, code: string, detail?: unknown) =>
  new ReviewsAdminApiError(status, code, `failed (${code})`, detail);

const translated: AdminTranslateReviewResult = {
  reviewId: "r1",
  targetLang: "en",
  status: "translated",
  cached: false,
  translation: {
    revision: 1,
    isTranslated: true,
    translatedFrom: "de",
    translatedTo: "en",
    title: "Great kettle",
    body: "Pours well and looks good.",
    provider: "p",
    createdAt: new Date("2026-12-01T12:00:00Z"),
  },
};

describe("review drawer translate control", () => {
  it("sends the chosen language and shows the translation under a machine-translated label", async () => {
    const translateReview = vi.fn(async () => translated);
    const { container, item, translate } = await open(translateReview);
    selectValue(container.querySelector<HTMLSelectElement>("select")!, "en");
    await translate();
    expect(translateReview).toHaveBeenCalledWith(item.id, "en");
    const box = container.querySelector("[data-translation]");
    expect(box?.textContent).toContain("Machine-translated from German");
    expect(box?.textContent).toContain("Pours well and looks good.");
    expect(box?.textContent).toContain("Great kettle");
    expect(box?.textContent).toContain("The original review stays above.");
    expect(
      [...container.querySelectorAll("button")].map((button) => button.textContent),
    ).not.toContain("Translate");
    click(byText(container, "button", "Show original"));
    expect(container.querySelector("[data-translation]")).toBeNull();
    expect(byText(container, "button", "Translate")).toBeTruthy();
    expect(document.activeElement).toBe(container.querySelector("[data-original-review]"));
  });

  it("clears an old translation when the target changes", async () => {
    const { container, translate } = await open(async () => translated);
    const language = container.querySelector<HTMLSelectElement>("select")!;
    selectValue(language, "en");
    await translate();
    expect(container.querySelector("[data-translation]")).not.toBeNull();
    selectValue(language, "fr");
    expect(container.querySelector("[data-translation]")).toBeNull();
    expect(byText(container, "button", "Translate")).toBeTruthy();
  });

  it("says so when the review is already in the chosen language", async () => {
    const { container, translate } = await open(async () => ({
      reviewId: "r1",
      targetLang: "en",
      status: "same_language",
      sourceLang: "en",
    }));
    await translate();
    expect(container.textContent).toContain("This review is already in English.");
    expect(container.querySelector("[data-translation]")).toBeNull();
  });

  it("shows the wait on a 429 and keeps the control usable", async () => {
    const translateReview = vi
      .fn<ReviewsAdminClient["translateReview"]>()
      .mockRejectedValueOnce(apiError(429, "rate_limited", { retryAfterSec: 12 }))
      .mockResolvedValueOnce(translated);
    const { container, translate } = await open(translateReview);
    await translate();
    expect(container.textContent).toContain("Try again in 12 seconds.");
    expect(container.querySelector("[data-translation]")).toBeNull();
    await translate();
    expect(container.querySelector("[data-translation]")).not.toBeNull();
    expect(container.textContent).not.toContain("Try again in");
  });

  it("says nothing was saved on a 502", async () => {
    const { container, translate } = await open(async () => {
      throw apiError(502, "ai_unavailable");
    });
    await translate();
    expect(container.textContent).toContain("Translation failed. Nothing was saved.");
    expect(container.querySelector("[data-translation]")).toBeNull();
  });

  it("replaces the control with a plain message when no AI provider is set up (404)", async () => {
    const { container, translate } = await open(async () => {
      throw apiError(404, "not_found");
    });
    await translate();
    expect(container.textContent).toContain("AI translation is not set up.");
    expect(
      [...container.querySelectorAll("button")].some((b) => b.textContent === "Translate"),
    ).toBe(false);
    expect(container.querySelector<HTMLSelectElement>("select")).toBeNull();
  });

  it("keeps the previous translation hidden when the new language request fails", async () => {
    const translateReview = vi
      .fn<ReviewsAdminClient["translateReview"]>()
      .mockResolvedValueOnce(translated)
      .mockRejectedValueOnce(apiError(502, "ai_unavailable"));
    const { container, item, translate } = await open(translateReview);
    await translate();
    expect(container.querySelector("[data-translation]")).not.toBeNull();
    selectValue(container.querySelector<HTMLSelectElement>("select")!, "fr");
    expect(container.querySelector("[data-translation]")).toBeNull();
    await translate();
    expect(translateReview).toHaveBeenLastCalledWith(item.id, "fr");
    expect(container.querySelector("[data-translation]")).toBeNull();
    expect(container.textContent).toContain("Nothing was saved.");
  });
});
