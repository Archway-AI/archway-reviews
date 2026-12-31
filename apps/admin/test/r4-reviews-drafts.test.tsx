// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import type { TenantBinding } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReplyComposer } from "../src/studio/views/reviews/DrawerSections.tsx";
import { QaTab } from "../src/studio/views/reviews/QaTab.tsx";
import {
  byText,
  click,
  deferred,
  mount,
  setValue,
  settle,
  textareaByLabel,
} from "./dom-harness.tsx";

const NOW = new Date("2026-12-01T12:00:00Z");
const store = { name: "Sample store", domain: "sample.myshopify.com", timezone: "UTC" };

const tenants: readonly (readonly [string, TenantBinding])[] = [
  ["mismatch", { state: "mismatch", store, tenantId: "t1", expectedDomain: "other.myshopify.com" }],
  ["verifying", { state: "verifying", store }],
  ["unverified", { state: "unverified", store, error: new Error("offline") }],
];

const sample = createSampleReviewsAdminClient({ now: () => NOW });

async function publishedItem() {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const item = page.items.find((candidate) => candidate.replyCount === 0);
  if (!item) throw new Error("sample has no published review without replies");
  return item;
}

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

function show(...args: Parameters<typeof mount>) {
  const view = mount(...args);
  mounted.push(view);
  return view;
}

describe("P2-2 Draft reply follows the tenant gate", () => {
  it.each(tenants)(
    "is disabled and never calls the AI while the tenant is %s",
    async (_name, tenant) => {
      const item = await publishedItem();
      const draftAiReply = vi.fn(sample.draftAiReply);
      const { container } = show(<ReplyComposer item={item} />, {
        client: { ...sample, draftAiReply },
        tenant,
      });
      const button = byText<HTMLButtonElement>(container, "button", "Draft reply");
      expect(button.disabled).toBe(true);
      click(button);
      await settle();
      expect(draftAiReply).not.toHaveBeenCalled();
    },
  );

  it("turns off public visibility when the operator chooses private email", async () => {
    const item = await publishedItem();
    const { container } = show(<ReplyComposer item={item} />, { client: sample });
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    expect(
      container.querySelector('[aria-label="Show publicly on site"]')?.getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("keeps an attempted private message off the storefront after a lost response", async () => {
    const item = await publishedItem();
    const postReply = vi
      .fn<ReviewsAdminClient["postReply"]>()
      .mockRejectedValue(new Error("lost response"));
    const { container } = show(<ReplyComposer item={item} />, { client: { ...sample, postReply } });
    const draft = textareaByLabel(container, "Reply");
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    setValue(
      container.querySelector<HTMLInputElement>('input[type="email"]')!,
      "buyer@example.test",
    );
    setValue(draft, "Thanks for contacting us privately.");
    const send = () => click(byText(container, "button", "Send email"));
    send();
    await settle();
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    click(container.querySelector('[aria-label="Show publicly on site"]')!);
    setValue(draft, "An updated private response.");
    expect(container.textContent).toContain("Check delivery");
    expect(container.textContent).toContain("Refresh email status");
    expect(byText<HTMLButtonElement>(container, "button", "Send email").dataset.variant).toBe(
      "secondary",
    );
    send();
    await settle();
    expect(postReply.mock.calls.map(([, input]) => [input.shownOnSite, input.emailed])).toEqual([
      [false, true],
      [false, true],
    ]);
    setValue(draft, "");
    expect(container.textContent).not.toContain("Check delivery");
  });

  it("keeps the command through a lost response until the draft is cleared", async () => {
    const item = await publishedItem();
    const postReply = vi
      .fn<ReviewsAdminClient["postReply"]>()
      .mockRejectedValue(new Error("offline"));
    const { container } = show(<ReplyComposer item={item} />, { client: { ...sample, postReply } });
    const draft = textareaByLabel(container, "Reply");
    const send = () => click(byText(container, "button", "Post reply"));
    setValue(draft, "Thanks.");
    send();
    await settle();
    setValue(draft, "Thanks again.");
    send();
    await settle();
    setValue(draft, "");
    setValue(draft, "A new reply.");
    send();
    await settle();
    const ids = postReply.mock.calls.map(([, input]) => input.commandId);
    expect(ids).toHaveLength(3);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("still drafts when the tenant is verified", async () => {
    const item = await publishedItem();
    const draftAiReply = vi.fn(sample.draftAiReply);
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply },
      tenant: { state: "verified", store, tenantId: "t1" },
    });
    click(byText(container, "button", "Draft reply"));
    await settle();
    expect(draftAiReply).toHaveBeenCalledExactlyOnceWith(item.id, {
      revision: item.revisionN,
      decisionId: item.decision.id,
    });
    expect(textareaByLabel(container, "Reply").value).not.toBe("");
  });
});

async function draftReply(draftBody: string) {
  const item = await publishedItem();
  const postReply = vi.fn<ReviewsAdminClient["postReply"]>().mockResolvedValue({
    id: "posted",
    reviewId: item.id,
    shownOnSite: true,
    emailed: false,
  });
  const draftAiReply = vi.fn<ReviewsAdminClient["draftAiReply"]>().mockResolvedValue({
    ...(await sample.draftAiReply(item.id)),
    draftBody,
  });
  const { container, rerender, runtime } = show(<ReplyComposer item={item} />, {
    client: { ...sample, draftAiReply, postReply },
  });
  const button = (name: string) => byText<HTMLButtonElement>(container, "button", name);
  const generate = async () => {
    click(button("Draft reply"));
    await settle();
  };
  await generate();
  return {
    container,
    rerender,
    runtime,
    item,
    draftAiReply,
    postReply,
    generate,
    send: button("Post reply"),
    field: textareaByLabel(container, "Reply"),
    check: () =>
      byText(
        container,
        "label",
        "I checked this reply against the review and our records.",
      ).querySelector('[role="checkbox"]')!,
  };
}

describe("Checking AI replies against the buyer's review", () => {
  it.each([
    "We shipped a replacement yesterday.",
    "تمت إعادة المبلغ بالكامل.",
    "Nous rembourserons les frais de port.",
  ])("requires a human check and an explicit send for %s", async (message) => {
    const { container, postReply, item, send, check, field } = await draftReply(message);
    expect(field.value).toBe(message);
    expect(send.disabled).toBe(true);
    click(send);
    await settle();
    expect(postReply).not.toHaveBeenCalled();
    click(byText(container, "summary", "Compare with the review"));
    expect(container.querySelector("details[open]")?.textContent).toContain(item.body);
    click(check());
    expect(send.disabled).toBe(false);
    expect(postReply).not.toHaveBeenCalled();
    click(send);
    await settle();
    expect(postReply).toHaveBeenCalledExactlyOnceWith(item.id, {
      body: message,
      expectedSource: { revision: item.revisionN, decisionId: item.decision.id },
      shownOnSite: true,
      emailed: false,
      replyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      commandId: expect.any(String),
    });
    expect(textareaByLabel(container, "Reply").value).toBe("");
    expect(container.textContent).not.toContain("Compare with the review");
  });

  it.each([
    [
      "We shipped a replacement yesterday. We also issued a refund.",
      "replacement",
      "refund",
      "shipped",
    ],
    [
      "☕ El reembolso y el envío de un reemplazo están en camino.",
      "reemplazo",
      "reembolso",
      "envío",
    ],
  ])(
    "finds terms to verify without approving or changing %s",
    async (message, replacement, refund, delivery) => {
      const { container, field, send, check, postReply, item, rerender } =
        await draftReply(message);
      for (const [label, term] of [
        ["Find replacement", replacement],
        ["Find refund", refund],
        ["Find delivery", delivery],
      ] as const) {
        click(byText(container, "button", label));
        expect(document.activeElement).toBe(field);
        expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(term);
        expect(send.disabled).toBe(true);
        expect(field.value).toBe(message);
      }
      click(check());
      setValue(field, "Thank you for your feedback.");
      expect(container.textContent).not.toContain("Find refund");
      expect(send.disabled).toBe(true);
      setValue(field, "We refunded the order.");
      expect(container.textContent).toContain("Find refund");
      rerender(
        <ReplyComposer item={{ ...item, decision: { ...item.decision, id: "decision-2" } }} />,
      );
      expect(container.textContent).not.toContain("Find refund");
      expect(postReply).not.toHaveBeenCalled();
    },
  );

  it("uses textarea line endings to select a refund in a multi-line AI draft", async () => {
    const { field, container, send, postReply } = await draftReply(
      "Thanks.\r\nMore details.\rWe issued a refund.",
    );
    click(byText(container, "button", "Find refund"));
    expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe("refund");
    expect(send.disabled).toBe(true);
    expect(postReply).not.toHaveBeenCalled();
  });

  it("drops the check on edits, regeneration and a changed decision, even if words repeat", async () => {
    const message = "We shipped a replacement.";
    const { rerender, item, postReply, send, check, generate, field } = await draftReply(message);
    click(check());
    setValue(field, "We shipped two replacements.");
    setValue(field, message);
    expect(send.disabled).toBe(true);
    click(check());
    expect(send.disabled).toBe(false);
    await generate();
    expect(check().getAttribute("aria-checked")).toBe("false");
    expect(send.disabled).toBe(true);
    click(check());
    rerender(
      <ReplyComposer item={{ ...item, decision: { ...item.decision, id: "decision-2" } }} />,
    );
    expect(send.disabled).toBe(true);
    expect(field.value).toBe(message);
    expect(postReply).not.toHaveBeenCalled();
  });

  it.each(["revision", "decision"])(
    "requires regeneration after a changed %s, even if it reverts",
    async (change) => {
      const { container, item, field, send, check, rerender, generate, draftAiReply, postReply } =
        await draftReply("Thanks.");
      const next =
        change === "revision"
          ? { ...item, revisionN: item.revisionN + 1 }
          : { ...item, decision: { ...item.decision, id: "new-decision" } };
      click(check());
      for (const current of [next, item, next]) {
        rerender(<ReplyComposer item={current} />);
        expect(container.textContent).toContain("Generate a new draft or discard this one.");
        expect(check().getAttribute("aria-checked")).toBe("false");
        expect(check().hasAttribute("disabled")).toBe(true);
        setValue(field, "Edited.");
        click(check());
        click(send);
        expect(send.disabled).toBe(true);
      }
      expect(postReply).not.toHaveBeenCalled();
      await generate();
      const expectedSource = { revision: next.revisionN, decisionId: next.decision.id };
      expect(draftAiReply).toHaveBeenLastCalledWith(item.id, expectedSource);
      expect(send.disabled).toBe(true);
      click(check());
      click(send);
      await settle();
      expect(postReply).toHaveBeenCalledExactlyOnceWith(
        item.id,
        expect.objectContaining({ expectedSource }),
      );
    },
  );

  it.each(["generate", "send"])(
    "refreshes and blocks reapproval after a stale %s refusal",
    async (stage) => {
      const { container, send, check, generate, draftAiReply, postReply, runtime, item } =
        await draftReply("Thanks.");
      const error = new ReviewsAdminApiError(409, "stale_revision", "The review changed.");
      click(check());
      if (stage === "generate") {
        draftAiReply.mockRejectedValueOnce(error);
        await generate();
      } else {
        postReply.mockRejectedValueOnce(error);
        click(send);
        await settle();
      }
      expect(runtime.invalidate).toHaveBeenCalledOnce();
      expect(container.textContent).toContain("The review changed.");
      expect(container.textContent).not.toContain("The last attempt may have succeeded");
      expect(check().hasAttribute("disabled")).toBe(true);
      click(check());
      expect(send.disabled).toBe(true);
      click(byText(container, "button", "Discard draft"));
      setValue(textareaByLabel(container, "Reply"), "Manual reply.");
      click(send);
      await settle();
      expect(postReply).toHaveBeenLastCalledWith(item.id, {
        replyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        commandId: expect.any(String),
        body: "Manual reply.",
        shownOnSite: true,
        emailed: false,
      });
    },
  );

  describe.each([
    {
      reason: "personal information",
      error: new ReviewsAdminApiError(422, "invalid_content", "Redacted", {
        reason: "personal_info_redacted",
      }),
    },
    {
      reason: "erased review",
      error: new ReviewsAdminApiError(404, "not_found", "Not found"),
    },
    {
      reason: "inactive store",
      error: new ReviewsAdminApiError(409, "illegal_transition", "Inactive", {
        reason: "tenant_inactive",
      }),
    },
  ])("unavailable source due to $reason", ({ error }) => {
    it.each(["regenerate", "send"])("withdraws approval on %s refusal", async (stage) => {
      const { container, send, check, generate, draftAiReply, postReply, runtime } =
        await draftReply("Thanks.");
      click(check());
      expect(send.disabled).toBe(false);
      if (stage === "regenerate") {
        draftAiReply.mockRejectedValueOnce(error);
        await generate();
      } else {
        postReply.mockRejectedValueOnce(error);
        click(send);
        await settle();
      }
      expect(runtime.invalidate).toHaveBeenCalledOnce();
      expect(container.textContent).not.toContain("Compare with the review");
      expect(container.textContent).not.toContain("The last attempt may have succeeded");
      expect(
        container.querySelector('[role="checkbox"]:not([aria-label])[aria-checked="true"]'),
      ).toBeNull();
      expect(container.querySelector('[role="checkbox"]:not([aria-label]):enabled')).toBeNull();
      expect(send.disabled).toBe(true);
      click(send);
      await settle();
      expect(postReply).toHaveBeenCalledTimes(stage === "regenerate" ? 0 : 1);
    });

    it("keeps the delivery warning when a private retry loses its source", async () => {
      const { container, send, check, postReply, runtime } = await draftReply("Thanks.");
      click(container.querySelector('[aria-label="Email privately to buyer"]')!);
      setValue(
        container.querySelector<HTMLInputElement>('input[type="email"]')!,
        "buyer@example.test",
      );
      postReply.mockRejectedValueOnce(new Error("lost response")).mockRejectedValueOnce(error);
      click(check());
      click(send);
      await settle();
      expect(runtime.invalidate).toHaveBeenCalledOnce();
      click(send);
      await settle();
      expect(runtime.invalidate).toHaveBeenCalledTimes(2);
      expect(postReply.mock.calls[1]).toEqual(postReply.mock.calls[0]);
      expect(container.textContent).toContain("The last attempt may have succeeded");
      const site = container.querySelector('[aria-label="Show publicly on site"]');
      expect(site?.getAttribute("aria-checked")).toBe("false");
      expect(site?.hasAttribute("disabled")).toBe(true);
      expect(send.disabled).toBe(true);
    });
  });

  it("keeps approval when only the email recipient needs correcting", async () => {
    const { container, send, check, postReply, runtime } = await draftReply("Thanks.");
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    const recipient = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    setValue(recipient, "other@example.test");
    postReply.mockRejectedValueOnce(
      new ReviewsAdminApiError(422, "invalid_content", "Invalid recipient", {
        reason: "recipient_not_review_author",
      }),
    );
    click(check());
    click(send);
    await settle();
    expect(postReply).toHaveBeenCalledOnce();
    expect(runtime.invalidate).not.toHaveBeenCalled();
    expect(check().getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).not.toContain("The last attempt may have succeeded");
    setValue(recipient, "buyer@example.test");
    expect(send.disabled).toBe(false);
  });

  it("refreshes existing reply history after losing a receipt and can recheck without posting", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const item = await publishedItem();
    await client.postReply(item.id, {
      commandId: crypto.randomUUID(),
      body: "Earlier reply.",
      shownOnSite: true,
      emailed: false,
    });
    const postReply = vi.fn<ReviewsAdminClient["postReply"]>(async (id, input) => {
      await client.postReply(id, input);
      throw new Error("Lost response");
    });
    const listReviewReplies = vi.fn(client.listReviewReplies);
    const { container } = show(<ReplyComposer item={{ ...item, replyCount: 1 }} />, {
      client: { ...client, postReply, listReviewReplies },
    });
    await settle();
    const history = container.querySelector("[data-reply-history]")!;
    expect(history.textContent).toContain("Earlier reply.");
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    setValue(
      container.querySelector<HTMLInputElement>('input[type="email"]')!,
      "buyer@example.test",
    );
    listReviewReplies.mockRejectedValueOnce(new Error("Offline"));
    const body = textareaByLabel(container, "Reply");
    setValue(body, "Committed before the connection dropped.");
    click(byText(container, "button", "Send email"));
    await settle();
    expect(listReviewReplies).toHaveBeenCalledTimes(2);
    expect(history.textContent).toContain("Reply history may be out of date");
    click(byText(container, "button", "Refresh history"));
    await settle();
    expect(history.textContent).toContain(body.value);
    expect(history.textContent).toContain("Email requested");
    expect(history.textContent).not.toContain("Emailed to buyer");
    expect(history.textContent).not.toContain("Show on site");
    expect(history.textContent).not.toContain("Reply history may be out of date");
    expect(body.value).toBe("Committed before the connection dropped.");
    expect(container.textContent).toContain("The last attempt may have succeeded");
    expect(postReply).toHaveBeenCalledOnce();

    const pending = deferred<Awaited<ReturnType<ReviewsAdminClient["postReply"]>>>();
    postReply.mockReturnValueOnce(pending.promise);
    click(byText(container, "button", "Send email"));
    await settle();
    expect(postReply.mock.calls[1]).toEqual(postReply.mock.calls[0]);
    expect(container.textContent).toContain("The last attempt may have succeeded");
    expect(history.textContent).toContain("Email requested");
    expect(history.textContent).not.toContain("Show on site");
    pending.reject(new ReviewsAdminApiError(409, "command_conflict", "Already attempted"));
    await settle();
    expect(container.textContent).toContain("The last attempt may have succeeded");
    expect(history.textContent).not.toContain("Show on site");
  });

  it("retains the command UUID and pinned source when an AI reply's receipt is lost", async () => {
    const { container, send, check, item, postReply } = await draftReply("Thanks.");
    postReply.mockRejectedValueOnce(new Error("lost response"));
    click(check());
    click(send);
    await settle();
    expect(container.textContent).toContain("The last attempt may have succeeded");
    click(send);
    await settle();
    const attempts = postReply.mock.calls.map(([, input]) => input);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.commandId).toMatch(/^[0-9a-f-]{36}$/);
    expect(attempts[0]?.expectedSource).toEqual({
      revision: item.revisionN,
      decisionId: item.decision.id,
    });
    expect(attempts[1]).toEqual(attempts[0]);
  });

  it("preserves the delivery warning and privacy lock if a retry is stale after a lost receipt", async () => {
    const { container, send, check, postReply } = await draftReply("Thanks.");
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    setValue(
      container.querySelector<HTMLInputElement>('input[type="email"]')!,
      "buyer@example.test",
    );
    postReply
      .mockRejectedValueOnce(new Error("lost response"))
      .mockRejectedValueOnce(new ReviewsAdminApiError(409, "stale_revision", "Changed"));
    click(check());
    click(send);
    await settle();
    click(send);
    await settle();
    expect(container.textContent).toContain("The last attempt may have succeeded");
    expect(container.textContent).toContain("Discard this draft to start over.");
    expect(byText<HTMLButtonElement>(container, "button", "Draft reply").disabled).toBe(true);
    expect(send.disabled).toBe(true);
    expect(postReply.mock.calls[1]).toEqual(postReply.mock.calls[0]);
  });

  it("leaves manual text intact if the initial generation is stale", async () => {
    const item = await publishedItem();
    const draftAiReply = vi
      .fn<ReviewsAdminClient["draftAiReply"]>()
      .mockRejectedValue(new ReviewsAdminApiError(409, "stale_revision", "Changed"));
    const { container, runtime } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply },
    });
    setValue(textareaByLabel(container, "Reply"), "A manual reply.");
    click(byText(container, "button", "Draft reply"));
    await settle();
    expect(runtime.invalidate).toHaveBeenCalledOnce();
    expect(textareaByLabel(container, "Reply").value).toBe("A manual reply.");
    expect(container.textContent).not.toContain("Discard draft");
    expect(byText<HTMLButtonElement>(container, "button", "Post reply").disabled).toBe(false);
  });

  it("keeps restored AI text under review until the operator discards the draft", async () => {
    const message = "We sent a refund.";
    const { container, send, field, check, postReply } = await draftReply(message);
    click(check());
    setValue(field, "");
    setValue(field, message);
    expect(send.disabled).toBe(true);
    expect(check().getAttribute("aria-checked")).toBe("false");
    click(byText(container, "button", "Discard draft"));
    expect(postReply).not.toHaveBeenCalled();
    const manual = textareaByLabel(container, "Reply");
    expect(manual.value).toBe("");
    setValue(manual, "Thank you for letting us know.");
    expect(send.disabled).toBe(false);
  });

  it("keeps a warning override separate from the check for AI claims", async () => {
    const { container, check, send, postReply, field } = await draftReply(
      "Thank you for your review.",
    );
    setValue(field, "We'll refund you if you change your review.");
    const override = container.querySelector('[aria-label="Send anyway"]')!;
    expect(override.closest("[data-reply-lint]")).toBeNull();
    click(override);
    expect(send.disabled).toBe(true);
    click(check());
    expect(send.disabled).toBe(false);
    click(override);
    expect(send.disabled).toBe(true);
    expect(postReply).not.toHaveBeenCalled();
  });

  it("also requires review for email and keeps it private", async () => {
    const { container, check, send, postReply, item } = await draftReply("We sent a replacement.");
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    setValue(
      container.querySelector<HTMLInputElement>('input[type="email"]')!,
      "buyer@example.test",
    );
    expect(send.disabled).toBe(true);
    click(check());
    expect(postReply).not.toHaveBeenCalled();
    click(send);
    await settle();
    expect(postReply).toHaveBeenCalledExactlyOnceWith(item.id, {
      body: "We sent a replacement.",
      expectedSource: { revision: item.revisionN, decisionId: item.decision.id },
      replyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      commandId: expect.any(String),
      emailed: true,
      recipientEmail: "buyer@example.test",
      shownOnSite: false,
    });
  });

  it("discards a pending draft after the review changes without losing manual text", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["draftAiReply"]>>>();
    const { container, rerender } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Reply");
    setValue(field, "We're checking on your delivery.");
    click(byText(container, "button", "Draft reply"));
    rerender(<ReplyComposer item={{ ...item, body: "My delivery just arrived." }} />);
    gate.resolve(await sample.draftAiReply(item.id));
    await settle();
    expect(field.value).toBe("We're checking on your delivery.");
    expect(container.textContent).not.toContain("Compare with the review");
  });
});

it("checks sample decision IDs and revisions at both boundaries before saving a reply", async () => {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  const item = await publishedItem();
  const source = { revision: item.revisionN, decisionId: item.decision.id };
  const input = { body: "Thanks.", shownOnSite: true, emailed: false };
  const commandId = crypto.randomUUID();
  await expect(client.draftAiReply(item.id, source)).resolves.toMatchObject({
    requiresHumanApproval: true,
  });
  for (const command of [{}, { commandId: "invalid" }]) {
    await expect(
      client.postReply(item.id, { ...input, ...command, expectedSource: source }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_command",
      detail: { field: "commandId" },
    });
  }
  await expect(client.draftAiReply(item.id, { ...source, decisionId: "" })).rejects.toMatchObject({
    status: 400,
  });
  for (const expectedSource of [
    { ...source, revision: source.revision + 1 },
    { ...source, decisionId: "another" },
  ]) {
    const stale = { status: 409, code: "stale_revision" };
    await expect(client.draftAiReply(item.id, expectedSource)).rejects.toMatchObject(stale);
    await expect(
      client.postReply(item.id, { ...input, commandId, expectedSource }),
    ).rejects.toMatchObject(stale);
  }
  expect((await client.listReviewReplies(item.id)).items).toHaveLength(0);
  await client.postReply(item.id, { ...input, commandId, expectedSource: source });
  await expect(
    client.postReply(item.id, {
      ...input,
      commandId,
      expectedSource: { ...source, decisionId: "changed" },
    }),
  ).rejects.toMatchObject({ status: 409, code: "stale_revision" });
  await expect(
    client.postReply(item.id, { ...input, commandId, expectedSource: source }),
  ).rejects.toMatchObject({ status: 409, code: "command_conflict" });
  expect((await client.listReviewReplies(item.id)).items).toHaveLength(1);
});

describe("P2-9 late replies never erase a newer draft", () => {
  it("keeps text edited while a reply is sending", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["postReply"]>>>();
    const postReply = vi.fn(() => gate.promise);
    const { container } = show(<ReplyComposer item={item} />, { client: { ...sample, postReply } });
    const field = textareaByLabel(container, "Reply");
    setValue(field, "Thanks for the kind words.");
    click(byText(container, "button", "Post reply"));
    expect(postReply).toHaveBeenCalledOnce();
    expect(field.readOnly).toBe(true);
    setValue(field, "A second thought entirely.");
    gate.resolve({ id: "reply-1", reviewId: item.id, shownOnSite: true, emailed: false });
    await settle();
    expect(field.value).toBe("A second thought entirely.");
    expect(field.readOnly).toBe(false);
  });

  it("clears the box when nothing changed while sending", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["postReply"]>>>();
    const onPosted = vi.fn();
    const { container } = show(<ReplyComposer item={item} onPosted={onPosted} />, {
      client: { ...sample, postReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Reply");
    setValue(field, "Thanks for the kind words.");
    click(byText(container, "button", "Post reply"));
    gate.resolve({ id: "reply-1", reviewId: item.id, shownOnSite: true, emailed: false });
    await settle();
    expect(field.value).toBe("");
    expect(onPosted).toHaveBeenCalledOnce();
  });

  it("keeps text edited while an AI draft is loading", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["draftAiReply"]>>>();
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Reply");
    click(byText(container, "button", "Draft reply"));
    expect(field.readOnly).toBe(true);
    setValue(field, "My own wording.");
    gate.resolve({ ...(await sample.draftAiReply(item.id)), draftBody: "Machine wording." });
    await settle();
    expect(field.value).toBe("My own wording.");
    expect(container.textContent).not.toContain("AI draft — review before sending");
  });

  it("applies the AI draft when the reply did not change meanwhile", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["draftAiReply"]>>>();
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Reply");
    setValue(field, "Starting point");
    click(byText(container, "button", "Draft reply"));
    gate.resolve({ ...(await sample.draftAiReply(item.id)), draftBody: "Machine wording." });
    await settle();
    expect(textareaByLabel(container, "Reply").value).toBe("Machine wording.");
    expect(container.textContent).toContain("Assistant draft, review before sending");
  });

  it("keeps an answer edited while it is posting", async () => {
    const question = (await sample.listQaQueue({ state: "published" }))[0];
    if (!question) throw new Error("sample has no published question");
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["answerQuestion"]>>>();
    const answerQuestion = vi.fn(() => gate.promise);
    const { container } = show(<QaTab />, {
      client: { ...sample, listQaQueue: async () => [question], answerQuestion },
    });
    await settle();
    const field = textareaByLabel(container, "Your answer");
    setValue(field, "It ships in two days.");
    click(byText(container, "button", "Post answer"));
    expect(answerQuestion).toHaveBeenCalledOnce();
    expect(field.readOnly).toBe(true);
    setValue(field, "Actually, three days.");
    gate.resolve(await sample.answerQuestion(question.id, { body: "ignored" }));
    await settle();
    expect(field.value).toBe("Actually, three days.");
  });

  it("clears the answer when nothing changed while posting", async () => {
    const question = (await sample.listQaQueue({ state: "published" }))[0];
    if (!question) throw new Error("sample has no published question");
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["answerQuestion"]>>>();
    const { container } = show(<QaTab />, {
      client: {
        ...sample,
        listQaQueue: async () => [question],
        answerQuestion: () => gate.promise,
      },
    });
    await settle();
    const field = textareaByLabel(container, "Your answer");
    setValue(field, "It ships in two days.");
    click(byText(container, "button", "Post answer"));
    gate.resolve(await sample.answerQuestion(question.id, { body: "ignored" }));
    await settle();
    expect(field.value).toBe("");
  });
});

it("reports an oldest date only for a complete pending list", async () => {
  const { oldestPending } = await import("../src/studio/views/OverviewView.tsx");
  const dates = [NOW, new Date("2026-11-10T00:00:00Z")];
  expect(oldestPending(dates, 2)).toEqual(dates[1]);
  expect(oldestPending(dates, 3)).toBeNull();
  expect(oldestPending([], 0)).toBeNull();
});
describe("Team templates", () => {
  const previous = [
    { name: "Refund", channel: "private" as const, body: "Te demandaremos." },
    { name: "Thanks", channel: "public" as const, body: "Gracias." },
    { name: "Delivery", channel: "public" as const, body: "Eres un mentiroso." },
  ];

  it("withholds flagged drafts and saves all lead corrections together without sending", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates").mockResolvedValue({
      version: 4,
      templates: previous,
      canManage: true,
    });
    const write = vi
      .spyOn(client, "setReplyTemplates")
      .mockImplementation(async (input) => ({ ...input, version: 5, canManage: true }));
    const post = vi.spyOn(client, "postReply");
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    const button = (name: string) => byText<HTMLButtonElement>(container, "button", name);
    const insertions = () =>
      [...container.querySelectorAll("button")].filter((b) => b.textContent === "Use draft");
    click(button("Open reply templates"));
    await settle();
    expect(insertions()).toHaveLength(1);
    const a = textareaByLabel(container, "Revise Refund");
    const b = textareaByLabel(container, "Revise Delivery");
    expect(a.value).toBe(previous[0]!.body);
    expect(b.value).toBe(previous[2]!.body);
    const save = button("Save corrected templates");
    expect(save.disabled).toBe(true);
    setValue(a, "Gracias por escribir.");
    expect(save.disabled).toBe(true);
    setValue(b, "Please contact buyer@example.org");
    expect(save.disabled).toBe(true);
    setValue(b, "Gracias por la información.");
    expect(save.disabled).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(insertions()).toHaveLength(1);
    click(save);
    await settle();
    expect(write).toHaveBeenCalledExactlyOnceWith({
      version: 4,
      templates: [
        { ...previous[0], body: "Gracias por escribir." },
        previous[1],
        { ...previous[2], body: "Gracias por la información." },
      ],
    });
    expect(insertions()).toHaveLength(3);
    click(button("Use draft"));
    expect(textareaByLabel(container, "Reply").value).toBe("Gracias por escribir.");
    expect(container.textContent).toContain("Private email only.");
    expect(post).not.toHaveBeenCalled();
  });

  it.each([403, 409])("does not unlock corrections after a rejected save (%s)", async (status) => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates")
      .mockResolvedValueOnce({ version: 4, templates: previous, canManage: true })
      .mockResolvedValue({ version: 5, templates: [previous[1]!], canManage: false });
    const write = vi
      .spyOn(client, "setReplyTemplates")
      .mockRejectedValue(new ReviewsAdminApiError(status, "rejected", "Save refused"));
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    const button = (name: string) => byText<HTMLButtonElement>(container, "button", name);
    click(button("Open reply templates"));
    await settle();
    setValue(textareaByLabel(container, "Revise Refund"), "First correction");
    setValue(textareaByLabel(container, "Revise Delivery"), "Second correction");
    click(button("Save corrected templates"));
    await settle();
    if (status === 409) {
      expect(button("Save corrected templates").disabled).toBe(true);
      expect(button("Use draft").disabled).toBe(true);
      click(button("Discard edit and reload"));
    } else {
      expect(container.textContent).not.toContain("Revise Refund");
      click(button("Open reply templates"));
    }
    await settle();
    expect(container.textContent).not.toContain("Revise");
    expect(container.textContent).not.toContain("Edit template");
    click(button("Use draft"));
    expect(textareaByLabel(container, "Reply").value).toBe("Gracias.");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("explains an entirely withheld library without inviting a moderator to choose", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates").mockResolvedValue({
      version: 4,
      templates: [previous[0]!],
      canManage: false,
    });
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    click(byText(container, "button", "Open reply templates"));
    await settle();
    expect(container.textContent).toContain("Ask a store lead");
    expect(container.textContent).not.toContain("Choose a draft");
    expect(container.textContent).not.toContain("Use draft");
    expect(container.textContent).not.toContain(previous[0]!.body);
  });

  it("keeps only safe drafts available to a moderator reading an older library", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates").mockResolvedValue({
      version: 4,
      templates: previous,
      canManage: false,
    });
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    click(byText(container, "button", "Open reply templates"));
    await settle();
    expect(container.textContent).toContain("Ask a store lead");
    expect(container.textContent).toContain("Choose a draft");
    expect(container.textContent).not.toContain(previous[0]!.body);
    expect(container.textContent).not.toContain(previous[2]!.body);
    expect(container.textContent).not.toContain("Revise");
    click(byText(container, "button", "Use draft"));
    expect(textareaByLabel(container, "Reply").value).toBe("Gracias.");
  });
  it("explains the draft lock before the first disabled template", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates").mockResolvedValue({
      version: 1,
      canManage: false,
      templates: [{ name: "Thanks", channel: "public", body: "Thank you." }],
    });
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    setValue(textareaByLabel(container, "Reply"), "Unfinished");
    click(byText(container, "button", "Open reply templates"));
    await settle();
    expect(byText<HTMLButtonElement>(container, "button", "Use draft").disabled).toBe(true);
    expect(container.textContent).toMatch(
      /Clear your draft before inserting a template\.[\s\S]*Use draft/,
    );
  });

  it("creates a private draft, requires a new recipient, and only sends on explicit action", async () => {
    const client = createSampleReviewsAdminClient();
    const postReply = vi.spyOn(client, "postReply");
    const item = await publishedItem();
    const { container } = show(<ReplyComposer item={item} />, { client });
    const button = (name: string) => byText<HTMLButtonElement>(container, "button", name);
    click(button("Open reply templates"));
    await settle();
    click(button("New template"));
    setValue(container.querySelector<HTMLInputElement>('input[maxlength="48"]')!, "Delivery");
    setValue(textareaByLabel(container, "Template text"), "Thanks for letting us know.");
    click(container.querySelector('input[type="checkbox"]')!);
    click(button("Save team template"));
    await settle();
    expect(await client.getReplyTemplates()).toMatchObject({
      version: 1,
      templates: [{ name: "Delivery", channel: "private" }],
    });
    const draft = textareaByLabel(container, "Reply");
    setValue(draft, "Unfinished");
    expect(button("Use draft").disabled).toBe(true);
    setValue(draft, "");
    click(button("Use draft"));
    expect(draft.value).toBe("Thanks for letting us know.");
    expect(container.textContent).toContain("Private email only.");
    click(container.querySelector('[aria-label="Show publicly on site"]')!);
    expect(button("Send email").disabled).toBe(true);
    expect(postReply).not.toHaveBeenCalled();
    setValue(
      container.querySelector<HTMLInputElement>('input[type="email"]')!,
      "buyer@example.org",
    );
    click(button("Send email"));
    expect(postReply).toHaveBeenCalledExactlyOnceWith(item.id, {
      replyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      commandId: expect.any(String),
      body: draft.value,
      shownOnSite: false,
      emailed: true,
      recipientEmail: "buyer@example.org",
    });
    await settle();
    expect(container.querySelector<HTMLInputElement>('input[type="email"]')!.value).toBe("");
    click(button("Remove template"));
    click(button("Remove for everyone"));
    await settle();
    expect((await client.getReplyTemplates()).templates).toEqual([]);
  });
  it("makes public drafts available to a moderator without management controls", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "getReplyTemplates").mockResolvedValue({
      version: 1,
      canManage: false,
      templates: [{ name: "Thanks", channel: "public", body: "Thanks for the feedback." }],
    });
    const postReply = vi.spyOn(client, "postReply");
    const { container } = show(<ReplyComposer item={await publishedItem()} />, { client });
    click(byText(container, "button", "Open reply templates"));
    await settle();
    expect(container.textContent).not.toContain("New template");
    expect(container.textContent).not.toContain("Edit template");
    click(byText(container, "button", "Use draft"));
    expect(textareaByLabel(container, "Reply").value).toBe("Thanks for the feedback.");
    expect(container.textContent).toContain("Visible publicly on the storefront");
    expect(postReply).not.toHaveBeenCalled();
  });
  it.each(tenants)("does not expose template text while the store is %s", async (_, tenant) => {
    const { container } = show(<ReplyComposer item={await publishedItem()} />, {
      client: sample,
      tenant,
    });
    expect(container.textContent).not.toContain("Open reply templates");
  });
});

it("keeps a failed draft beside the reply without repeating the warning", async () => {
  const item = await publishedItem();
  const { container, runtime } = show(<ReplyComposer item={item} />, {
    client: {
      ...sample,
      draftAiReply: async () => {
        throw new ReviewsAdminApiError(503, "unavailable", "offline");
      },
    },
  });
  const field = textareaByLabel(container, "Reply");
  setValue(field, "Thanks for the feedback.");
  click(byText(container, "button", "Draft reply"));
  await settle();
  expect(field.value).toBe("Thanks for the feedback.");
  expect(container.textContent).toContain("Could not draft a reply.");
  expect(runtime.notify).not.toHaveBeenCalled();
});
