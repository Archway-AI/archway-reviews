// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdminReviewReplyPage,
  type ReplyResult,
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

type PostInput = Parameters<ReviewsAdminClient["postReply"]>[1];
type Answer = () => Promise<Partial<ReplyResult>>;

const sent: Answer = async () => ({});
const gaveUp: Answer = async () => {
  throw new ReviewsAdminApiError(502, "upstream_unavailable", "the Studio stopped waiting");
};
const inDoubt: Answer = async () => ({ notice: "It may have arrived.", emailUnconfirmed: true });
const offline: Answer = async () => {
  throw new TypeError("Failed to fetch");
};
const refused: Answer = async () => {
  throw new ReviewsAdminApiError(400, "invalid_command", "refused", {
    reason: "reply_not_delivered",
    status: "rejected",
  });
};
const turnedAway =
  (status: number, code: string): Answer =>
  async () => {
    throw new ReviewsAdminApiError(status, code, "turned away");
  };
const WARNING = "The buyer may get two emails";

/** The composer for a published review, with the email address filled in. */
async function composer(...answers: Answer[]) {
  const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
  const [first, second] = page.items;
  if (!first || !second) throw new Error("sample has too few published reviews");
  const posted: PostInput[] = [];
  const postReply = vi.fn(async (reviewId: string, input: PostInput) => {
    posted.push(input);
    const answer = answers.shift() ?? sent;
    return {
      id: input.replyId ?? "none",
      reviewId,
      shownOnSite: input.shownOnSite,
      emailed: input.emailed,
      ...(await answer()),
    };
  });
  const item = { ...first, replyCount: 0 };
  const view = mount(<ReplyComposer item={item} />, {
    client: { ...sample, postReply } as Partial<ReviewsAdminClient>,
  });
  mounted.push(view);
  const { container, runtime } = view;
  const address = () => container.querySelector('input[type="email"]') as HTMLInputElement;
  const write = (text: string) => setValue(textareaByLabel(container, "Your reply"), text);
  click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
  setValue(address(), "sam@example.com");
  write("Sorry.");
  return {
    ...view,
    runtime,
    item,
    other: { ...second, replyCount: 0 },
    posted,
    write,
    writeTo: (to: string) => setValue(address(), to),
    toggleSite: () =>
      click(container.querySelector('[aria-label="Show publicly on site"]') as Element),
    text: () => container.textContent ?? "",
    async send() {
      click(byText(container, "button", "Send reply"));
      await settle();
      return posted.at(-1)?.replyId;
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("sending a reply again", () => {
  it("recovers a sample reply only for the original command, ID and recipient", async () => {
    const client = createSampleReviewsAdminClient();
    const [item] = (await client.listDecidedReviews({ state: "published", limit: 1 })).items;
    if (!item) throw new Error("No published sample review");
    const input = {
      replyId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      body: "Sorry.",
      emailed: true,
      recipientEmail: "sam@example.com",
      shownOnSite: false,
    };
    const first = await client.postReply(item.id, input);
    expect(await client.postReply(item.id, input)).toEqual(first);
    for (const changed of [
      { commandId: crypto.randomUUID() },
      { replyId: crypto.randomUUID() },
      { recipientEmail: "other@example.com" },
    ]) {
      await expect(client.postReply(item.id, { ...input, ...changed })).rejects.toMatchObject({
        status: 409,
      });
    }
    expect((await client.listReviewReplies(item.id)).total).toBe(item.replyCount + 1);
  });
  it.each([
    ["the Studio's server stopped waiting", gaveUp],
    ["the answer was lost", offline],
  ])("is the same reply when %s", async (_name, lost) => {
    const view = await composer(lost, lost, sent);
    const first = await view.send();
    expect(first).toMatch(UUID);
    expect(view.text()).not.toContain(WARNING);
    expect(await view.send()).toBe(first);
    // A private retry cannot change the destination.
    view.toggleSite();
    expect(await view.send()).toBe(first);
    expect(view.posted.map((input) => input.shownOnSite)).toEqual([false, false, false]);

    view.write("Sorry.");
    view.writeTo("sam@example.com");
    expect(await view.send()).not.toBe(first);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [429, "rate_limited"],
  ])("stays the same reply when the repeat is turned away with a %i", async (status, code) => {
    const view = await composer(gaveUp, turnedAway(status, code), sent);
    const first = await view.send();
    expect(await view.send()).toBe(first);
    view.write("Sorry, Sam.");
    expect(view.text()).toContain(WARNING);
    view.write("Sorry.");
    expect(await view.send()).toBe(first);
  });

  it("is a new reply when the repeat says that the first email was refused", async () => {
    const view = await composer(gaveUp, refused, sent);
    const first = await view.send();
    expect(await view.send()).toBe(first);
    view.writeTo("sam.new@example.com");
    expect(view.text()).not.toContain(WARNING);
    expect(await view.send()).not.toBe(first);
  });

  it("is a new reply after a clear refusal, and says that nothing was sent", async () => {
    const view = await composer(refused, sent);
    const first = await view.send();
    expect(view.text()).toContain("nothing was sent");
    view.writeTo("sam.new@example.com");
    expect(view.text()).not.toContain(WARNING);
    expect(await view.send()).not.toBe(first);
    expect(view.text()).not.toContain("nothing was sent");
  });

  it.each([
    ["text", "write", "Sorry, Sam.", "Sorry."],
    ["address", "writeTo", "sam.new@example.com", "sam@example.com"],
  ] as const)(
    "warns before sending when the %s changed while the first email is in doubt",
    async (_name, change, other, original) => {
      const view = await composer(gaveUp, refused, sent);
      const first = await view.send();

      view[change](other);
      expect(view.text()).toContain(WARNING);
      expect(view.posted).toHaveLength(1);
      const second = await view.send();
      expect(second).toMatch(UUID);
      expect(second).not.toBe(first);

      // The changed one was refused. The first email is still in doubt, and still the same reply.
      expect(view.text()).toContain(WARNING);
      view[change](original);
      expect(view.text()).not.toContain(WARNING);
      expect(await view.send()).toBe(first);
      view.write("Something new.");
      expect(view.text()).not.toContain(WARNING);
    },
  );

  it("stays the same reply when the server could not confirm the email", async () => {
    const view = await composer(inDoubt, inDoubt, sent, sent);
    const first = await view.send();
    expect(view.text()).not.toContain(WARNING);
    view.write("Sorry.");
    expect(await view.send()).toBe(first);

    view.write("Sorry, Sam.");
    expect(view.text()).toContain(WARNING);
    expect(await view.send()).not.toBe(first);

    // The buyer has this one, and what comes next is another message.
    view.write("One more thing.");
    expect(view.text()).not.toContain(WARNING);
  });

  it("retires the provisional notice when the same private retry is confirmed", async () => {
    const view = await composer(inDoubt, sent);
    const id = await view.send();
    expect(view.text()).toContain("It may have arrived.");
    expect(await view.send()).toBe(id);
    expect(view.text()).not.toContain("It may have arrived.");
    expect(view.text()).not.toContain("The last attempt may have succeeded.");
  });

  it("still knows the email in doubt after a reply that was only for the site", async () => {
    const view = await composer(gaveUp, sent, sent);
    const email = () =>
      click(view.container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    const first = await view.send();
    // Releasing a private draft requires an explicit clear before a site-only reply.
    view.write("");
    email();
    if (!view.container.querySelector('[aria-label="Show publicly on site"][aria-checked="true"]'))
      view.toggleSite();
    view.write("Public answer.");
    expect(await view.send()).not.toBe(first);

    email();
    view.writeTo("sam@example.com");
    view.write("Sorry, Sam.");
    expect(view.text()).toContain(WARNING);
    view.write("Sorry.");
    expect(await view.send()).toBe(first);
  });

  it("does not warn when no email can be sent twice", async () => {
    const view = await composer(gaveUp);
    await view.send();
    view.write("Sorry, Sam.");
    expect(view.text()).toContain(WARNING);
    view.write("");
    click(view.container.querySelector('[aria-label="Email privately to buyer"]') as Element);
    view.write("Site only.");
    expect(view.text()).not.toContain(WARNING);
  });

  it("never carries the reply over to another review", async () => {
    const view = await composer(gaveUp, sent);
    const first = await view.send();
    view.rerender(<ReplyComposer item={view.other} />);
    expect(view.text()).not.toContain(WARNING);
    expect(await view.send()).not.toBe(first);
    expect(view.posted[1]?.commandId).not.toBe(view.posted[0]?.commandId);

    // Back on the first review, its reply is still the one in doubt.
    view.rerender(<ReplyComposer item={view.item} />);
    view.write("Sorry.");
    view.writeTo("sam@example.com");
    expect(await view.send()).toBe(first);
    expect(view.posted[2]?.commandId).toBe(view.posted[0]?.commandId);
  });

  it("does not say the email was sent when that could not be confirmed", async () => {
    const notice = "We could not confirm the email. It may have arrived.";
    const view = await composer(async () => ({ notice, emailUnconfirmed: true }));
    await view.send();
    expect(view.container.querySelector("[data-reply-notice]")?.textContent).toBe(notice);
    const titles = vi.mocked(view.runtime.notify).mock.calls.map(([said]) => said.title);
    expect(titles).toHaveLength(1);
    expect(titles[0]).not.toMatch(/sent/i);
  });
});

describe("the list of replies", () => {
  it("says when an email could not be confirmed", async () => {
    const page = await sample.listDecidedReviews({ state: "published", limit: 100 });
    const createdAt = new Date("2026-11-30T12:00:00Z");
    const reply = { body: "Sorry.", shownOnSite: true, emailed: true, createdAt };
    const listReviewReplies = async (): Promise<AdminReviewReplyPage> => ({
      items: [
        { ...reply, id: "sure", emailStatus: "accepted" },
        { ...reply, id: "doubt", emailUnconfirmed: true },
      ],
      total: 2,
      limit: 20,
      offset: 0,
    });
    const view = mount(<ReplyComposer item={{ ...page.items[0]!, replyCount: 2 }} />, {
      client: { ...sample, listReviewReplies } as Partial<ReviewsAdminClient>,
    });
    mounted.push(view);
    await settle();
    const row = (id: string) => view.container.querySelector(`[data-reply="${id}"]`)?.textContent;
    expect(row("sure")).toContain("Accepted by email service");
    expect(row("doubt")).toContain("Email not confirmed");
    expect(row("doubt")).not.toContain("Emailed to buyer");
  });
});
