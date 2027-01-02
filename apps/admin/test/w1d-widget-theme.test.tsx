// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WIDGET_THEME, widgetThemeCssVars } from "../../../src/domain/widget-theme.ts";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import { WidgetsView } from "../src/studio/views/WidgetsView.tsx";
import { widgetThemePlanChanges } from "../src/studio/views/widget-theme-labels.ts";
import {
  byText,
  chooseOption,
  click,
  mount,
  runtimeFor,
  settle,
  setValue,
} from "./dom-harness.tsx";

const mounted: (() => void)[] = [];
afterEach(() => {
  mounted.splice(0).forEach((unmount) => unmount());
  vi.unstubAllGlobals();
});

async function openWidgets(
  client: Partial<ReviewsAdminClient> = createSampleReviewsAdminClient(),
  tab: "theme" | "display" = "theme",
) {
  const runtime = {
    ...runtimeFor(client),
    session: sampleStudioSession(),
    location: { route: "widgets", tab, focus: false, embedded: false } as const,
  };
  const view = mount(<WidgetsView />, { runtime });
  mounted.push(view.unmount);
  await settle();
  return view.container;
}

function control(root: ParentNode, label: string): HTMLElement {
  const id = byText(root, "label", label).getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`No control labelled ${label}`);
  return element;
}

const input = (root: ParentNode, label: string) => control(root, label) as HTMLInputElement;
const button = (root: ParentNode, text: string) => byText<HTMLButtonElement>(root, "button", text);
const preview = (root: ParentNode) => root.querySelector<HTMLElement>("[data-preview-theme]")!;
const cssVar = (root: ParentNode, name: string) => preview(root).style.getPropertyValue(name);
const glyphs = (root: ParentNode) =>
  preview(root).querySelector("[data-preview-review] [data-preview-stars]")?.textContent;
const frames = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>("[data-preview-frame]")].map(
    (frame) => frame.dataset.previewFrame,
  );

describe("widget theme plan rows", () => {
  it("labels per-setting changes and names an all-default theme plainly", () => {
    expect(
      widgetThemePlanChanges({
        path: "widgets.theme.layout",
        op: "change",
        before: "list",
        after: "grid",
      }),
    ).toEqual([{ path: "widgets.theme.layout", op: "change", before: "List", after: "Grid" }]);
    expect(
      widgetThemePlanChanges({
        path: "widgets.theme",
        op: "add",
        before: undefined,
        after: DEFAULT_WIDGET_THEME,
      }),
    ).toEqual([{ path: "widgets.theme", op: "add", before: undefined, after: "Defaults" }]);
    const pageSize = { path: "widgets.pageSize", op: "change", before: 10, after: 20 } as const;
    expect(widgetThemePlanChanges(pageSize)).toEqual([pageSize]);
  });
});

describe("Widgets theme customizer", () => {
  it("previews the sample reviews with the exact default theme vars", async () => {
    const root = await openWidgets();
    for (const [name, value] of Object.entries(widgetThemeCssVars(DEFAULT_WIDGET_THEME))) {
      expect(cssVar(root, name), name).toBe(value);
    }
    expect(preview(root).dataset.layout).toBe("list");
    expect(preview(root).dataset.colorScheme).toBe("light");
    expect(input(root, "Accent color").value).toBe(DEFAULT_WIDGET_THEME.accentColor);
    // The first sample review has five stars, the second four: classic style draws ☆ for empties.
    expect(glyphs(root)).toBe("★★★★★");
    expect(
      preview(root).querySelectorAll("[data-preview-review] [data-preview-stars]")[1]?.textContent,
    ).toBe("★★★★☆");
    expect(root.querySelector("[data-preview-histogram]")).not.toBeNull();
  });

  it("updates the preview vars and star glyphs as the merchant edits", async () => {
    const root = await openWidgets();
    setValue(input(root, "Accent color"), "0f766e");
    expect(input(root, "Accent color").value).toBe("#0F766E");
    expect(cssVar(root, "--ar-accent")).toBe("#0F766E");

    chooseOption(control(root, "Star style") as HTMLButtonElement, "Trustpilot");
    expect(preview(root).dataset.starStyle).toBe("trustpilot");
    const second = preview(root).querySelectorAll("[data-preview-review] [data-preview-stars]")[1];
    expect(second?.getAttribute("data-preview-stars")).toBe("trustpilot");
    expect(second?.textContent).toBe("★★★★★");
    expect(second?.querySelectorAll('[data-filled="true"]')).toHaveLength(4);

    click(button(root, "Cards"));
    expect(root.querySelector("[data-preview-layout]")?.getAttribute("data-preview-layout")).toBe(
      "cards",
    );
    setValue(input(root, "Corner radius"), "16");
    expect(cssVar(root, "--ar-radius")).toBe("16px");
    chooseOption(control(root, "Color scheme") as HTMLButtonElement, "Dark");
    expect(cssVar(root, "--ar-bg")).toBe("#0F172A");
  });

  it("toggles the histogram, media strip, Q&A and floating tab", async () => {
    const root = await openWidgets();
    click(control(root, "Rating histogram"));
    expect(root.querySelector("[data-preview-histogram]")).toBeNull();
    click(control(root, "Questions and answers"));
    expect(root.querySelector("[data-preview-qa]")).toBeNull();
    expect(root.querySelector("[data-preview-media-strip]")).toBeNull();
    click(control(root, "Photos and video"));
    expect(root.querySelector("[data-preview-media-strip]")).not.toBeNull();
    click(control(root, "Reviews tab at the page edge"));
    expect(
      root.querySelector("[data-preview-floating-tab]")?.getAttribute("data-preview-floating-tab"),
    ).toBe("right");
    click(button(root, "Left"));
    expect(
      root.querySelector("[data-preview-floating-tab]")?.getAttribute("data-preview-floating-tab"),
    ).toBe("left");
  });

  it("previews empty reviews across devices without changing the theme draft", async () => {
    const root = await openWidgets();
    const example = () => root.querySelector<HTMLElement>('[aria-label="Review example"]')!;
    const emptyFrames = () =>
      [...root.querySelectorAll("[data-preview-frame]")].filter((frame) =>
        frame.textContent?.includes("No published reviews yet."),
      );
    chooseOption(example(), "No published reviews");
    expect(emptyFrames()).toHaveLength(1);
    expect(preview(root).textContent).toContain("Customer reviews");
    expect(root.textContent).not.toContain("With sample reviews");
    expect(button(root, "Review changes").disabled).toBe(true);

    click(button(root, "Cards"));
    click(button(root, "Phone"));
    expect(emptyFrames()).toHaveLength(1);
    click(button(root, "Side by side"));
    expect(emptyFrames()).toHaveLength(2);
    for (const part of ["review", "stars", "ai", "histogram"]) {
      expect(root.querySelector(`[data-preview-${part}]`)).toBeNull();
    }

    chooseOption(example(), "Sample reviews");
    expect(emptyFrames()).toHaveLength(0);
    expect(root.querySelectorAll("[data-preview-histogram]")).toHaveLength(2);
    expect(root.querySelector("[data-preview-layout]")?.getAttribute("data-preview-layout")).toBe(
      "cards",
    );
    expect(button(root, "Review changes").disabled).toBe(false);
  });

  it("explains the empty list once and hides the sort note until reviews return", async () => {
    const root = await openWidgets(undefined, "display");
    const example = () => root.querySelector<HTMLElement>('[aria-label="Review example"]')!;
    const status = root.querySelector('[role="status"][aria-label="Review preview"]')!;
    expect(status.textContent).toBe("Showing sample reviews.");
    expect(root.textContent).toContain("The newest reviews always come first");
    click(button(root, "Side by side"));
    chooseOption(example(), "No published reviews");
    expect(status.textContent).toContain("hides the review form, questions and floating tab");
    expect(root.querySelectorAll('[role="status"][aria-label="Review preview"]')).toHaveLength(1);
    expect(root.textContent).not.toContain("The newest reviews always come first");
    chooseOption(example(), "Sample reviews");
    expect(status.textContent).toBe("Showing sample reviews.");
    expect(root.textContent).toContain("The newest reviews always come first");
  });

  it("limits the empty example to product reviews in Look", async () => {
    const root = await openWidgets();
    const surface = () => root.querySelector<HTMLElement>('[aria-label="Preview element"]')!;
    const example = () => root.querySelector<HTMLElement>('[aria-label="Review example"]');
    chooseOption(example()!, "No published reviews");
    for (const name of ["Star rating", "Order status"]) {
      chooseOption(surface(), name);
      expect(example()).toBeNull();
      expect(root.textContent).not.toContain("No published reviews yet.");
      expect(root.querySelector('[aria-label="Review preview"]')).toBeNull();
    }
    chooseOption(surface(), "Product reviews");
    expect(preview(root).textContent).toContain("No published reviews yet.");
    expect(button(root, "Review changes").disabled).toBe(true);
  });

  it("switches between desktop, mobile and side by side", async () => {
    const root = await openWidgets();
    expect(frames(root)).toEqual(["desktop"]);
    click(button(root, "Phone"));
    expect(frames(root)).toEqual(["mobile"]);
    click(button(root, "Side by side"));
    expect(frames(root)).toEqual(["desktop", "mobile"]);
    expect(root.querySelectorAll("[data-preview-theme]")).toHaveLength(2);
  });

  it("follows the Studio's own color scheme for auto", async () => {
    const listeners: (() => void)[] = [];
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-color-scheme: dark)",
      media: query,
      addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
      removeEventListener: () => {},
    }));
    const root = await openWidgets();
    expect(cssVar(root, "--ar-bg")).toBe("#FFFFFF");
    chooseOption(control(root, "Color scheme") as HTMLButtonElement, "Follow the store");
    expect(preview(root).dataset.colorScheme).toBe("auto");
    expect(cssVar(root, "--ar-bg")).toBe("#0F172A");
    expect(cssVar(root, "--ar-accent")).toBe(DEFAULT_WIDGET_THEME.accentColor);
  });

  it("blocks review while a color is not a hex color", async () => {
    const root = await openWidgets();
    setValue(input(root, "Star color"), "#12");
    expect(root.textContent).toContain("Enter a hex color like #1A2B3C.");
    expect(button(root, "Review changes").disabled).toBe(true);
    // The preview keeps the last valid look rather than an unchecked value.
    expect(cssVar(root, "--ar-star")).toBe(DEFAULT_WIDGET_THEME.starColor);
  });

  it("resets the theme to the defaults", async () => {
    const root = await openWidgets();
    setValue(input(root, "Accent color"), "#0F766E");
    chooseOption(control(root, "Font") as HTMLButtonElement, "Serif");
    click(button(root, "Use defaults"));
    expect(input(root, "Accent color").value).toBe(DEFAULT_WIDGET_THEME.accentColor);
    expect(control(root, "Font").textContent).toContain("Same as your store");
    expect(cssVar(root, "--ar-font")).toBe("inherit");
  });

  it("plans the widgets.theme changes, then saves them through approval in sample mode", async () => {
    const client = createSampleReviewsAdminClient();
    const root = await openWidgets(client);
    expect(button(root, "Review changes").disabled).toBe(true);
    setValue(input(root, "Accent color"), "#0F766E");
    chooseOption(control(root, "Star style") as HTMLButtonElement, "Trustpilot");
    click(control(root, "Rating histogram"));
    click(button(root, "Review changes"));
    await settle();

    const rows = [...document.body.querySelectorAll("[data-plan-changes] tbody tr")].map((row) =>
      [...row.querySelectorAll("td")].map((cell) => cell.textContent).join("|"),
    );

    expect(rows).toEqual([
      "Widget accent color|#111827|#0F766E",
      "Star style|Filled|Trustpilot",
      "Rating histogram|On|Off",
    ]);

    click(button(document.body, "Approve and apply"));
    await settle();
    const after = await client.exportProfile();
    expect(after.profile.widgets.theme).toEqual({
      ...DEFAULT_WIDGET_THEME,
      accentColor: "#0F766E",
      starStyle: "trustpilot",
      showHistogram: false,
    });
  });
});
