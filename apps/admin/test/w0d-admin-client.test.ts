import { describe, expect, it } from "vitest";
import { createReviewsAdminClient, ReviewsAdminApiError } from "../src/client.ts";

const ISO = "2026-03-04T05:06:07.000Z";
const DECISION = {
  id: "d1",
  reviewId: "r1",
  revisionN: 1,
  scope: "review",
  action: "publish",
  reason: null,
  evidence: null,
  actor: { kind: "person", id: "person-lead", role: "lead", rule: null, policyVersion: null },
  stateBefore: "pending",
  stateAfter: "published",
  revertsDecisionId: null,
  commandId: "cmd:r1",
  at: ISO,
};
const REPLY = {
  id: "p1",
  reviewId: "r1",
  shownOnSite: true,
  emailed: false,
  body: "Thanks!",
  authorId: "person-lead",
  postedAt: ISO,
  editedAt: ISO,
};
const ANSWER = {
  id: "a1",
  questionId: "q1",
  authorKind: "merchant",
  authorDisplayName: "Store",
  body: "Yes.",
  state: "published",
  createdAt: ISO,
};
const QUESTION = {
  id: "q1",
  productId: "p1",
  authorDisplayName: null,
  body: "Safe?",
  state: "published",
  submittedAt: ISO,
  publishedAt: ISO,
};

function harness(status: number, body: unknown) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createReviewsAdminClient({
    baseUrl: "https://api.example.test",
    fetchImpl: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(body), { status });
    },
  });
  return { client, calls };
}

const failure = (pending: Promise<unknown>) =>
  pending.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );

const BULK_INPUT = {
  action: "publish",
  commandId: "cmd",
  items: [
    { reviewId: "r1", expectedRevision: 1 },
    { reviewId: "r2", expectedRevision: 3 },
  ],
} as const;

describe("W0d bulkDecide", () => {
  it("sends the recovery guard unchanged and forwards cancellation to the item read", async () => {
    const controller = new AbortController();
    const client = createReviewsAdminClient({
      baseUrl: "https://api.example.test",
      fetchImpl: async (_url, init) => {
        expect(init?.signal).toBe(controller.signal);
        return new Response(null, { status: 404 });
      },
    });
    await expect(
      client.getModerationItem("r1", { signal: controller.signal }),
    ).rejects.toMatchObject({ status: 404 });
    const guarded = {
      ...BULK_INPUT,
      items: [BULK_INPUT.items[0]],
      requireNoPendingMedia: true as const,
    };
    const result = {
      succeeded: [],
      failed: [{ reviewId: "r1", code: "pending_media", message: "Review attachments." }],
    };
    const retry = harness(200, result);
    expect(await retry.client.bulkDecide(guarded)).toEqual(result);
    expect(retry.calls[0]?.body).toEqual(guarded);
  });

  it("scopes history to the chosen decision and forwards cancellation", async () => {
    const controller = new AbortController();
    const client = createReviewsAdminClient({
      baseUrl: "https://api.example.test",
      fetchImpl: async (url, init) => {
        expect(init?.method).toBe("GET");
        expect(init?.signal).toBe(controller.signal);
        expect(String(url)).toBe(
          "https://api.example.test/v1/admin/reviews/r1/timeline?decisionId=d1",
        );
        return new Response(
          JSON.stringify({
            reviewId: "r1",
            entries: [
              {
                kind: "decision",
                at: ISO,
                decision: { ...DECISION, actor: { ...DECISION.actor, id: null } },
              },
            ],
          }),
        );
      },
    });
    expect(
      (await client.getReviewTimeline("r1", { decisionId: "d1", signal: controller.signal }))
        .entries,
    ).toMatchObject([{ kind: "decision", decision: { id: "d1", actor: { id: null } } }]);
  });

  it("looks up a missing decision id with the original batch id", async () => {
    const { client, calls } = harness(200, { reviewId: "r1", entries: [] });
    const batchId = crypto.randomUUID();
    await client.getReviewTimeline("r1", { batchId });
    expect(calls).toEqual([
      {
        method: "GET",
        url: `https://api.example.test/v1/admin/reviews/r1/timeline?batchId=${batchId}`,
        body: undefined,
      },
    ]);
  });

  it("posts the command and decodes a partial result", async () => {
    const result = {
      succeeded: [{ reviewId: "r1", decision: DECISION }],
      failed: [{ reviewId: "r2", code: "stale_revision", message: "Changed." }],
    };
    const { client, calls } = harness(200, result);
    const decoded = await client.bulkDecide(BULK_INPUT);
    expect(calls).toEqual([
      {
        method: "POST",
        url: "https://api.example.test/v1/admin/moderation/bulk-decide",
        body: BULK_INPUT,
      },
    ]);
    expect(decoded.succeeded[0]?.decision.at).toEqual(new Date(ISO));
    expect(decoded.failed).toEqual(result.failed);
  });

  it.each([
    ["a missing receipt", { succeeded: [], failed: [] }],
    [
      "the same review in both outcome lists",
      {
        succeeded: [{ reviewId: "r1", decision: DECISION }],
        failed: [{ reviewId: "r1", code: "internal_error", message: "Unknown." }],
      },
    ],
    ...[
      { revisionN: 2 },
      { action: "reject" },
      { commandId: "other:r1" },
      { actor: { ...DECISION.actor, kind: "rule" } },
      { reason: "personal_info" },
    ].map<[string, unknown]>((changes) => [
      "a mismatched decision " + JSON.stringify(changes),
      {
        succeeded: [{ reviewId: "r1", decision: { ...DECISION, ...changes } }],
        failed: [{ reviewId: "r2", code: "stale_revision", message: "Changed." }],
      },
    ]),
    ["a failure without a message", { succeeded: [], failed: [{ reviewId: "r2", code: "x" }] }],
    ["a decision without its record", { succeeded: [{ reviewId: "r1" }], failed: [] }],
    [
      "a review it did not send",
      { succeeded: [], failed: [{ reviewId: "r9", code: "x", message: "m" }] },
    ],
    [
      "a decision for another review",
      { succeeded: [{ reviewId: "r2", decision: DECISION }], failed: [] },
    ],
  ])("rejects %s", async (_name, body) => {
    expect(await failure(harness(200, body).client.bulkDecide(BULK_INPUT))).toMatchObject({
      code: "invalid_response",
    });
  });

  it("keeps the refusal detail of a reason bulk reject does not take", async () => {
    const detail = { reason: "fake", bulkReasons: ["personal_info"] };
    const error = await failure(
      harness(400, { error: "reason_not_bulk_allowed", detail }).client.bulkDecide({
        action: "reject",
        reason: "fake",
        commandId: "c",
        items: [{ reviewId: "r1", expectedRevision: 1 }],
      }),
    );
    expect(error).toBeInstanceOf(ReviewsAdminApiError);
    expect(error).toMatchObject({ status: 400, code: "reason_not_bulk_allowed", detail });
  });
});

describe("W0d editReply", () => {
  it("sends PATCH to the reply and decodes the edited reply", async () => {
    const { client, calls } = harness(200, REPLY);
    const reply = await client.editReply("r1", "p1", { body: "Thanks!", leadOverride: true });
    expect(calls).toEqual([
      {
        method: "PATCH",
        url: "https://api.example.test/v1/admin/reviews/r1/replies/p1",
        body: { body: "Thanks!", leadOverride: true },
      },
    ]);
    expect(reply.editedAt).toEqual(new Date(ISO));
  });

  it.each([
    ["another review's reply", { ...REPLY, reviewId: "r2" }],
    ["another reply", { ...REPLY, id: "p2" }],
    ["a reply without editedAt", { ...REPLY, editedAt: undefined }],
    ["a reply without its body", { ...REPLY, body: undefined }],
  ])("rejects %s", async (_name, body) => {
    expect(
      await failure(harness(200, body).client.editReply("r1", "p1", { body: "b" })),
    ).toMatchObject({ code: "invalid_response" });
  });

  it("asks for an emailed reply to be shown with a PATCH that carries no text", async () => {
    const { client, calls } = harness(200, REPLY);
    await client.showReply("r1", "p1");
    expect(calls).toEqual([
      {
        method: "PATCH",
        url: "https://api.example.test/v1/admin/reviews/r1/replies/p1",
        body: { shownOnSite: true },
      },
    ]);
  });

  it("keeps the 409 reason for an emailed reply", async () => {
    const error = await failure(
      harness(409, {
        error: "command_conflict",
        detail: { reason: "reply_emailed_immutable" },
      }).client.editReply("r1", "p1", { body: "b" }),
    );
    expect(error).toMatchObject({ status: 409, detail: { reason: "reply_emailed_immutable" } });
  });
});

describe("W0d Q&A answers on the client", () => {
  it("sends PATCH for an answer and decodes it", async () => {
    const { client, calls } = harness(200, { ...ANSWER, state: "hidden" });
    const updated = await client.updateQaAnswer("a1", { state: "hidden" });
    expect(calls[0]).toEqual({
      method: "PATCH",
      url: "https://api.example.test/v1/admin/qa/answers/a1",
      body: { state: "hidden" },
    });
    expect(updated.state).toBe("hidden");
  });

  it.each([
    ["another answer", { ...ANSWER, id: "a2" }],
    ["an unknown state", { ...ANSWER, state: "pending" }],
    ["an unknown author kind", { ...ANSWER, authorKind: "staff" }],
  ])("rejects an update returning %s", async (_name, body) => {
    expect(
      await failure(harness(200, body).client.updateQaAnswer("a1", { body: "b" })),
    ).toMatchObject({ code: "invalid_response" });
  });

  it("decodes listed questions with answers, and questions from servers without them", async () => {
    const listed = { ...QUESTION, answers: [ANSWER], answerCount: 6 };
    const [first, second] = await harness(200, [listed, QUESTION]).client.listQaQueue();
    expect(first?.answers?.[0]?.createdAt).toEqual(new Date(ISO));
    expect(first?.answerCount).toBe(6);
    expect(second?.answers).toBeUndefined();
  });

  it.each([
    ["answers without a total", { ...QUESTION, answers: [ANSWER] }],
    ["a total without answers", { ...QUESTION, answerCount: 1 }],
    ["a total below the listed answers", { ...QUESTION, answers: [ANSWER], answerCount: 0 }],
    [
      "another question's answer",
      { ...QUESTION, answers: [{ ...ANSWER, questionId: "q2" }], answerCount: 1 },
    ],
    ["a malformed answer", { ...QUESTION, answers: [{ ...ANSWER, body: 3 }], answerCount: 1 }],
  ])("rejects a list with %s", async (_name, question) => {
    expect(await failure(harness(200, [question]).client.listQaQueue())).toMatchObject({
      code: "invalid_response",
    });
  });
});
