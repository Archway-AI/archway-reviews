// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  AttributesEditor,
  attributeRowsIssue,
  type DecidedItem,
} from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

// What W1-C custom questions store: hyphenated keys, and a multi_choice answer as a JSON array
// that runs past the 80-character plain value limit once its quotes are escaped.
const usedFor = JSON.stringify([
  'Commuting "to work" daily',
  'Weekend trips "away" by car',
  'Long "rainy" walks with the dog',
]);
const customAnswers = [
  {
    attributeKey: "fit-feel",
    attributeLabel: "Fit",
    valueText: "True to Size – Runs Large",
    numericScale: 4,
  },
  { attributeKey: "skin-type", attributeLabel: "Skin type", valueText: "Combination" },
  { attributeKey: "used-for", attributeLabel: "Used for", valueText: usedFor },
];

const row = (key: string, value: string) => [{ key, label: "Fit", value }];

describe("AttributesEditor with custom question answers", () => {
  it("accepts a hyphenated key and a long multi_choice value, and saves them unchanged", async () => {
    expect(usedFor.length).toBeGreaterThan(80);
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const first = page.items[0];
    if (!first) throw new Error("sample has no decided review");
    const item: DecidedItem = {
      ...first,
      attributes: [
        { attributeKey: "size", attributeLabel: "Size", valueText: "Medium", numericScale: null },
        ...customAnswers.map((answer) => ({ numericScale: null, ...answer })),
      ],
    };
    const setReviewAttributes = vi.fn(async (_id: string, attrs: readonly unknown[]) => [...attrs]);
    const view = mount(<AttributesEditor item={item} />, {
      client: {
        ...sample,
        setReviewAttributes: setReviewAttributes as unknown as typeof sample.setReviewAttributes,
      },
    });
    mounted.push(view);
    const inputs = () => [...view.container.querySelectorAll("input")];
    const saveButton = () => byText<HTMLButtonElement>(view.container, "button", "Save attributes");

    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(inputs().map((input) => input.value)).toEqual([
      "size",
      "Size",
      "Medium",
      ...customAnswers.flatMap((answer) => [
        answer.attributeKey,
        answer.attributeLabel,
        answer.valueText,
      ]),
    ]);

    setValue(inputs()[2] as HTMLInputElement, "Large");
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(saveButton().disabled).toBe(false);
    click(saveButton());
    await settle();

    expect(setReviewAttributes).toHaveBeenCalledTimes(1);
    expect(setReviewAttributes).toHaveBeenCalledWith(item.id, [
      { attributeKey: "size", attributeLabel: "Size", valueText: "Large" },
      ...customAnswers,
    ]);
  });

  it("still refuses a long value that is not a choice list, and a key the shared rule refuses", () => {
    expect(attributeRowsIssue(row("used-for", usedFor))).toBeNull();
    expect(attributeRowsIssue(row("used-for", "x".repeat(81)))).toContain("at most 80 characters");
    expect(attributeRowsIssue(row("-fit", "Small"))).toContain("Keys start with");
    expect(attributeRowsIssue(row("Fit", "Small"))).toContain("Keys start with");
  });
});
