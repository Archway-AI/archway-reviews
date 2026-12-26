// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminReviewReplyPage, ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReplyComposer } from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, setValue, settle, textareaByLabel } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Reply = AdminReviewReplyPage["items"][number];
const NOTICE = "The email was sent. The reply is not on your site yet.";

describe("an emailed reply that is not on the site", () => {
  it("is reported as such, and can be shown on the site without another email", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const first = page.items[0];
    if (!first) throw new Error("sample has no published review");
    const item = { ...first, replyCount: 2 };

    const at = new Date("2026-11-30T12:00:00Z");
    const replies: Reply[] = [
      { id: "site", body: "Thanks.", shownOnSite: true, emailed: false, createdAt: at },
      { id: "mail", body: "Sorry.", shownOnSite: false, emailed: true, createdAt: at },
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
      replies[1] = { ...replies[1]!, shownOnSite: true };
      return {
        ...replies[1],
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

    setValue(textareaByLabel(container, "Your reply"), "Sorry.");
    click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    setValue(container.querySelector('input[type="email"]') as HTMLInputElement, "sam@example.com");
    click(byText(container, "button", "Send reply"));
    await settle();

    expect(container.querySelector("[data-reply-notice]")?.textContent).toBe(NOTICE);
    expect(runtime.notify).not.toHaveBeenCalledWith({ tone: "ok", title: "Reply sent" });
    expect(row("site").textContent).not.toContain("Show on site");

    click(byText(row("mail"), "button", "Show on site"));
    await settle();

    expect(showReply).toHaveBeenCalledExactlyOnceWith(item.id, "mail");
    expect(postReply).toHaveBeenCalledOnce();
    expect(row("mail").textContent).toContain("Shown on site · Emailed to buyer");
    expect(row("mail").textContent).not.toContain("Show on site");
    expect(container.querySelector("[data-reply-notice]")).toBeNull();
  });
});
