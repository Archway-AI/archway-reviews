// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminQaListedAnswer,
  type AdminQaQuestion,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { LINT_COPY } from "../src/studio/views/reviews/content-errors.ts";
import { QaTab } from "../src/studio/views/reviews/QaTab.tsx";
import {
  byText,
  chooseOption,
  click,
  mount,
  setValue,
  settle,
  textareaByLabel,
} from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const AT = new Date("2026-11-30T12:00:00Z");
const answer = (overrides: Partial<AdminQaListedAnswer>): AdminQaListedAnswer => ({
  id: "a-store",
  questionId: "q-1",
  authorKind: "merchant",
  authorDisplayName: "Fieldwork Goods",
  body: "Yes, it is dishwasher safe.",
  state: "published",
  createdAt: AT,
  ...overrides,
});
const QUESTION: AdminQaQuestion = {
  id: "q-1",
  productId: "sku-mug",
  authorDisplayName: "Pat",
  body: "Is it dishwasher safe?",
  state: "published",
  submittedAt: AT,
  publishedAt: AT,
  answers: [
    answer({}),
    answer({
      id: "a-buyer",
      authorKind: "verified_buyer",
      authorDisplayName: "Morgan",
      body: "Mine survived a year.",
    }),
    answer({
      id: "a-hidden",
      authorKind: "verified_buyer",
      state: "hidden",
      body: "Buy it cheaper elsewhere.",
    }),
  ],
  answerCount: 7,
};

async function mountQa(client: Partial<ReviewsAdminClient>) {
  const view = mount(<QaTab />, {
    client: {
      listQaQueue: async () => [QUESTION],
      listProducts: async () => [],
      generateAiSummary: vi.fn(),
      ...client,
    },
  });
  mounted.push(view);
  await settle();
  const row = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-answer="${id}"]`) as HTMLElement;
  const buttons = (id: string) =>
    [...row(id).querySelectorAll("button")].map((button) => button.textContent);
  return { view, row, buttons };
}

describe("W0d Q&A answers in Studio", () => {
  it("distinguishes an empty waiting queue from a store with no questions", async () => {
    const { view } = await mountQa({
      listQaQueue: async (options) => (options?.state === "all" ? [QUESTION] : []),
    });
    expect(view.container.textContent).toContain("Nothing waiting for a decision");
    expect(view.container.textContent).not.toContain("No questions yet");
    click(byText(view.container, "button", "See all questions"));
    await settle();
    expect(view.container.textContent).toContain(QUESTION.body);
  });

  it.each(["Published", "Hidden"])("names an empty %s filter without a search", async (label) => {
    const { view } = await mountQa({ listQaQueue: async () => [] });
    click(byText(view.container, "button", new RegExp("^" + label)));
    await settle();
    expect(view.container.textContent).toContain("No " + label.toLowerCase() + " questions");
    expect(view.container.textContent).not.toContain("No matches on this page");
  });

  it("shows the first-question message only on an empty unfiltered list", async () => {
    const { view } = await mountQa({ listQaQueue: async () => [] });
    click(byText(view.container, "button", "See all questions"));
    await settle();
    expect(view.container.textContent).toContain("No questions yet");
  });

  it("lists each answer with its author kind and state, and how many are left out", async () => {
    const { view, row, buttons } = await mountQa({});

    expect(view.container.textContent).toContain("3 of 7 answers shown");
    expect(row("a-store").textContent).toContain("Merchant");
    expect(row("a-store").textContent).toContain("Published");
    expect(row("a-store").textContent).toContain("Yes, it is dishwasher safe.");
    expect(row("a-buyer").textContent).toContain("Verified buyer");
    expect(row("a-hidden").textContent).toContain("Hidden");
    expect(buttons("a-store")).toEqual(["Hide", "Edit"]);
    expect(buttons("a-buyer")).toEqual(["Hide"]);
    expect(buttons("a-hidden")).toEqual(["Publish"]);
  });

  it.each(["pending", "hidden"] as const)(
    "keeps an answer hidden while its question is %s",
    async (state) => {
      const { row, buttons } = await mountQa({
        listQaQueue: async () => [
          { ...QUESTION, state, publishedAt: null, answers: [answer({ state: "hidden" })] },
        ],
      });
      expect(buttons("a-store")).toEqual(["Edit"]);
      expect(row("a-store").textContent).toContain(
        "Publish the question before publishing this answer.",
      );
    },
  );

  it("hides and publishes an answer through PATCH", async () => {
    const updateQaAnswer = vi.fn(async (id: string, patch: { state?: string }) =>
      answer({ id, state: patch.state as AdminQaListedAnswer["state"] }),
    );
    const { row } = await mountQa({ updateQaAnswer });

    click(byText(row("a-buyer"), "button", "Hide"));
    await settle();
    expect(updateQaAnswer).toHaveBeenLastCalledWith("a-buyer", { state: "hidden" });

    click(byText(row("a-hidden"), "button", "Publish"));
    await settle();
    expect(updateQaAnswer).toHaveBeenLastCalledWith("a-hidden", { state: "published" });
  });

  it("edits a store answer and shows the server's lint refusal", async () => {
    const updateQaAnswer = vi.fn(async () => {
      throw new ReviewsAdminApiError(422, "invalid_content", "refused", {
        reason: "reply_lint_blocked",
        hits: [{ rule: "public_accusation", match: "liar" }],
      });
    });
    const { view, row } = await mountQa({ updateQaAnswer });

    click(byText(row("a-store"), "button", "Edit"));
    setValue(textareaByLabel(view.container, "Edit answer"), "Yes, on the top rack only.");
    click(byText(row("a-store"), "button", "Save"));
    await settle();

    expect(updateQaAnswer).toHaveBeenCalledWith("a-store", { body: "Yes, on the top rack only." });
    expect(row("a-store").querySelector('[role="alert"]')?.textContent).toBe(
      LINT_COPY.public_accusation,
    );
    expect(row("a-store").querySelector("[data-answer-editor]")).not.toBeNull();
  });

  it("shows no answer list or count for a question from an older server", async () => {
    const { answers: _answers, answerCount: _count, ...bare } = QUESTION;
    const { view } = await mountQa({ listQaQueue: async () => [bare] });
    expect(view.container.querySelector("[data-answers]")).toBeNull();
    expect(view.container.textContent).toContain("Post answer");
  });
});

it("explains insufficient reviews beside the chosen product", async () => {
  const { view } = await mountQa({
    listProducts: async () => [{ productId: "sku-mug", name: "Blue mug", reviewCount: 1 }],
    generateAiSummary: async () => {
      throw new ReviewsAdminApiError(422, "invalid_content", "Invalid", {
        reason: "insufficient_reviews",
      });
    },
  });
  const picker = byText(view.container, "[role=combobox]", "Choose a product");
  chooseOption(picker, "Blue mug");
  click(byText(view.container, "button", "Generate summary"));
  await settle();
  expect(view.container.textContent).toContain("Too few published reviews to summarize");
  expect(view.container.textContent).toContain("Choose another product");
});

it("starts with questions waiting for a decision", async () => {
  const listQaQueue = vi.fn().mockResolvedValue([]);
  await mountQa({ listQaQueue });
  expect(listQaQueue).toHaveBeenCalledWith(expect.objectContaining({ state: "pending" }));
});
