// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminConfigApplyInput,
  type AdminConfigDiffPlan,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { describeError } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import { CollectView } from "../src/studio/views/CollectView.tsx";
import {
  OneOffRequestCard,
  oneOffOutcome,
  oneOffRequestInput,
  validateOneOffRequest,
} from "../src/studio/views/OneOffRequest.tsx";
import { RatingsExport } from "../src/studio/views/reviews/RatingsExport.tsx";
import {
  applyFieldsFor,
  ConfigPanel,
  plannedRemovals,
} from "../src/studio/views/settings/ConfigPanel.tsx";
import {
  byText,
  click,
  mount,
  optionLabels,
  runtimeFor,
  setValue,
  settle,
} from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => mounted.splice(0).forEach((view) => view.unmount()));

const labelled = <T extends HTMLElement>(root: ParentNode, label: string): T => {
  const target = [...root.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const id = target?.getAttribute("for");
  const el = id ? root.querySelector<T>(`[id="${id}"]`) : null;
  if (!el) throw new Error(`No control labelled ${label}`);
  return el;
};

async function planWith(removed: boolean): Promise<AdminConfigDiffPlan> {
  const sample = createSampleReviewsAdminClient();
  const doc = (await sample.exportConfigV1()).config;
  const plan = await sample.diffConfigV1(doc);
  return removed
    ? {
        ...plan,
        prune: true,
        has_changes: true,
        summary: { ...plan.summary, delete: 1 },
        operations: [
          ...plan.operations,
          { resource: "custom_questions", action: "delete", before: {}, after: null },
        ],
      }
    : { ...plan, has_changes: true };
}
function capture() {
  const blobs: Blob[] = [];
  const names: string[] = [];
  const create = vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    blobs.push(blob as Blob);
    return "blob:csv";
  });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  return { blobs, names, restore: () => (create.mockRestore(), anchorClick.mockRestore()) };
}
function showCard(client: Parameters<typeof runtimeFor>[0]) {
  const view = mount(<OneOffRequestCard />, { client });
  mounted.push(view);
  return view;
}
async function fillOneOff(root: HTMLElement, to = "buyer@example.com", productId = "p-1") {
  setValue(labelled<HTMLInputElement>(root, "Customer email"), to);
  setValue(labelled<HTMLInputElement>(root, "Product ID or SKU"), productId);
  await settle();
}
function show(
  client: Parameters<typeof runtimeFor>[0],
  tab: "requests" | "sms",
  archwayIntegrationsEnabled = true,
) {
  const runtime = {
    ...runtimeFor(client),
    session: sampleStudioSession({ archwayIntegrationsEnabled }),
    location: { route: "collect", tab, focus: false, embedded: false },
  } as ReturnType<typeof runtimeFor>;
  const view = mount(<CollectView />, { runtime });
  mounted.push(view);
  return view;
}

async function openConfigDialog(removed: boolean) {
  const applyConfigV1 = vi.fn(async (_input: AdminConfigApplyInput) => ({}) as never);
  const sample = createSampleReviewsAdminClient();
  const plan = await planWith(removed);
  const view = mount(<ConfigPanel />, {
    client: { ...sample, diffConfigV1: async () => plan, applyConfigV1 },
  });
  mounted.push(view);
  await settle();
  click(byText(view.container, "button", "Check"));
  await settle();
  click(byText(view.container, "button", "Save"));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  return { applyConfigV1, dialog, plan };
}

describe("describeError for a destructive apply", () => {
  it("tells the person to confirm, not that they lack permission", () => {
    const copy = describeError(
      new ReviewsAdminApiError(403, "DESTRUCTIVE_NOT_AUTHORIZED", "refused"),
    );
    expect(copy).toEqual({
      title: "Confirm the removals first",
      description: "This change removes settings. Tick the confirmation and apply again.",
    });
    expect(describeError(new ReviewsAdminApiError(403, "http_error", "no")).title).toBe(
      "You don't have permission for this",
    );
  });
});

describe("ConfigPanel removals", () => {
  it("shows no confirmation for a plan that removes nothing, and applies as before", async () => {
    const { applyConfigV1, dialog, plan } = await openConfigDialog(false);
    expect(dialog.querySelector("[data-config-removals]")).toBeNull();
    click(byText(dialog, "button", "Apply"));
    await settle();
    expect(applyConfigV1).toHaveBeenCalledTimes(1);
    const sent = applyConfigV1.mock.calls[0]![0];
    expect(sent).toMatchObject({ dryRun: false, planHash: plan.plan_hash });
    expect(sent).not.toHaveProperty("authorizeDestructive");
    expect(sent).not.toHaveProperty("prune");
  });

  it("keeps Apply disabled until the removals are confirmed, then sends the flags", async () => {
    const { applyConfigV1, dialog, plan } = await openConfigDialog(true);
    const notice = dialog.querySelector("[data-config-removals]")!;
    expect(notice.textContent).toContain("custom questions");
    const apply = byText(dialog, "button", "Apply");
    expect(apply.hasAttribute("disabled")).toBe(true);
    click(apply);
    await settle();
    expect(applyConfigV1).not.toHaveBeenCalled();
    click(notice.querySelector('[role="checkbox"]')!);
    expect(byText(dialog, "button", "Apply").hasAttribute("disabled")).toBe(false);
    click(byText(dialog, "button", "Apply"));
    await settle();
    expect(applyConfigV1).toHaveBeenCalledTimes(1);
    expect(applyConfigV1.mock.calls[0]![0]).toMatchObject({
      dryRun: false,
      planHash: plan.plan_hash,
      prune: true,
      authorizeDestructive: true,
    });
  });

  it("derives the removals and flags from the plan alone", async () => {
    const safe = await planWith(false);
    const destructive = await planWith(true);
    expect(plannedRemovals(safe)).toEqual([]);
    expect(plannedRemovals(destructive)).toEqual(["custom questions"]);
    expect(applyFieldsFor(safe, true)).toEqual({});
    expect(applyFieldsFor(destructive, false)).toEqual({});
    expect(applyFieldsFor(destructive, true)).toEqual({ prune: true, authorizeDestructive: true });
  });
});

describe("RatingsExport CSV", () => {
  const options = { state: "published", offset: 0, limit: 25 } as const;

  it("downloads the API's CSV as a .csv file with the list's filters", async () => {
    const exportReviewsCsv = vi.fn(async () => "review_id,rating\r\nr1,5\r\n");
    const files = capture();
    try {
      const view = mount(
        <RatingsExport
          client={{ ...createSampleReviewsAdminClient(), exportReviewsCsv }}
          options={{ ...options, buyer: "verified" }}
          total={1}
        />,
      );
      mounted.push(view);
      click(byText(view.container, "button", "Export CSV"));
      await settle();
      expect(exportReviewsCsv).toHaveBeenCalledWith({ state: "published", buyer: "verified" });
      expect(files.names).toEqual(["reviews-published.csv"]);
      expect(files.blobs[0]!.type).toBe("text/csv");
      expect(await files.blobs[0]!.text()).toBe("review_id,rating\r\nr1,5\r\n");
      expect(view.container.textContent).toContain("Exported a CSV for 1 matching reviews.");
    } finally {
      files.restore();
    }
  });

  it.each([
    [403, "Only a store lead can export review data."],
    [413, "Too many matches for one file. Narrow the filters and try again."],
    [500, "Could not export review data. Try again."],
  ])("explains a %s failure and downloads nothing", async (status, message) => {
    const exportReviewsCsv = vi.fn(async () => {
      throw new ReviewsAdminApiError(status, "http_error", "failed");
    });
    const files = capture();
    try {
      const view = mount(
        <RatingsExport
          client={{ ...createSampleReviewsAdminClient(), exportReviewsCsv }}
          options={options}
          total={3}
        />,
      );
      mounted.push(view);
      click(byText(view.container, "button", "Export CSV"));
      await settle();
      expect(view.container.textContent).toContain(message);
      expect(files.blobs).toHaveLength(0);
    } finally {
      files.restore();
    }
  });

  it("works against the sample client, with one row per matching review", async () => {
    const sample = createSampleReviewsAdminClient();
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const csv = await sample.exportReviewsCsv({ state: "published" });
    const lines = csv.trimEnd().split("\r\n");
    expect(lines[0]).toContain("review_id");
    expect(lines.length).toBeGreaterThan(1);
    expect(csv.split("\r\n")[0]!.split(",")).toHaveLength(10);
    expect(csv).toContain(page.items[0]!.id);
  });
});

describe("one-off request validation", () => {
  it("flags a bad email, a bad product id and a long order number", () => {
    expect(
      validateOneOffRequest({ to: "nope", productId: "a b", orderId: "x".repeat(129) }),
    ).toEqual({
      to: "Enter one email address, like name@example.com.",
      productId: "Use up to 128 letters, numbers and _ : . / - only.",
      orderId: "Use 128 characters or fewer.",
    });
    expect(validateOneOffRequest({ to: "", productId: "", orderId: "" })).toEqual({});
  });

  it("trims the input and leaves out a blank order number", () => {
    expect(oneOffRequestInput({ to: " a@b.test ", productId: " p-1 ", orderId: "  " })).toEqual({
      to: "a@b.test",
      productId: "p-1",
    });
  });
});

describe("one-off request outcomes", () => {
  it.each([
    ["queued", true, "Review request queued for b@example.com."],
    ["duplicate", false, "b@example.com already has a review request for this order"],
    ["suppressed", false, "Email to b@example.com is suppressed"],
    ["opted_out", false, "b@example.com opted out of review requests"],
    ["no_consent", false, "only ask buyers who accepted marketing email"],
    ["mail_not_configured", false, "Email sending is not set up for this store yet"],
    ["something_new", false, "No review request was scheduled for b@example.com."],
  ] as const)("says what %s means in words", (status, queued, words) => {
    const text = oneOffOutcome("b@example.com", { requestId: "r", status, queued });
    expect(text).toContain(words);
    expect(text).not.toContain(`(${status})`);
    if (status !== "queued") expect(text).not.toContain("_");
  });
});

describe("one-off request card", () => {
  it("sends a one-off request, shows the result and clears the customer", async () => {
    const sendManualReviewRequest = vi.fn(async () => ({
      requestId: "req-1",
      status: "queued",
      queued: true,
    }));
    const view = showCard({ ...createSampleReviewsAdminClient(), sendManualReviewRequest });
    await settle();
    const send = () => byText<HTMLButtonElement>(view.container, "button", "Schedule request");
    expect(send().disabled).toBe(true);
    await fillOneOff(view.container);
    setValue(labelled<HTMLInputElement>(view.container, "Order number (optional)"), "1001");
    expect(send().disabled).toBe(false);
    click(send());
    await settle();
    expect(sendManualReviewRequest).toHaveBeenCalledWith({
      to: "buyer@example.com",
      productId: "p-1",
      orderId: "1001",
    });
    expect(view.container.querySelector("[data-one-off-result=queued]")?.textContent).toBe(
      "Review request queued for buyer@example.com. It sends on the next worker tick.",
    );
    expect(labelled<HTMLInputElement>(view.container, "Customer email").value).toBe("");
    expect(labelled<HTMLInputElement>(view.container, "Product ID or SKU").value).toBe("p-1");
  });

  it("blocks an invalid email and shows the problem", async () => {
    const sendManualReviewRequest = vi.fn();
    const view = showCard({ ...createSampleReviewsAdminClient(), sendManualReviewRequest });
    await settle();
    await fillOneOff(view.container, "not-an-email");
    expect(view.container.textContent).toContain("Enter one email address");
    expect(byText<HTMLButtonElement>(view.container, "button", "Schedule request").disabled).toBe(
      true,
    );
    expect(sendManualReviewRequest).not.toHaveBeenCalled();
  });

  it("shows the pending state, then the API's error, and keeps what was typed", async () => {
    let fail!: (error: unknown) => void;
    const sendManualReviewRequest = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const view = showCard({ ...createSampleReviewsAdminClient(), sendManualReviewRequest });
    await settle();
    await fillOneOff(view.container);
    click(byText(view.container, "button", "Schedule request"));
    await settle();
    expect(byText<HTMLButtonElement>(view.container, "button", "Scheduling…").disabled).toBe(true);
    await act(async () => fail(new ReviewsAdminApiError(402, "plan_upgrade_required", "plan")));
    const alert = view.container.querySelector("[data-one-off-result=error]")!;
    expect(alert.textContent).toContain("Not included in your plan");
    expect(labelled<HTMLInputElement>(view.container, "Customer email").value).toBe(
      "buyer@example.com",
    );
    expect(byText<HTMLButtonElement>(view.container, "button", "Schedule request").disabled).toBe(
      false,
    );
  });

  it("says so when the API accepts the call but queues nothing", async () => {
    const sendManualReviewRequest = vi.fn(async () => ({
      requestId: "req-2",
      status: "suppressed",
      queued: false,
    }));
    const view = showCard({ ...createSampleReviewsAdminClient(), sendManualReviewRequest });
    await settle();
    await fillOneOff(view.container);
    click(byText(view.container, "button", "Schedule request"));
    await settle();
    expect(view.container.querySelector("[data-one-off-result=suppressed]")?.textContent).toBe(
      "Email to buyer@example.com is suppressed, for example after a bounce or a complaint, so no request was scheduled.",
    );
    expect(labelled<HTMLInputElement>(view.container, "Customer email").value).toBe(
      "buyer@example.com",
    );
  });
});

// The Requests tab renders slowly under happy-dom (about 6s on this host), so give it room.
describe("CollectView sending methods", { timeout: 60_000 }, () => {
  it.each([
    ["requests", "Sending method"],
    ["sms", "Sending method"],
  ] as const)(
    "hides Archway Campaigns on the %s tab only when Archway apps are off",
    async (tab, label) => {
      const choices = async (enabled: boolean) => {
        const view = show(createSampleReviewsAdminClient(), tab, enabled);
        await settle();
        const options = optionLabels(labelled(view.container, label));
        view.unmount();
        mounted.pop();
        return options;
      };
      expect(await choices(true)).toContain("Archway Campaigns");
      const without = await choices(false);
      expect(without).not.toContain("Archway Campaigns");
      expect(without.length).toBeGreaterThan(1);
    },
  );

  it("keeps a saved Archway Campaigns choice visible so the select is never blank", async () => {
    const sample = createSampleReviewsAdminClient();
    const exported = await sample.exportProfile();
    const saved = {
      ...exported,
      profile: {
        ...exported.profile,
        requestPolicy: { ...exported.profile.requestPolicy, senderAdapter: "campaigns" as const },
      },
    };
    const view = show({ ...sample, exportProfile: async () => saved }, "requests", false);
    await settle();
    expect(optionLabels(labelled(view.container, "Sending method"))).toContain("Archway Campaigns");
    expect(view.container.textContent).toContain("One-off review request");
  });
});
