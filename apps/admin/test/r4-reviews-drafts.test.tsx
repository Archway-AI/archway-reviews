// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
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

describe("P2-2 Draft with AI follows the tenant gate", () => {
  it.each(tenants)(
    "is disabled and never calls the AI while the tenant is %s",
    async (_name, tenant) => {
      const item = await publishedItem();
      const draftAiReply = vi.fn(sample.draftAiReply);
      const { container } = show(<ReplyComposer item={item} />, {
        client: { ...sample, draftAiReply },
        tenant,
      });
      const button = byText<HTMLButtonElement>(container, "button", "Draft with AI");
      expect(button.disabled).toBe(true);
      click(button);
      await settle();
      expect(draftAiReply).not.toHaveBeenCalled();
    },
  );

  it("still drafts when the tenant is verified", async () => {
    const item = await publishedItem();
    const draftAiReply = vi.fn(sample.draftAiReply);
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply },
      tenant: { state: "verified", store, tenantId: "t1" },
    });
    click(byText(container, "button", "Draft with AI"));
    await settle();
    expect(draftAiReply).toHaveBeenCalledOnce();
    expect(textareaByLabel(container, "Your reply").value).not.toBe("");
  });
});

describe("P2-9 late replies never erase a newer draft", () => {
  it("keeps text edited while a reply is sending", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["postReply"]>>>();
    const postReply = vi.fn(() => gate.promise);
    const { container } = show(<ReplyComposer item={item} />, { client: { ...sample, postReply } });
    const field = textareaByLabel(container, "Your reply");
    setValue(field, "Thanks for the kind words.");
    click(byText(container, "button", "Send reply"));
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
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, postReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Your reply");
    setValue(field, "Thanks for the kind words.");
    click(byText(container, "button", "Send reply"));
    gate.resolve({ id: "reply-1", reviewId: item.id, shownOnSite: true, emailed: false });
    await settle();
    expect(field.value).toBe("");
  });

  it("keeps text edited while an AI draft is loading", async () => {
    const item = await publishedItem();
    const gate = deferred<Awaited<ReturnType<ReviewsAdminClient["draftAiReply"]>>>();
    const { container } = show(<ReplyComposer item={item} />, {
      client: { ...sample, draftAiReply: () => gate.promise },
    });
    const field = textareaByLabel(container, "Your reply");
    click(byText(container, "button", "Draft with AI"));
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
    const field = textareaByLabel(container, "Your reply");
    setValue(field, "Starting point");
    click(byText(container, "button", "Draft with AI"));
    gate.resolve({ ...(await sample.draftAiReply(item.id)), draftBody: "Machine wording." });
    await settle();
    expect(field.value).toBe("Machine wording.");
    expect(container.textContent).toContain("AI draft — review before sending");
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
