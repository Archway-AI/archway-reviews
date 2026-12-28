// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CustomQuestion,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { resolveStudioLocation, STUDIO_ROUTES } from "../src/studio/routes.ts";
import { StudioProvider, TenantContext } from "../src/studio/runtime.tsx";
import { ShellDisplayContext } from "../src/studio/ui.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  CustomQuestionsPanel,
  QUESTION_TEMPLATES,
  questionFailure,
} from "../src/studio/views/settings/CustomQuestionsPanel.tsx";
import {
  byText,
  click,
  deferred,
  mount,
  runtimeFor,
  selectValue,
  setValue,
  settle,
} from "./dom-harness.tsx";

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
  return view;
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
    (row) => row.querySelector("p")?.textContent ?? "",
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
    expect(text).toContain("Reviewer trait");
    expect(text).toContain("Every product");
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
    click(byText(container.querySelector("[data-question-id='cq-2']")!, "button", "Delete"));
    expect(client.deleteCustomQuestion).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Delete this question?");
    click(byText(container, "button", "Delete question"));
    await settle();
    expect(client.deleteCustomQuestion).toHaveBeenCalledWith("cq-2");
    expect((await client.listCustomQuestions()).map((q) => q.id)).toEqual(["cq-1", "cq-3"]);
  });

  it("keeps the question when the merchant backs out of a delete", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(byText(container.querySelector("[data-question-id='cq-1']")!, "button", "Delete"));
    click(byText(container, "button", "Keep it"));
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

describe("Copying a product group into a question", () => {
  function products(root: ParentNode) {
    click(labelled(root, "Use the Apparel fit template"));
    selectValue(control<HTMLSelectElement>(root, "Where it shows"), "products");
    return control<HTMLTextAreaElement>(root, "Product IDs");
  }

  async function choose(root: ParentNode) {
    click(byText(root, "button", "Choose product group"));
    await settle();
    selectValue(control<HTMLSelectElement>(root, "Product group"), "grp-brew-set");
    return byText<HTMLButtonElement>(root, "button", "Add products to draft");
  }

  it("appends missing IDs once and saves only the reviewed product list, even if the group changes", async () => {
    const { client } = spied();
    const listProductGroups = vi.fn(client.listProductGroups);
    const { container } = await show({ ...client, listProductGroups });
    const ids = products(container);
    setValue(ids, "manual, sku-ceramic-mug-12oz");
    expect(listProductGroups).not.toHaveBeenCalled();
    const add = await choose(container);
    expect(listProductGroups).toHaveBeenCalledTimes(1);
    expect(ids.value).toBe("manual, sku-ceramic-mug-12oz");
    click(add);
    expect(ids.value).toBe("manual, sku-ceramic-mug-12oz\nsku-pour-over-kettle");
    expect(add.disabled).toBe(true);
    expect(client.createCustomQuestion).not.toHaveBeenCalled();
    await client.removeProductGroupMember("brew-set", "sku-pour-over-kettle");
    await submit(container);
    const [input] = client.createCustomQuestion.mock.calls[0]!;
    expect(input).toMatchObject({
      scope: "products",
      productIds: ["manual", "sku-ceramic-mug-12oz", "sku-pour-over-kettle"],
    });
    expect(input).not.toHaveProperty("groupId");
    expect(input).not.toHaveProperty("groupKey");
    expect(input).not.toHaveProperty("variantIds");
  });

  it("keeps duplicate input visible and refuses overflow without truncating the group", async () => {
    const { client } = spied();
    const { container } = await show(client);
    const ids = products(container);
    setValue(ids, "existing, existing");
    const add = await choose(container);
    expect(add.disabled).toBe(true);
    expect(ids.value).toBe("existing, existing");
    const manual = Array.from({ length: 499 }, (_, i) => "id-" + i);
    setValue(ids, manual.join("\n"));
    expect(add.disabled).toBe(true);
    expect(container.textContent).toContain("501");
    expect(ids.value).toBe(manual.join("\n"));
    setValue(ids, manual.slice(1).join("\n"));
    expect(add.disabled).toBe(false);
    click(add);
    expect(ids.value.split("\n")).toHaveLength(500);
    selectValue(control<HTMLSelectElement>(container, "Where it shows"), "variants");
    setValue(control<HTMLInputElement>(container, "Product ID"), "manual");
    setValue(control<HTMLTextAreaElement>(container, "Variant IDs"), "small");
    await submit(container);
    expect(client.createCustomQuestion).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "variants", productIds: [], variantIds: ["small"] }),
    );
  });

  it.each([{ members: [] }, { members: ["two,ids"] }, { members: ["same", "same"] }])(
    "refuses an empty or ambiguous group (%#)",
    async ({ members }) => {
      const { client } = spied();
      const [group] = await client.listProductGroups();
      const { container } = await show({
        ...client,
        listProductGroups: async () => [{ ...group!, productIds: members }],
      });
      const ids = products(container);
      const add = await choose(container);
      expect(add.disabled).toBe(true);
      expect(ids.value).toBe("");
    },
  );

  it("withdraws a previous selection during refresh and after a refused read", async () => {
    const { client } = spied();
    const next = deferred<Awaited<ReturnType<typeof client.listProductGroups>>>();
    const listProductGroups = vi.fn(client.listProductGroups);
    const { container } = await show({ ...client, listProductGroups });
    const ids = products(container);
    await choose(container);
    listProductGroups.mockReturnValueOnce(next.promise);
    click(byText(container, "button", "Refresh groups"));
    expect(container.textContent).not.toContain("Brew set");
    next.reject(refused({}, 403));
    await settle();
    expect(container.textContent).not.toContain("Brew set");
    expect(container.textContent).not.toContain("Add products to draft");
    expect(ids.value).toBe("");
    expect(client.createCustomQuestion).not.toHaveBeenCalled();
  });

  it.each(["store", "client"])(
    "drops manual drafts and late group results on a %s switch",
    async (change) => {
      const { client } = spied();
      const pendingGroups = deferred<Awaited<ReturnType<typeof client.listProductGroups>>>();
      const pendingQuestions = deferred<Awaited<ReturnType<typeof client.listCustomQuestions>>>();
      const listCustomQuestions = vi.fn(client.listCustomQuestions);
      const listProductGroups = vi
        .fn(client.listProductGroups)
        .mockReturnValueOnce(pendingGroups.promise);
      const first = { ...client, listCustomQuestions, listProductGroups };
      const second = change === "client" ? { ...first } : first;
      const store = { name: "Example", domain: "shop.example", timezone: "UTC" };
      const panel = (active: typeof first, tenantId: string) => (
        <StudioProvider runtime={runtimeFor(active)}>
          <TenantContext value={{ state: "verified", store, tenantId }}>
            <CustomQuestionsPanel />
          </TenantContext>
        </StudioProvider>
      );
      const view = mount(panel(first, "one"));
      mounted.push(view);
      const { container, rerender } = view;
      await settle();
      expect(rowLabels(container)).toContain("Fit");
      if (change === "store") {
        click(byText(container.querySelector("[data-question-id='cq-1']")!, "button", "Edit"));
        selectValue(control<HTMLSelectElement>(container, "Where it shows"), "products");
      } else products(container);
      setValue(control<HTMLTextAreaElement>(container, "Product IDs"), "first-store-only");
      click(byText(container, "button", "Choose product group"));
      expect(listProductGroups).toHaveBeenCalledTimes(1);
      listCustomQuestions.mockReturnValueOnce(pendingQuestions.promise);
      rerender(panel(second, change === "store" ? "two" : "one"));
      expect(rowLabels(container)).toEqual([]);
      expect(container.querySelector("form")).toBeNull();
      await act(async () => pendingGroups.resolve(await client.listProductGroups()));
      expect(container.textContent).not.toContain("Brew set");
      expect(listProductGroups).toHaveBeenCalledTimes(1);
      await act(async () => pendingQuestions.resolve([]));
      expect(rowLabels(container)).toEqual([]);
      expect(container.querySelector("form")).toBeNull();
      expect(products(container).value).toBe("");
      expect(client.createCustomQuestion).not.toHaveBeenCalled();
      expect(client.updateCustomQuestion).not.toHaveBeenCalled();
    },
  );

  it("keeps an edit private during same-store verification and requires a fresh group selection", async () => {
    const { client } = spied();
    const store = { name: "Example", domain: "shop.example", timezone: "UTC" };
    const panel = (verified: boolean) => (
      <TenantContext
        value={
          verified ? { state: "verified", store, tenantId: "one" } : { state: "verifying", store }
        }
      >
        <CustomQuestionsPanel />
      </TenantContext>
    );
    const view = mount(panel(true), { client });
    mounted.push(view);
    const { container, rerender } = view;
    await settle();
    click(byText(container.querySelector("[data-question-id='cq-1']")!, "button", "Edit"));
    selectValue(control<HTMLSelectElement>(container, "Where it shows"), "products");
    setValue(control<HTMLTextAreaElement>(container, "Product IDs"), "first-store-only");
    await choose(container);
    rerender(panel(false));
    await settle();
    expect(container.querySelector("form")).toBeNull();
    expect(rowLabels(container)).toEqual([]);
    expect(container.textContent).not.toContain("Brew set");
    rerender(panel(true));
    await settle();
    expect(control<HTMLTextAreaElement>(container, "Product IDs").value).toBe("first-store-only");
    expect(control<HTMLSelectElement>(container, "Product group").value).toBe("");
    expect(client.updateCustomQuestion).not.toHaveBeenCalled();
  });

  it("blocks unverified and shadow stores and fences copied IDs when the store changes", async () => {
    const { client } = spied();
    const store = { name: "Example", domain: "shop.example", timezone: "UTC" };
    const panel = (tenantId: string, shadowMode = false) => (
      <TenantContext value={{ state: "verified", store, tenantId }}>
        <ShellDisplayContext value={{ storeName: store.name, shadowMode }}>
          <CustomQuestionsPanel />
        </ShellDisplayContext>
      </TenantContext>
    );
    const view = mount(
      <TenantContext value={{ state: "verifying", store }}>
        <CustomQuestionsPanel />
      </TenantContext>,
      { client },
    );
    mounted.push(view);
    const { container, rerender } = view;
    await settle();
    expect(container.querySelector("form")).toBeNull();
    expect(rowLabels(container)).toEqual([]);
    expect(container.textContent).not.toContain("Choose product group");
    rerender(panel("one", true));
    await settle();
    const ids = products(container);
    expect(container.textContent).not.toContain("Choose product group");
    rerender(panel("one"));
    const add = await choose(container);
    click(add);
    expect(ids.value).toContain("sku-pour-over-kettle");
    rerender(panel("two"));
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).not.toContain("sku-pour-over-kettle");
    await settle();
    expect(rowLabels(container)).toEqual(["Fit", "Skin type", "Usage"]);
    expect(container.querySelector("form")).toBeNull();
    expect(container.textContent).not.toContain("sku-pour-over-kettle");
    expect(client.createCustomQuestion).not.toHaveBeenCalled();
  });
});

describe("Custom questions panel: templates and the editor", () => {
  it("adds a question from the Apparel fit template with the right body", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Apparel fit template"));
    expect(control<HTMLInputElement>(container, "Key").value).toBe("fit");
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

  it("limits a question to purchased variants, preserves edits and removes the target on a scope switch", async () => {
    const { client } = spied();
    const { container, rerender, runtime } = await show(client);
    const edit = () =>
      click(byText(container.querySelector("[data-question-id='cq-1']")!, "button", "Edit"));
    edit();
    selectValue(control<HTMLSelectElement>(container, "Where it shows"), "variants");
    setValue(control<HTMLInputElement>(container, "Product ID"), "boots");
    const variants = control<HTMLTextAreaElement>(container, "Variant IDs");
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
    selectValue(control<HTMLSelectElement>(container, "Where it shows"), "store");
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
    expect(control<HTMLInputElement>(container, "Key").value).toBe("usage-2");
  });

  it("builds a blank question and fills the key from the label", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(byText(container, "button", "Blank question"));
    setValue(control<HTMLInputElement>(container, "Label"), "Arch support");
    setValue(control<HTMLInputElement>(container, "Question"), "How is the arch support?");
    expect(control<HTMLInputElement>(container, "Key").value).toBe("arch-support");
    selectValue(control<HTMLSelectElement>(container, "Type"), "single_choice");
    setValue(labelled(container, "Option 1") as HTMLInputElement, "Low");
    setValue(labelled(container, "Option 2") as HTMLInputElement, "High");
    selectValue(control<HTMLSelectElement>(container, "Where it shows"), "products");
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
    click(byText(container.querySelector("[data-question-id='cq-3']")!, "button", "Edit"));
    expect(control<HTMLInputElement>(container, "Key").disabled).toBe(true);
    expect(control<HTMLSelectElement>(container, "Type").disabled).toBe(true);
    expect(control<HTMLInputElement>(container, "Most choices").value).toBe("2");
    setValue(control<HTMLInputElement>(container, "Most choices"), "3");
    click(byText(container, "button", "Add option"));
    setValue(labelled(container, "Option 5") as HTMLInputElement, "Gym");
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
    expect(preview.querySelectorAll("input[type='radio']")).toHaveLength(5);
    const anchor = (name: string) =>
      preview.querySelector(`[data-scale-anchor='${name}']`)?.textContent;
    expect([anchor("low"), anchor("mid"), anchor("high")]).toEqual([
      "Runs Small",
      "True to Size",
      "Runs Large",
    ]);
    setValue(control<HTMLInputElement>(container, "Low end"), "Too tight");
    expect(anchor("low")).toBe("Too tight");
  });

  it("shows a radio list for a trait and notes when it shows on the review card", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Beauty skin type template"));
    const preview = container.querySelector("[data-question-preview]")!;
    const radios = [...preview.querySelectorAll("input[type='radio']")];
    expect(radios).toHaveLength(5);
    expect(preview.textContent).toContain("Combination");
    expect(preview.textContent).toContain("Shown on the review card as Skin type");
  });

  it("shows a checkbox list for multiple choice and enforces the most choices", async () => {
    const { client } = spied();
    const { container } = await show(client);
    click(labelled(container, "Use the Product usage template"));
    const boxes = [
      ...container.querySelectorAll<HTMLInputElement>(
        "[data-question-preview] input[type='checkbox']",
      ),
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
      label: "Custom questions",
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
