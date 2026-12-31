// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CustomQuestion,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { resolveStudioLocation, STUDIO_ROUTES } from "../src/studio/routes.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  CustomQuestionsPanel,
  QUESTION_TEMPLATES,
  questionFailure,
} from "../src/studio/views/settings/CustomQuestionsPanel.tsx";
import { byText, click, mount, chooseOption, setValue, settle } from "./dom-harness.tsx";

const NOW = new Date("2026-12-01T12:00:00Z");

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  document.body.replaceChildren();
});

async function show(client: Partial<ReviewsAdminClient>) {
  const view = mount(<CustomQuestionsPanel />, { client });
  mounted.push(view);
  await settle();
  return { ...view, container: document.body };
}

/** The sample client with its write methods wrapped so a test can see what the panel sent. */
function spied() {
  const sample = createSampleReviewsAdminClient({ now: () => NOW });
  const client = {
    ...sample,
    createCustomQuestion: vi.fn(sample.createCustomQuestion),
    updateCustomQuestion: vi.fn(sample.updateCustomQuestion),
    deleteCustomQuestion: vi.fn(sample.deleteCustomQuestion),
  };
  return { sample, client };
}

function control<T extends HTMLElement>(root: ParentNode, label: string | RegExp): T {
  const field = [...root.querySelectorAll("label")].find((l) =>
    typeof label === "string" ? l.textContent?.trim() === label : label.test(l.textContent ?? ""),
  );
  const id = field?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`No field labelled ${String(label)}`);
  return element as T;
}

const labelled = (root: ParentNode, label: string): HTMLElement => {
  const found = root.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`Nothing labelled ${label}`);
  return found;
};

async function submit(root: ParentNode) {
  await act(async () => {
    root
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

const rowLabels = (root: ParentNode): string[] =>
  [...root.querySelectorAll("[data-question-id]")].map(
    (row) => row.querySelector("p")?.textContent?.replace("On the review card as ", "") ?? "",
  );

function refused(detail: unknown, status = 400): ReviewsAdminApiError {
  return new ReviewsAdminApiError(status, "invalid_command", "refused", detail);
}

describe("Custom questions panel: the list", () => {
  it("shows questions in sortOrder with their kind, scope and how many are on", async () => {
    const { client } = spied();
    const [fit, skin, usage] = await client.listCustomQuestions();
    const shuffled: CustomQuestion[] = [
      { ...usage!, sortOrder: 5 },
      { ...fit!, sortOrder: 9 },
      { ...skin!, sortOrder: 1 },
    ];
    const { container } = await show({ ...client, listCustomQuestions: async () => shuffled });
    expect(rowLabels(container)).toEqual(["Skin type", "Usage", "Fit"]);
    const text = container.textContent ?? "";
    expect(text).toContain("3 of 25 questions on");
    expect(text).toContain("Scale from 1 to 5");
    expect(text).toContain("Profile attribute");
    expect(text).toContain("All");
    expect(text).toContain("On review card");
  });

  it("explains an empty list and offers the templates", async () => {
    const { client } = spied();
    const { container } = await show({ ...client, listCustomQuestions: async () => [] });
    expect(container.textContent).toContain("No custom questions yet");
    expect(container.textContent).toContain("0 of 25 questions on");
    for (const template of QUESTION_TEMPLATES)
      expect(labelled(container, `Use the ${template.title} template`)).toBeTruthy();
  });

  it("turns a question off with updateCustomQuestion", async () => {
    const { client } = spied();
    const { container } = await show(client);
    const toggle = labelled(container, "Turn Fit on");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    click(toggle);
    await settle();
    expect(client.updateCustomQuestion).toHaveBeenCalledWith("cq-1", { enabled: false });
    expect((await client.listCustomQuestions()).find((q) => q.id === "cq-1")?.enabled).toBe(false);
  });

  it("moves a question down by rewriting sortOrder on the two it swaps", async () => {
    const { client } = spied();
    const { container } = await show(client);
    expect(labelled(container, "Move Fit up").hasAttribute("disabled")).toBe(true);
    expect(labelled(container, "Move Usage down").hasAttribute("disabled")).toBe(true);
    click(labelled(container, "Move Fit down"));
    await settle();
    expect(client.updateCustomQuestion.mock.calls).toHaveLength(2);
    expect(client.updateCustomQuestion.mock.calls).toEqual(
      expect.arrayContaining([
        ["cq-1", { sortOrder: 1 }],
        ["cq-2", { sortOrder: 0 }],
      ]),
    );
  });

  it("asks before deleting, then calls deleteCustomQuestion", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(container.querySelector("[data-question-id='cq-2']")!.querySelector("button")!);
    click(byText(document.body, "button", "Delete"));
    expect(client.deleteCustomQuestion).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Delete this buyer question?");
    click(byText(document.body, "button", "Delete question"));
    await settle();
    expect(client.deleteCustomQuestion).toHaveBeenCalledWith("cq-2");
    expect((await client.listCustomQuestions()).map((q) => q.id)).toEqual(["cq-1", "cq-3"]);
  });

  it("keeps the question when the merchant backs out of a delete", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(container.querySelector("[data-question-id='cq-1']")!.querySelector("button")!);
    click(byText(document.body, "button", "Delete"));
    click(byText(document.body, "button", "Cancel"));
    expect(client.deleteCustomQuestion).not.toHaveBeenCalled();
  });

  it("stops turning on more questions at the limit of 25", async () => {
    const { client } = spied();
    const [fit] = await client.listCustomQuestions();
    const many: CustomQuestion[] = Array.from({ length: 26 }, (_, n) => ({
      ...fit!,
      id: `q-${n}`,
      attributeKey: `k-${n}`,
      label: `Q${n}`,
      sortOrder: n,
      enabled: n < 25,
    }));
    const { container } = await show({ ...client, listCustomQuestions: async () => many });
    expect(container.textContent).toContain("25 of 25 questions on");
    expect(container.textContent).toContain("Turn one off to add or turn on another.");
    expect(labelled(container, "Turn Q25 on").hasAttribute("disabled")).toBe(true);
    expect(labelled(container, "Turn Q0 on").hasAttribute("disabled")).toBe(false);
  });
});

describe("Custom questions panel: templates and the editor", () => {
  it("adds a question from the Apparel fit template with the right body", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Apparel fit template"));
    expect(control<HTMLInputElement>(container, "Attribute key").value).toBe("fit");
    await submit(container);
    expect(client.createCustomQuestion).toHaveBeenCalledWith({
      kind: "scale_1_5",
      attributeKey: "fit",
      label: "Fit",
      helpText: "How did it fit?",
      required: false,
      enabled: true,
      scope: "store",
      productIds: [],
      sortOrder: 3,
      lowLabel: "Runs Small",
      midLabel: "True to Size",
      highLabel: "Runs Large",
    });
    expect((await client.listCustomQuestions()).map((q) => q.attributeKey)).toContain("fit");
    expect(container.querySelector("form")).toBeNull();
  });

  it("focuses the first invalid question field before missing variant targets", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Apparel fit template"));
    chooseOption(
      control<HTMLButtonElement>(container, "Where it shows"),
      "Only these purchased variants",
    );
    await settle();
    const label = control<HTMLInputElement>(container, "Label");
    setValue(label, "");
    await submit(container);
    expect(label.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(label);
    setValue(label, "Fit");
    await submit(container);
    expect(document.activeElement).toBe(control(container, "Product ID"));
  });

  it("limits a question to purchased variants, preserves edits and removes the target on a scope switch", async () => {
    const { client } = spied();
    const { container, rerender, runtime } = await show(client);
    const edit = () =>
      click(container.querySelector("[data-question-id='cq-1']")!.querySelector("button")!);
    edit();
    chooseOption(
      control<HTMLButtonElement>(container, "Where it shows"),
      "Only these purchased variants",
    );
    const product = control<HTMLInputElement>(container, "Product ID");
    const variants = control<HTMLTextAreaElement>(container, "Variant IDs");
    expect(variants.closest("details:not([open])")).toBeNull();
    await submit(container);
    expect(product.getAttribute("aria-invalid")).toBe("true");
    setValue(product, "boots");
    for (let attempt = 0; attempt < 2; attempt++) {
      product.focus();
      await submit(container);
      expect(document.activeElement).toBe(variants);
      expect(variants.getAttribute("aria-invalid")).toBe("true");
      const error = variants.parentElement!.querySelector('[role="alert"]');
      expect(error?.textContent).toBe("This is required.");
      expect(error?.closest("details:not([open]), [hidden]")).toBeNull();
    }
    setValue(variants, "small, small");
    await submit(container);
    expect(container.textContent).toContain("A variant is listed more than once.");
    setValue(variants, "small, medium");
    await submit(container);
    await settle();
    expect(client.updateCustomQuestion).toHaveBeenLastCalledWith(
      "cq-1",
      expect.objectContaining({
        scope: "variants",
        variantProductId: "boots",
        variantIds: ["small", "medium"],
        productIds: [],
      }),
    );
    expect(runtime.invalidate).toHaveBeenCalled();
    rerender(<CustomQuestionsPanel key="reopen" />);
    await settle();
    expect(container.textContent).toContain("2 purchased variants");
    edit();
    expect(control<HTMLInputElement>(container, "Product ID").value).toBe("boots");
    expect(control<HTMLTextAreaElement>(container, "Variant IDs").value).toBe("small\nmedium");
    chooseOption(control<HTMLButtonElement>(container, "Where it shows"), "Every product");
    await submit(container);
    await settle();
    const edited = (await client.listCustomQuestions()).find((q) => q.id === "cq-1");
    expect(edited).toMatchObject({ scope: "store", productIds: [] });
    expect(edited).not.toHaveProperty("variantProductId");
    expect(edited).not.toHaveProperty("variantIds");
  });

  it("sends the Beauty skin type template as a trait shown on the review card", async () => {
    const { client } = spied();
    const { container } = await show({ ...client, listCustomQuestions: async () => [] });
    click(labelled(container, "Use the Beauty skin type template"));
    await submit(container);
    expect(client.createCustomQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "profile_attribute",
        attributeKey: "skin-type",
        label: "Skin type",
        options: ["Oily", "Dry", "Combination", "Sensitive", "Normal"],
        displayOnReviewCard: true,
        sortOrder: 0,
      }),
    );
  });

  it("keeps the Quality and Usage templates free of the words rating and stars", () => {
    for (const template of QUESTION_TEMPLATES) {
      const wording = JSON.stringify(template.draft);
      expect(wording, template.id).not.toMatch(/rating|stars?\b/i);
    }
    expect(QUESTION_TEMPLATES.find((t) => t.id === "quality")?.draft).toMatchObject({
      lowLabel: "Poor",
      midLabel: "As expected",
      highLabel: "Excellent",
    });
    expect(QUESTION_TEMPLATES.find((t) => t.id === "usage")?.draft.kind).toBe("multi_choice");
  });

  it("picks a free key when the template's key is already used", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Product usage template"));
    expect(control<HTMLInputElement>(container, "Attribute key").value).toBe("usage-2");
  });

  it("builds a blank question and fills the key from the label", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(byText(container, "button", "New question"));
    setValue(control<HTMLInputElement>(container, "Label"), "Arch support");
    setValue(control<HTMLInputElement>(container, "Question"), "How is the arch support?");
    expect(control<HTMLInputElement>(container, "Attribute key").value).toBe("arch-support");
    chooseOption(control<HTMLButtonElement>(container, "Answers"), "Single choice");
    setValue(control<HTMLTextAreaElement>(container, "Choices"), "Low, High");
    chooseOption(control<HTMLButtonElement>(container, "Ask on"), "Only these products");
    setValue(control<HTMLTextAreaElement>(container, "Product IDs"), "sku-a, sku-b\nsku-c");
    await submit(container);
    expect(client.createCustomQuestion).toHaveBeenCalledWith({
      kind: "single_choice",
      attributeKey: "arch-support",
      label: "Arch support",
      helpText: "How is the arch support?",
      required: false,
      enabled: true,
      scope: "products",
      productIds: ["sku-a", "sku-b", "sku-c"],
      sortOrder: 3,
      options: ["Low", "High"],
    });
  });

  it("edits a question: the key and type are locked and only changes the API allows are sent", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(container.querySelector("[data-question-id='cq-3']")!.querySelector("button")!);
    expect(control<HTMLInputElement>(container, "Attribute key").disabled).toBe(true);
    expect(control<HTMLButtonElement>(container, "Answers").disabled).toBe(true);
    expect(control<HTMLInputElement>(container, "Maximum selections").value).toBe("2");
    setValue(control<HTMLInputElement>(container, "Maximum selections"), "3");
    const choices = control<HTMLTextAreaElement>(container, "Choices");
    setValue(choices, choices.value + ", Gym");
    await submit(container);
    expect(client.updateCustomQuestion).toHaveBeenCalledWith("cq-3", {
      label: "Usage",
      helpText: "How do you use it?",
      required: false,
      enabled: true,
      scope: "store",
      productIds: [],
      options: ["Daily", "Travel", "Gifting", "Work", "Gym"],
      maxSelections: 3,
    });
  });

  it("closes the editor without saving on Cancel", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Quality template"));
    click(byText(container, "button", "Cancel"));
    expect(container.querySelector("form")).toBeNull();
    expect(client.createCustomQuestion).not.toHaveBeenCalled();
  });
});

describe("Custom questions panel: the shopper preview", () => {
  it("shows a 5-point scale with the three anchor labels, live as the merchant types", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Apparel fit template"));
    const preview = container.querySelector("[data-question-preview]")!;
    expect(preview.textContent).toContain("How did it fit?");
    expect(preview.querySelectorAll("[data-slot='radio-group'] input[type='radio']")).toHaveLength(
      5,
    );
    const anchor = (name: string) =>
      preview.querySelector(`[data-scale-anchor='${name}']`)?.textContent;
    expect([anchor("low"), anchor("mid"), anchor("high")]).toEqual([
      "Runs Small",
      "True to Size",
      "Runs Large",
    ]);
    setValue(control<HTMLInputElement>(container, "Lowest label"), "Too tight");
    expect(anchor("low")).toBe("Too tight");
  });

  it("shows a radio list for a trait and notes when it shows on the review card", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Beauty skin type template"));
    const preview = container.querySelector("[data-question-preview]")!;
    const radios = [...preview.querySelectorAll("[data-slot='radio-group'] input[type='radio']")];
    expect(radios).toHaveLength(5);
    expect(preview.textContent).toContain("Combination");
    expect(preview.textContent).toContain("Shown on the review card as Skin type");
  });

  it("shows a checkbox list for multiple choice and enforces the most choices", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Product usage template"));
    const boxes = [
      ...container.querySelectorAll<HTMLButtonElement>("[data-question-preview] [role='checkbox']"),
    ];
    expect(boxes).toHaveLength(4);
    click(boxes[0]!);
    click(boxes[1]!);
    expect(boxes[2]!.disabled).toBe(true);
    expect(container.querySelector("[data-question-preview]")?.textContent).toContain("up to 2");
  });
});

describe("Custom questions panel: what the API refuses", () => {
  it("shows the structured issues next to the fields and in the summary", async () => {
    const { client } = spied();
    const createCustomQuestion = vi.fn(async () => {
      throw refused({
        reason: "invalid_question",
        issues: [
          { field: "label", code: "forbidden_signal" },
          { field: "options[1]", code: "duplicate_option" },
          { field: "mystery", code: "unknown_field" },
        ],
      });
    });
    const { container } = await show({ ...client, createCustomQuestion });
    click(labelled(container, "Use the Beauty skin type template"));
    await submit(container);
    const text = container.textContent ?? "";
    expect(text).toContain("Questions can't mention ratings, stars");
    expect(text).toContain("Option 2: This option appears more than once.");
    expect(text).toContain("mystery: This field isn't allowed.");
    expect(text).toContain("This question was not saved.");
    expect(container.querySelector("form")).not.toBeNull();
  });

  it("shows the 25-question limit as a plain message", async () => {
    const { client } = spied();
    const createCustomQuestion = vi.fn(async () => {
      throw refused({ reason: "too_many_active_questions" });
    });
    const { container } = await show({ ...client, createCustomQuestion });
    click(labelled(container, "Use the Quality template"));
    await submit(container);
    expect(container.textContent).toContain("You already have 25 questions turned on.");
  });

  it("shows a taken key on the Key field", async () => {
    const { client } = spied();
    const createCustomQuestion = vi.fn(async () => {
      throw refused({ reason: "attribute_key_taken" }, 409);
    });
    const { container } = await show({ ...client, createCustomQuestion });
    click(labelled(container, "Use the Quality template"));
    await submit(container);
    expect(container.textContent).toContain("Another question already uses this key.");
  });

  it("reads answer errors the same way", () => {
    const failure = questionFailure(
      refused({
        reason: "invalid_answers",
        errors: [{ attributeKey: "fit", code: "invalid_option" }],
      }),
    );
    expect(failure?.general).toEqual(["fit: Refused (invalid_option)."]);
    expect(questionFailure(new Error("network"))).toBeNull();
    expect(questionFailure(refused(undefined))).toBeNull();
  });

  it("shows a refused toggle on the row", async () => {
    const { client } = spied();
    const updateCustomQuestion = vi.fn(async () => {
      throw refused({ reason: "too_many_active_questions" });
    });
    const { container } = await show({ ...client, updateCustomQuestion });
    click(labelled(container, "Turn Fit on"));
    await settle();
    expect(container.querySelector("[data-question-id='cq-1']")?.textContent).toContain(
      "You already have 25 questions turned on.",
    );
  });

  it("explains a failed load and retries", async () => {
    const { client } = spied();
    const listCustomQuestions = vi
      .fn<ReviewsAdminClient["listCustomQuestions"]>()
      .mockRejectedValueOnce(new ReviewsAdminApiError(500, "http_error", "boom"))
      .mockImplementation(client.listCustomQuestions);
    const { container } = await show({ ...client, listCustomQuestions });
    expect(container.querySelector("[role='alert']")?.textContent).toContain(
      "The Reviews service had a problem",
    );
    click(byText(container, "button", "Try again"));
    await settle();
    expect(rowLabels(container)).toEqual(["Fit", "Skin type", "Usage"]);
  });
});

const fresh = () => createSampleReviewsAdminClient({ now: () => NOW });
const code = async (run: Promise<unknown>) => {
  const error = await run.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ReviewsAdminApiError);
  return error as ReviewsAdminApiError;
};

describe("Custom questions in sample mode", () => {
  it("seeds a fit scale, a skin type trait and a usage choice", async () => {
    const questions = await fresh().listCustomQuestions();
    expect(questions.map((q) => [q.attributeKey, q.kind])).toEqual([
      ["apparel-fit", "scale_1_5"],
      ["skin-type", "profile_attribute"],
      ["usage", "multi_choice"],
    ]);
  });

  it("refuses a label that names a rating, the way the API does", async () => {
    const error = await code(
      fresh().createCustomQuestion({
        kind: "scale_1_5",
        attributeKey: "quality",
        label: "Quality rating",
        lowLabel: "Poor",
        midLabel: "As expected",
        highLabel: "Excellent",
      }),
    );
    expect(error.status).toBe(400);
    expect(error.detail).toEqual({
      reason: "invalid_question",
      issues: [{ field: "label", code: "forbidden_signal" }],
    });
  });

  it("refuses a taken key, a kind change and an unknown gating field", async () => {
    const client = fresh();
    const taken = await code(
      client.createCustomQuestion({
        kind: "single_choice",
        attributeKey: "usage",
        label: "Other",
        options: ["A", "B"],
      }),
    );
    expect([taken.status, taken.detail]).toEqual([409, { reason: "attribute_key_taken" }]);
    const immutable = await code(
      client.updateCustomQuestion("cq-1", { kind: "single_choice" } as never),
    );
    expect(immutable.detail).toEqual({
      reason: "invalid_question",
      issues: [{ field: "kind", code: "immutable_field" }],
    });
    const gated = await code(
      client.createCustomQuestion({
        kind: "single_choice",
        attributeKey: "gated",
        label: "Gated",
        options: ["A", "B"],
        minRating: 4,
      } as never),
    );
    expect(gated.detail).toEqual({
      reason: "invalid_question",
      issues: [{ field: "minRating", code: "unknown_field" }],
    });
  });

  it("limits enabled questions to 25", async () => {
    const client = fresh();
    for (let n = 0; n < 22; n++)
      await client.createCustomQuestion({
        kind: "single_choice",
        attributeKey: `extra-${n}`,
        label: `Extra ${n}`,
        options: ["A", "B"],
      });
    const error = await code(
      client.createCustomQuestion({
        kind: "single_choice",
        attributeKey: "one-too-many",
        label: "One too many",
        options: ["A", "B"],
      }),
    );
    expect(error.detail).toEqual({ reason: "too_many_active_questions" });
    const off = await client.createCustomQuestion({
      kind: "single_choice",
      attributeKey: "parked",
      label: "Parked",
      options: ["A", "B"],
      enabled: false,
    });
    const enable = await code(client.updateCustomQuestion(off.id, { enabled: true }));
    expect(enable.detail).toEqual({ reason: "too_many_active_questions" });
  });
});

describe("Collect tabs", () => {
  it("lists Custom questions last in Collect, and no longer in Settings", () => {
    expect(STUDIO_ROUTES.collect.tabs.at(-1)).toEqual({
      id: "questions",
      label: "Questions for buyers",
    });
    expect(STUDIO_ROUTES.settings.tabs.some((tab) => tab.id === "questions")).toBe(false);
  });

  it("sends an old Settings link to the Custom questions tab in Collect", () => {
    expect(resolveStudioLocation("/settings", "?tab=questions")).toMatchObject({
      route: "collect",
      tab: "questions",
    });
    expect(resolveStudioLocation("/questions")).toMatchObject({
      route: "collect",
      tab: "questions",
    });
  });
});
