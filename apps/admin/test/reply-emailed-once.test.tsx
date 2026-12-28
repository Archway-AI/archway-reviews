// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminReviewReplyPage,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReplyComposer } from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, setValue, settle, textareaByLabel } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Reply = AdminReviewReplyPage["items"][number];
const NOTICE = "The email was sent. The reply may not be on your site.";

describe("an emailed reply that is not on the site", () => {
  it("shows the saved status on reopen without resending or publishing pending email", async () => {
    const [first] = (await sample.listDecidedReviews({ state: "published", limit: 1 })).items;
    if (!first) throw new Error("sample has no published review");
    const postReply = vi.fn();
    const showReply = vi.fn();
    const legacy = {
      id: "legacy",
      emailed: true,
      shownOnSite: false,
      body: "Earlier",
      createdAt: new Date(),
    };
    const items: Reply[] = [
      legacy,
      ...(["unconfirmed", "queued", "accepted"] as const).map((emailStatus) => ({
        ...legacy,
        id: emailStatus,
        emailStatus,
      })),
    ];
    const view = mount(
      <ReplyComposer item={{ ...first, replyCount: items.length, unconfirmedEmail: true }} />,
      {
        client: {
          ...sample,
          postReply,
          showReply,
          listReviewReplies: async () => ({ items, total: items.length, offset: 0, limit: 20 }),
        },
      },
    );
    mounted.push(view);
    await settle();
    const row = (id: string) => view.container.querySelector(`[data-reply="${id}"]`)?.textContent;
    expect(row("legacy")).toContain("Email status unavailable");
    expect(row("legacy")).not.toContain("Accepted by email service");
    expect(row("legacy")).toContain("Show on site");
    expect(row("unconfirmed")).toContain("Email status unconfirmed");
    expect(row("unconfirmed")).not.toContain("Show on site");
    expect(row("unconfirmed")).not.toContain("Emailed");
    expect(row("unconfirmed")).not.toContain("Accepted by email service");
    expect(row("accepted")).toContain("Accepted by email service");
    expect(row("queued")).toContain("Queued for email");
    expect(row("queued")).toContain("Show on site");
    expect(row("queued")).not.toContain("Accepted by email service");
    expect(view.container.textContent).toContain("Check delivery before sending another reply");
    click(byText(view.container, "button", "Refresh email status"));
    await settle();
    expect(view.runtime.invalidate).toHaveBeenCalledOnce();
    expect(postReply).not.toHaveBeenCalled();
    expect(showReply).not.toHaveBeenCalled();
  });

  it("warns when the provider response was lost even if no reply body remains", async () => {
    const [first] = (await sample.listDecidedReviews({ state: "published", limit: 1 })).items;
    if (!first) throw new Error("sample has no published review");
    const view = mount(
      <ReplyComposer item={{ ...first, replyCount: 0, unconfirmedEmail: true }} />,
      { client: sample },
    );
    mounted.push(view);
    await settle();
    expect(view.container.textContent).toContain("Check delivery before sending another reply");
    expect(view.container.querySelector("[data-reply-history]")).toBeNull();
  });

  it.each([false, true])(
    "requires a destination when uncertainty is known at mount or refresh (%s)",
    async (onOpen) => {
      const [first] = (await sample.listDecidedReviews({ state: "published", limit: 1 })).items;
      if (!first) throw new Error("sample has no published review");
      const postReply = vi.fn();
      const composer = (unconfirmedEmail: boolean) => (
        <ReplyComposer item={{ ...first, replyCount: 0, unconfirmedEmail }} />
      );
      const view = mount(composer(onOpen), { client: { ...sample, postReply } });
      mounted.push(view);
      await settle();
      const { container } = view;
      const send = (label: "Post reply" | "Send email") =>
        byText<HTMLButtonElement>(container, "button", label);
      setValue(textareaByLabel(container, "Reply"), "Please check the status of this request.");
      if (!onOpen) {
        expect(send("Post reply").disabled).toBe(false);
        view.rerender(composer(true));
        await settle();
      }
      expect(container.textContent).toContain("Choose where to send this reply");
      expect(send("Post reply").disabled).toBe(true);
      view.rerender(composer(false));
      await settle();
      expect(send("Post reply").disabled).toBe(true);
      expect(postReply).not.toHaveBeenCalled();
      click(container.querySelector('[aria-label="Show publicly on site"]') as Element);
      expect(send("Post reply").disabled).toBe(false);
    },
  );

  it.each(["complete", "clear"])("releases the previous public choice after %s", async (end) => {
    const [first] = (await sample.listDecidedReviews({ state: "published", limit: 1 })).items;
    if (!first) throw new Error("sample has no published review");
    const postReply = vi.fn().mockResolvedValue({ id: "one", emailed: false, shownOnSite: true });
    const composer = (unconfirmedEmail: boolean) => (
      <ReplyComposer item={{ ...first, replyCount: 0, unconfirmedEmail }} />
    );
    const view = mount(composer(false), { client: { ...sample, postReply } });
    mounted.push(view);
    await settle();
    const { container } = view;
    const body = () => textareaByLabel(container, "Reply");
    const send = (label: "Post reply" | "Send email") =>
      byText<HTMLButtonElement>(container, "button", label);
    setValue(body(), "Thank you.");
    if (end === "complete") {
      click(send("Post reply"));
      await settle();
      expect(postReply).toHaveBeenCalledOnce();
    } else {
      const toggle = container.querySelector('[aria-label="Show publicly on site"]') as Element;
      click(toggle);
      click(toggle);
      setValue(body(), "");
    }
    expect(body().value).toBe("");
    view.rerender(composer(true));
    await settle();
    setValue(body(), "Follow up privately.");
    expect(send("Post reply").disabled).toBe(true);
    expect(container.textContent).toContain("Choose where to send this reply");
  });

  it("is reported as such, and can be shown on the site without another email", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const first = page.items[0];
    if (!first) throw new Error("sample has no published review");
    const item = { ...first, replyCount: 3 };

    const at = new Date("2026-11-30T12:00:00Z");
    const replies: Reply[] = [
      { id: "site", body: "Thanks.", shownOnSite: true, emailed: false, createdAt: at },
      {
        id: "mail",
        body: "Sorry.",
        shownOnSite: false,
        emailed: true,
        emailStatus: "accepted",
        createdAt: at,
      },
      { id: "older", body: "We can help.", shownOnSite: false, emailed: true, createdAt: at },
    ];
    const listReviewReplies = async () => ({
      items: replies.map((reply) => ({ ...reply })),
      total: replies.length,
      limit: 20,
      offset: 0,
    });
    const postReply = vi.fn(async () => ({
      id: "mail",
      reviewId: item.id,
      shownOnSite: false,
      emailed: true,
      notice: NOTICE,
    }));
    const showReply = vi.fn(async (reviewId: string, replyId: string) => {
      const index = replies.findIndex((reply) => reply.id === replyId);
      if (index < 0) throw new Error("Unknown reply");
      replies[index] = { ...replies[index]!, shownOnSite: true };
      return {
        ...replies[index],
        reviewId,
        id: replyId,
        authorId: "person",
        postedAt: at,
        editedAt: null,
      };
    });
    const client = { ...sample, listReviewReplies, postReply, showReply };
    const view = mount(<ReplyComposer item={item} />, {
      client: client as Partial<ReviewsAdminClient>,
    });
    mounted.push(view);
    await settle();
    const { container, runtime } = view;
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`[data-reply="${id}"]`) as HTMLElement;

    setValue(textareaByLabel(container, "Reply"), "Sorry.");
    click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    expect(container.textContent).toContain("Private email to the buyer only");
    click(container.querySelector('[aria-label="Show publicly on site"]') as Element);
    expect(container.textContent).toContain("Visible publicly and emailed to the buyer");
    setValue(container.querySelector('input[type="email"]') as HTMLInputElement, "sam@example.com");
    expect(container.textContent).toContain(
      "Keep replies factual. Avoid legal threats, personal accusations, or offers to change a review.",
    );
    const show = container.querySelector('[aria-label="Show publicly on site"]')!;
    click(show);
    expect(byText<HTMLButtonElement>(container, "button", "Send email").disabled).toBe(false);
    click(show);
    click(byText(container, "button", "Post and email"));
    await settle();

    expect(postReply).toHaveBeenCalledExactlyOnceWith(item.id, {
      body: "Sorry.",
      shownOnSite: true,
      emailed: true,
      recipientEmail: "sam@example.com",
      replyId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(row("mail").querySelector('[data-reply-notice="mail"]')?.textContent).toBe(NOTICE);
    expect(runtime.notify).not.toHaveBeenCalledWith({ tone: "ok", title: "Reply sent" });
    expect(row("site").textContent).not.toContain("Show on site");

    click(byText(row("mail"), "button", "Show on site"));
    await settle();

    // It cannot be taken back, so the first click only asks.
    expect(showReply).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Everyone will be able to read it",
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "cannot be taken off again on its own",
    );
    click(byText(document.body, "button", "Cancel"));
    await settle();
    expect(showReply).not.toHaveBeenCalled();

    click(byText(row("older"), "button", "Show on site"));
    click(byText(document.querySelector("[role=dialog]")!, "button", "Show on site"));
    await settle();
    expect(showReply).toHaveBeenCalledExactlyOnceWith(item.id, "older");
    expect(row("older").textContent).toContain("Shown on site");
    expect(row("mail").querySelector('[data-reply-notice="mail"]')?.textContent).toBe(NOTICE);

    click(byText(row("mail"), "button", "Show on site"));
    click(byText(document.querySelector("[role=dialog]")!, "button", "Show on site"));
    await settle();

    expect(showReply).toHaveBeenCalledTimes(2);
    expect(showReply).toHaveBeenLastCalledWith(item.id, "mail");
    expect(postReply).toHaveBeenCalledOnce();
    expect(row("mail").textContent).toContain("Shown on site · Accepted by email service");
    expect(row("mail").textContent).not.toContain("Show on site");
    expect(container.querySelector("[data-reply-notice]")).toBeNull();
  });

  it("keeps each site warning when a later draft succeeds or fails", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 1 });
    const item = page.items[0]!;
    const postReply = vi
      .fn()
      .mockResolvedValueOnce({ id: "one", emailed: true, shownOnSite: false, notice: NOTICE })
      .mockResolvedValueOnce({ id: "two", emailed: true, shownOnSite: false, notice: NOTICE })
      .mockResolvedValueOnce({ id: "three", emailed: true, shownOnSite: true })
      .mockRejectedValueOnce(new Error("No response"));
    const view = mount(<ReplyComposer item={item} />, { client: { ...sample, postReply } });
    mounted.push(view);
    await settle();
    const { container } = view;
    click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    click(container.querySelector('[aria-label="Show publicly on site"]') as Element);
    for (const draft of ["First", "Second", "Third", "Fourth"]) {
      setValue(textareaByLabel(container, "Reply"), draft);
      setValue(
        container.querySelector('input[type="email"]') as HTMLInputElement,
        "sam@example.com",
      );
      click(byText(container, "button", "Post and email"));
      await settle();
    }
    expect(postReply).toHaveBeenCalledTimes(4);
    expect(container.querySelector('[data-reply-notice="one"]')?.textContent).toBe(NOTICE);
    expect(container.querySelector('[data-reply-notice="two"]')?.textContent).toBe(NOTICE);
    expect(container.querySelectorAll("[data-reply-notice]")).toHaveLength(2);
    expect(container.textContent).toContain("The last attempt may have succeeded.");
  });

  it("retires an uncertain delivery after history confirms it, even on the next page", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 1 });
    const item = { ...page.items[0]!, replyCount: 0 };
    const confirmed = {
      id: "confirmed",
      body: "Confirmed reply",
      shownOnSite: true,
      emailed: true,
      createdAt: new Date("2026-11-30T12:00:00Z"),
    };
    const postReply = vi.fn(async () => ({
      id: confirmed.id,
      shownOnSite: false,
      emailed: true,
      notice: NOTICE,
    }));
    const history = [confirmed, { ...confirmed, id: "other", body: "Earlier reply" }];
    const listReviewReplies = async (_id: string, { offset = 0 } = {}) => ({
      items: history.slice(offset, offset + 1),
      total: history.length,
      limit: 1,
      offset,
    });
    const view = mount(<ReplyComposer item={item} />, {
      client: { ...sample, postReply, listReviewReplies },
    });
    mounted.push(view);
    const { container } = view;
    await settle();
    setValue(textareaByLabel(container, "Reply"), confirmed.body);
    click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    click(container.querySelector('[aria-label="Show publicly on site"]') as Element);
    setValue(container.querySelector('input[type="email"]') as HTMLInputElement, "sam@example.com");
    click(byText(container, "button", "Post and email"));
    await settle();
    expect(container.querySelector('[data-reply="confirmed"]')?.textContent).toContain(
      "Shown on site",
    );
    expect(container.querySelector("[data-reply-notice]")).toBeNull();
    click(byText(container, "button", "Next"));
    await settle();
    expect(container.textContent).toContain("Earlier reply");
    expect(container.querySelector("[data-reply-notice]")).toBeNull();
    expect(postReply).toHaveBeenCalledOnce();
  });
});

describe("an emailed reply on a review that is not published", () => {
  it.each(["unpublished", "rejected"] as const)(
    "has no Show on site button (%s)",
    async (state) => {
      const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
      const first = page.items[0];
      if (!first) throw new Error("sample has no published review");
      const at = new Date("2026-11-30T12:00:00Z");
      const listReviewReplies = async () => ({
        items: [{ id: "mail", body: "Sorry.", shownOnSite: false, emailed: true, createdAt: at }],
        total: 1,
        limit: 20,
        offset: 0,
      });
      const view = mount(<ReplyComposer item={{ ...first, state, replyCount: 1 }} />, {
        client: { ...sample, listReviewReplies } as Partial<ReviewsAdminClient>,
      });
      mounted.push(view);
      await settle();

      const row = view.container.querySelector('[data-reply="mail"]');
      expect(row?.textContent).toContain("Email status unavailable");
      expect(row?.textContent).not.toContain("Show on site");
    },
  );
});

async function refuseFlaggedText(): Promise<never> {
  throw new ReviewsAdminApiError(422, "invalid_content", "refused", {
    reason: "reply_lint_blocked",
    hits: [{ rule: "legal_threat", match: "legal action" }],
  });
}

describe("showing a reply whose text only a lead may publish", () => {
  it("says why it was refused", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const first = page.items[0];
    if (!first) throw new Error("sample has no published review");
    const item = { ...first, replyCount: 1 };
    const at = new Date("2026-11-30T12:00:00Z");
    const listReviewReplies = async () => ({
      items: [{ id: "mail", body: "Legal.", shownOnSite: false, emailed: true, createdAt: at }],
      total: 1,
      limit: 20,
      offset: 0,
    });
    const client = { ...sample, listReviewReplies, showReply: refuseFlaggedText };
    const view = mount(<ReplyComposer item={item} />, {
      client: client as Partial<ReviewsAdminClient>,
    });
    mounted.push(view);
    await settle();
    const { container } = view;

    click(byText(container, "button", "Show on site"));
    click(byText(document.querySelector("[role=dialog]")!, "button", "Show on site"));
    await settle();

    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      "Replies can't threaten a reviewer.",
    );
  });
});
