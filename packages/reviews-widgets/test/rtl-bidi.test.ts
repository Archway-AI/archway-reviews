// @vitest-environment happy-dom
// English text, numeric ranges and signs inside an Arabic widget: each user-written, merchant-written
// or AI-written run is isolated (`dir="auto"` or `<bdi>`), so "18–24" and "55+" keep their order and
// an English sentence keeps its period at the end of the line.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderAiSummaryHtml,
  renderAttributeRollupsHtml,
  renderReviewListHtml,
} from "../src/index.ts";
import { ArchwayElement, define } from "../src/elements/base.ts";
import { resetVotes } from "../src/elements/card.ts";
import { createMockApi } from "../src/elements/mock-api.ts";
import { ArchwayReviews, REVIEWS_TAG } from "../src/elements/reviews.ts";

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setup(): void {
  const mock = createMockApi({
    publicKey: "pk_test",
    reviews: [
      {
        id: "r1",
        subjectKind: "product",
        productId: "p1",
        rating: 5,
        title: "Great fit.",
        body: "Warm and sturdy.",
        authorName: "Sam",
        verifiedBuyer: true,
        insiderLabel: null,
        incentiveDisclosed: false,
        submittedAt: "2026-12-01T10:00:00.000Z",
        replies: [{ body: "Thanks for the review.", postedAt: "2026-12-02T10:00:00.000Z" }],
        media: [],
        attributes: [
          { key: "age", label: "Age", valueText: "18–24", numericScale: null },
          { key: "height", label: "Height", valueText: "55+", numericScale: null },
        ],
      },
    ],
    attributeRollups: {
      p1: [
        {
          attributeKey: "age",
          label: "Age",
          kind: "single_choice",
          totalResponses: 3,
          optionCounts: [
            { option: "18–24", count: 2 },
            { option: "55+", count: 1 },
          ],
        },
      ],
    },
    aiSummaries: {
      p1: {
        summaryText: "Reviewers find it warm.",
        sourceReviewCount: 3,
        minRatingSeen: 4,
        maxRatingSeen: 5,
        positiveThemes: ["Warm"],
        criticalThemes: [],
      },
    },
  });
  ArchwayElement.defaults = {
    publicKey: "pk_test",
    apiOrigin: "https://api.test",
    fetchImpl: mock.fetch,
  };
}

async function arabicHub(): Promise<ShadowRoot> {
  const el = document.createElement(REVIEWS_TAG);
  el.setAttribute("product-id", "p1");
  el.setAttribute("locale", "ar");
  el.setAttribute("show-media-strip", "false");
  document.body.append(el);
  const root = el.shadowRoot!;
  await until(
    () => !!root.querySelector(".ar-card") && !!root.querySelector("[part=ai-summary]"),
    "cards and AI summary",
  );
  await until(() => !!root.querySelector(".ar-orow"), "attribute rows");
  return root;
}

/** The nearest element, from `node` up, that isolates its text (`<bdi>` or any `dir`). */
function isolator(node: Node | null): Element | null {
  let el = node instanceof Element ? node : (node?.parentElement ?? null);
  while (el && el.tagName !== "BDI" && !el.hasAttribute("dir")) el = el.parentElement;
  return el;
}

function textNode(root: ParentNode, text: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode())
    if (n.textContent === text) return n as Text;
  throw new Error(`No text node "${text}"`);
}

beforeEach(() => {
  define(REVIEWS_TAG, ArchwayReviews);
  setup();
});

afterEach(() => {
  document.body.replaceChildren();
  resetVotes();
});

describe("bidirectional text in an RTL widget", () => {
  it("renders the hub right to left", async () => {
    const root = await arabicHub();
    expect((root.host as HTMLElement).dir).toBe("rtl");
  });

  it("isolates attribute option values, so numeric ranges keep their logical order", async () => {
    const root = await arabicHub();
    const values = Array.from(root.querySelectorAll(".ar-orow > bdi"), (n) => n.textContent);
    expect(values).toEqual(["18–24", "55+"]);
    const label = root.querySelector(".ar-attr h3 > bdi");
    expect(label?.textContent).toBe("Age");
  });

  it("isolates the reviewer's profile answers and author name on the card", async () => {
    const root = await arabicHub();
    const profile = root.querySelector("[part=review-profile]")!;
    expect(profile.textContent).toBe("Age: 18–24 · Height: 55+");
    expect(Array.from(profile.querySelectorAll("bdi"), (n) => n.textContent)).toEqual([
      "Age: 18–24",
      "Height: 55+",
    ]);
    const author = root.querySelector("[part=review-author]")!;
    expect(author.getAttribute("dir")).toBe("auto");
  });

  it("isolates the chosen attribute value in its filter chip", async () => {
    const root = await arabicHub();
    root.querySelector<HTMLButtonElement>(".ar-orow")!.click();
    await until(() => !!root.querySelector(".ar-chip-x bdi"), "attribute chip");
    const chip = root.querySelector(".ar-chip-x")!;
    expect(chip.textContent).toBe("Age: 18–24");
    expect(chip.querySelector("bdi")?.textContent).toBe("18–24");
  });

  it('marks the AI summary, review text and merchant reply dir="auto"', async () => {
    const root = await arabicHub();
    const ai = root.querySelector("[part=ai-summary]")!;
    for (const text of ["Reviewers find it warm.", "Warm"])
      expect(isolator(textNode(ai, text))?.getAttribute("dir")).toBe("auto");

    const card = root.querySelector(".ar-card")!;
    for (const text of ["Great fit.", "Warm and sturdy.", "Thanks for the review."])
      expect(isolator(textNode(card, text))?.getAttribute("dir")).toBe("auto");
    expect(card.querySelector("[part=merchant-reply]")?.textContent).toContain(
      "Thanks for the review.",
    );
  });
});

describe("bidirectional text in the server-rendered HTML", () => {
  const attributes = [
    {
      attributeKey: "age",
      label: "Age",
      totalResponses: 3,
      averageScale: null,
      valueCounts: [
        { value: "18–24", count: 2 },
        { value: "55+", count: 1 },
      ],
    },
  ];
  const summary = {
    summaryText: "Reviewers find it warm.",
    sourceReviewCount: 3,
    minRatingSeen: 4,
    maxRatingSeen: 5,
    positiveThemes: ["Warm"],
    criticalThemes: [],
  };
  const parse = (html: string) => {
    const box = document.createElement("div");
    box.innerHTML = html;
    return box;
  };

  it("isolates attribute values and labels under locale ar", () => {
    const box = parse(renderAttributeRollupsHtml(attributes, "ar"));
    expect(Array.from(box.querySelectorAll("li > bdi"), (n) => n.textContent)).toEqual([
      "18–24",
      "55+",
    ]);
    expect(box.querySelector("h4 > bdi")?.textContent).toBe("Age");
  });

  it('marks the AI summary and its themes dir="auto" under locale ar', () => {
    const box = parse(renderAiSummaryHtml(summary, "ar"));
    expect(isolator(textNode(box, "Reviewers find it warm."))?.getAttribute("dir")).toBe("auto");
    expect(isolator(textNode(box, "Warm"))?.getAttribute("dir")).toBe("auto");
  });

  it('marks the review body and merchant reply dir="auto" under locale ar', () => {
    const box = parse(
      renderReviewListHtml(
        [
          {
            id: "r1",
            subjectKind: "product",
            productId: "p1",
            language: "en",
            rating: 5,
            title: "Great fit.",
            body: "Warm and sturdy.",
            authorName: "Sam",
            verifiedBuyer: true,
            insiderLabel: null,
            incentiveDisclosed: false,
            submittedAt: "2026-12-01T10:00:00.000Z",
            replies: [{ body: "Thanks for the review.", postedAt: "2026-12-02T10:00:00.000Z" }],
            media: [],
          },
        ],
        { locale: "ar" },
      ),
    );
    for (const text of ["Great fit.", "Warm and sturdy.", "Thanks for the review."])
      expect(isolator(textNode(box, text))?.getAttribute("dir")).toBe("auto");
  });

  it("leaves left-to-right output unchanged", () => {
    expect(renderAttributeRollupsHtml(attributes, "en")).not.toContain("<bdi>");
    expect(renderAiSummaryHtml(summary, "en")).not.toContain("dir=");
  });
});
