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
  return openComposer("sam@example.com", ...answers);
}

async function openComposer(recipient: string, ...answers: Answer[]) {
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
  const write = (text: string) => setValue(textareaByLabel(container, "Reply"), text);
  click(container.querySelector('[aria-label="Email privately to buyer"]') as Element);
  if (recipient) setValue(address(), recipient);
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
    async send(label: "Send email" | "Post reply" = "Send email") {
      click(byText(container, "button", label));
      await settle();
      return posted.at(-1)?.replyId;
    },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("sending a reply again", () => {
  it("describes the private destination and uncertain retry beside Send email", async () => {
    const view = await composer(inDoubt);
    const footer = document.createElement("div");
    view.rerender(<ReplyComposer item={view.item} footer={footer} />);
    const send = () => byText<HTMLButtonElement>(footer, "button", "Send email");
    const note = () => footer.querySelector("p");
    expect(note()?.textContent).toBe("Private email only.");
    expect(send().getAttribute("aria-describedby")).toBe(note()?.id);
    click(send());
    await settle();

    expect(send().disabled).toBe(false);
    expect(note()?.textContent).toContain("Private email selected. Delivery unconfirmed.");
    expect(note()?.textContent).not.toContain("You could send two emails.");
    expect(send().getAttribute("aria-describedby")).toBe(note()?.id);
    expect(note()?.textContent).toContain("retries the same reply");
    expect(note()?.textContent).toContain("Refresh email status");
    expect(byText(view.container, "button", "Refresh email status")).toBeTruthy();
    view.write("A different message.");
    expect(note()?.textContent).toContain("The text changed.");
    expect(note()?.textContent).toContain("You could send two emails.");
    expect(note()?.textContent).not.toContain("retries the same reply");
    view.writeTo("other@example.com");
    expect(note()?.textContent).toContain("The text and address changed.");
    expect(note()?.textContent).toContain("You could send two emails.");
    view.write("Sorry.");
    expect(note()?.textContent).toContain("The address changed.");
    expect(note()?.textContent).toContain("You could send two emails.");
    expect(note()?.textContent).not.toContain("other@example.com");
    view.writeTo("sam@example.com");
    expect(note()?.textContent).toContain("retries the same reply");
    expect(view.posted).toHaveLength(1);
    view.rerender(<ReplyComposer item={view.other} footer={footer} />);
    expect(footer.textContent).not.toContain("Delivery unconfirmed.");
    expect(footer.textContent).not.toContain("Refresh email status");
    expect(footer.textContent).not.toContain("retries the same reply");
  });

  it("distinguishes a private selection from an earlier unconfirmed public post", async () => {
    const view = await composer(inDoubt);
    const footer = document.createElement("div");
    view.rerender(<ReplyComposer item={view.item} footer={footer} />);
    view.toggleSite();
    click(byText(footer, "button", "Post and email"));
    await settle();

    view.toggleSite();
    const send = byText<HTMLButtonElement>(footer, "button", "Send email");
    const note = footer.querySelector("p");
    expect(send.getAttribute("aria-describedby")).toBe(note?.id);
    expect(note?.textContent).toContain("Private email selected.");
    expect(note?.textContent).toContain("Private email does not hide earlier public replies.");
    expect(note?.textContent).toContain("retries the same reply");
    expect(note?.textContent).not.toContain("You could send two emails.");
    expect(view.posted).toHaveLength(1);
    expect(view.posted[0]).toMatchObject({ shownOnSite: true, emailed: true });
  });

  it("never infers an unchanged retry from a delivery flag alone", async () => {
    const view = await composer();
    const footer = document.createElement("div");
    const item = { ...view.item, unconfirmedEmail: true };
    view.rerender(<ReplyComposer item={item} footer={footer} />);
    expect(footer.textContent).toContain("An earlier email may have arrived.");
    expect(footer.textContent).toContain("You could send two emails.");
    expect(footer.textContent).not.toContain("retries the same reply");
    view.toggleSite();
    expect(footer.textContent).toContain("Public post and email.");
    expect(footer.textContent).not.toContain("Private email only.");
    expect(footer.textContent).not.toContain("Private email does not hide");
    view.rerender(<ReplyComposer item={view.item} footer={footer} />);
    expect(footer.textContent).toContain("Public post and email.");
    expect(footer.textContent).not.toContain("Delivery unconfirmed.");
    expect(footer.textContent).not.toContain("Refresh email status");
    expect(view.posted).toHaveLength(0);
  });

  it("leaves an empty buyer address unmarked before typing and after sending", async () => {
    const view = await openComposer("", sent);
    const expectEmpty = () => {
      const address = view.container.querySelector<HTMLInputElement>('input[type="email"]');
      expect(address?.value).toBe("");
      expect(address?.getAttribute("aria-invalid")).toBe("false");
      expect(view.text()).not.toContain("Enter a valid email address.");
      expect(byText<HTMLButtonElement>(view.container, "button", "Send email").disabled).toBe(true);
    };
    expectEmpty();
    view.writeTo("sam@example.com");
    await view.send();
    expect(view.posted).toHaveLength(1);
    expectEmpty();
  });

  it("marks an invalid buyer address and blocks sending to both destinations", async () => {
    const view = await composer(sent);
    view.toggleSite();
    view.writeTo("buyer@");
    const address = view.container.querySelector('input[type="email"]');
    expect(address?.getAttribute("aria-invalid")).toBe("true");
    expect(view.text()).toContain("Enter a valid email address.");
    const send = byText<HTMLButtonElement>(view.container, "button", "Post and email");
    expect(send.disabled).toBe(true);
    view.writeTo("buyer@example.com");
    expect(address?.getAttribute("aria-invalid")).toBe("false");
    expect(send.disabled).toBe(false);
  });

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
    await expect(
      client.postReply(item.id, { ...input, commandId: "invalid" }),
    ).rejects.toMatchObject({
      status: 400,
      detail: { field: "commandId" },
    });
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

  it("refuses edited retries until the operator clears the draft and starts a new command", async () => {
    const replyEmailStatus = vi
      .fn<() => "accepted" | "unconfirmed">()
      .mockReturnValueOnce("unconfirmed")
      .mockReturnValue("accepted");
    const client = createSampleReviewsAdminClient({ replyEmailStatus });
    const published = await client.listDecidedReviews({ state: "published", limit: 100 });
    const item = published.items.find((row) => !row.replyCount);
    if (!item) throw new Error("Missing published sample review without replies");
    const postReply = vi.fn(client.postReply);
    const view = mount(<ReplyComposer item={item} />, { client: { ...client, postReply } });
    mounted.push(view);
    const { container, runtime } = view;
    const body = textareaByLabel(container, "Reply");
    const send = async () => {
      click(byText(container, "button", "Send email"));
      await settle();
    };
    click(container.querySelector('[aria-label="Email privately to buyer"]')!);
    const address = container.querySelector<HTMLInputElement>('input[type="email"]')!;
    setValue(address, "sam@example.com");
    setValue(body, "Sorry.");
    await send();
    const first = postReply.mock.calls[0]![1];
    expect(first.commandId).toMatch(UUID);
    expect(first.replyId).toMatch(UUID);
    expect(body.value).toBe("Sorry.");
    expect(container.textContent).toContain("The last attempt may have succeeded");
    await send();
    expect(postReply.mock.calls[1]![1]).toEqual(first);
    expect(replyEmailStatus).toHaveBeenCalledOnce();

    setValue(body, "Sorry, Sam.");
    expect(container.textContent).toContain(WARNING);
    await send();
    const edited = postReply.mock.calls[2]![1];
    expect(edited.commandId).toBe(first.commandId);
    expect(edited.replyId).not.toBe(first.replyId);
    await expect(postReply.mock.results[2]!.value).rejects.toMatchObject({
      status: 409,
      code: "command_conflict",
      detail: { reason: "reply_already_attempted" },
    });
    expect(runtime.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tone: "err",
        title: "This reply was already attempted",
      }),
    );
    expect((await client.listReviewReplies(item.id)).total).toBe(1);
    expect(replyEmailStatus).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(WARNING);
    expect(body.value).toBe("Sorry, Sam.");
    expect(
      container.querySelector('[aria-label="Show publicly on site"]')?.hasAttribute("disabled"),
    ).toBe(true);

    setValue(body, "");
    expect(address.value).toBe("");
    setValue(body, "Sorry, Sam.");
    setValue(address, "sam@example.com");
    expect(container.textContent).toContain(WARNING);
    await send();
    const fresh = postReply.mock.calls[3]![1];
    expect(fresh.commandId).not.toBe(first.commandId);
    expect(fresh.replyId).not.toBe(first.replyId);
    expect(fresh.shownOnSite).toBe(false);
    expect(replyEmailStatus).toHaveBeenCalledTimes(2);
    expect(body.value).toBe("");
    expect((await client.listReviewReplies(item.id)).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: first.replyId,
          emailStatus: "unconfirmed",
          shownOnSite: false,
        }),
        expect.objectContaining({ id: fresh.replyId, emailStatus: "accepted", shownOnSite: false }),
      ]),
    );
    expect(await client.getDecidedReview(item.id)).toMatchObject({
      replyCount: 2,
      unconfirmedEmail: true,
    });
    expect(
      (await client.listDecidedReviews({ state: "published", limit: 100 })).items.find(
        (row) => row.id === item.id,
      )?.unconfirmedEmail,
    ).toBe(true);
    await expect(client.showReply(item.id, first.replyId!)).rejects.toMatchObject({
      status: 409,
      detail: { reason: "reply_email_unconfirmed" },
    });
    await expect(client.postReply(item.id, { ...first, shownOnSite: true })).resolves.toMatchObject(
      {
        id: first.replyId,
        emailUnconfirmed: true,
        shownOnSite: false,
      },
    );
    expect(replyEmailStatus).toHaveBeenCalledTimes(2);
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
    expect(await view.send("Post reply")).not.toBe(first);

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
