// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminReply,
  type AdminReviewReplyPage,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { contentErrorCopy, LINT_COPY } from "../src/studio/views/reviews/content-errors.ts";
import { ReplyComposer } from "../src/studio/views/reviews/DrawerSections.tsx";
import { byText, click, mount, setValue, settle, textareaByLabel } from "./dom-harness.tsx";

const sample = createSampleReviewsAdminClient({ now: () => new Date("2026-12-01T12:00:00Z") });

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

type Reply = AdminReviewReplyPage["items"][number];
const AT = new Date("2026-11-30T12:00:00Z");

async function mountReplies(client: Partial<ReviewsAdminClient>) {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const first = page.items[0];
  if (!first) throw new Error("sample has no published review");
  const item = { ...first, replyCount: 2 };
  const view = mount(<ReplyComposer item={item} />, { client: { ...sample, ...client } });
  mounted.push(view);
  await settle();
  const row = (id: string) =>
    view.container.querySelector<HTMLElement>(`[data-reply="${id}"]`) as HTMLElement;
  return { item, view, row };
}

function repliesStore() {
  const replies: Reply[] = [
    {
      id: "reply-site",
      body: "Thanks for the review.",
      shownOnSite: true,
      emailed: false,
      createdAt: AT,
    },
    {
      id: "reply-mail",
      body: "Sorry about the lid.",
      shownOnSite: false,
      emailed: true,
      createdAt: AT,
    },
  ];
  const listReviewReplies = vi.fn(async () => ({
    items: replies.map((reply) => ({ ...reply })),
    total: replies.length,
    limit: 20,
    offset: 0,
  }));
  return { replies, listReviewReplies };
}

const lintRefusal = () =>
  new ReviewsAdminApiError(422, "invalid_content", "refused", {
    reason: "reply_lint_blocked",
    hits: [{ rule: "legal_threat", match: "lawyer" }],
  });

describe("W0d editing a posted reply", () => {
  it("edits a reply that was not emailed and shows the saved text", async () => {
    const { replies, listReviewReplies } = repliesStore();
    const editReply = vi.fn(async (reviewId: string, replyId: string, input: { body: string }) => {
      const index = replies.findIndex((reply) => reply.id === replyId);
      replies[index] = { ...(replies[index] as Reply), body: input.body };
      return { id: replyId, reviewId, body: input.body } as AdminReply;
    });
    const { item, row } = await mountReplies({ listReviewReplies, editReply });

    click(byText(row("reply-site"), "button", "Edit"));
    const field = textareaByLabel(
      document.querySelector<HTMLElement>("[data-reply-editor]")!,
      "Reply",
    );
    expect(field.value).toBe("Thanks for the review.");
    setValue(field, "Thanks so much for the kind review.");
    click(byText(document.body, "button", "Save edit"));
    await settle();

    expect(editReply).toHaveBeenCalledWith(item.id, "reply-site", {
      body: "Thanks so much for the kind review.",
    });
    expect(document.querySelector('[role="dialog"] [data-reply-editor]')).toBeNull();
    expect(row("reply-site").textContent).toContain("Thanks so much for the kind review.");
  });

  it("shows the server's lint refusal and keeps the editor open", async () => {
    const { listReviewReplies } = repliesStore();
    const editReply = vi.fn(async () => {
      throw lintRefusal();
    });
    const { row } = await mountReplies({ listReviewReplies, editReply });

    click(byText(row("reply-site"), "button", "Edit"));
    setValue(
      textareaByLabel(document.querySelector<HTMLElement>("[data-reply-editor]")!, "Reply"),
      "We will sort this out with you.",
    );
    click(byText(document.body, "button", "Save edit"));
    await settle();

    const alert = document.querySelector('[role="dialog"] [role="alert"]') as HTMLElement;
    expect(alert.textContent).toBe(LINT_COPY.legal_threat);
    expect(document.querySelector('[role="dialog"] [data-reply-editor]')).not.toBeNull();
  });

  it("offers no edit on an emailed reply", async () => {
    const { listReviewReplies } = repliesStore();
    const { row } = await mountReplies({ listReviewReplies });

    const emailed = row("reply-mail");
    expect(emailed.textContent).toContain("Email replies can't be edited");
    expect([...emailed.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Edit");
    expect([...row("reply-site").querySelectorAll("button")].map((b) => b.textContent)).toContain(
      "Edit",
    );
  });
});

describe("W0d refused-edit copy", () => {
  it("maps each server reason to plain copy and leaves other errors alone", () => {
    expect(contentErrorCopy(lintRefusal())).toEqual([LINT_COPY.legal_threat]);
    expect(
      contentErrorCopy(
        new ReviewsAdminApiError(422, "invalid_content", "x", { reason: "reply_lint_blocked" }),
      ),
    ).toEqual(["This text breaks the reply rules. Change it and try again."]);
    expect(
      contentErrorCopy(
        new ReviewsAdminApiError(409, "command_conflict", "x", {
          reason: "reply_emailed_immutable",
        }),
      ),
    ).toEqual(["Email replies can't be edited. Check delivery in reply history."]);
    expect(
      contentErrorCopy(
        new ReviewsAdminApiError(409, "command_conflict", "x", {
          reason: "reply_email_unconfirmed",
        }),
      ),
    ).toEqual(["Email status is unconfirmed. Refresh reply history before showing this reply."]);
    expect(
      contentErrorCopy(
        new ReviewsAdminApiError(409, "illegal_transition", "x", {
          reason: "answer_body_not_editable",
        }),
      ),
    ).toEqual(["Only store answers can be edited. You can still hide or publish this one."]);
    expect(contentErrorCopy(new ReviewsAdminApiError(409, "command_conflict", "x"))).toBeNull();
    expect(contentErrorCopy(new Error("offline"))).toBeNull();
  });
});
