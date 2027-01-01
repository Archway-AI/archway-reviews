// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { createReviewsAdminClient, type AdminQaQuestion } from "../src/client.ts";
import { AnswerList } from "../src/studio/views/reviews/QaAnswers.tsx";
import { SOURCE_LABELS } from "../src/studio/views/reviews/sources.ts";
import { mount, settle } from "./dom-harness.tsx";

const ISO = "2026-03-04T05:06:07.000Z";
const answer = (id: string, authorKind: string, authorDisplayName: string) => ({
  id,
  questionId: "q-1",
  authorKind,
  authorDisplayName,
  body: `Answer from ${authorDisplayName}.`,
  state: "published",
  createdAt: ISO,
});
const QUESTION = {
  id: "q-1",
  productId: "boots",
  productName: "Trail boots",
  authorDisplayName: "Sam",
  body: "Do they run wide?",
  state: "published",
  submittedAt: ISO,
  publishedAt: ISO,
  answers: [
    answer("a-community", "community", "Kai"),
    answer("a-buyer", "verified_buyer", "Lee"),
    answer("a-merchant", "merchant", "Store"),
  ],
  answerCount: 3,
};

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

describe("community answers imported from another platform", () => {
  it("the client accepts the community author kind the API now returns", async () => {
    const client = createReviewsAdminClient({
      baseUrl: "https://reviews.example.test",
      fetchImpl: async () =>
        new Response(JSON.stringify([QUESTION]), {
          headers: { "content-type": "application/json" },
        }),
    });
    const [question] = await client.listQaQueue();
    expect(question?.answers?.map((a) => a.authorKind)).toEqual([
      "community",
      "verified_buyer",
      "merchant",
    ]);
  });

  it("labels a community answer Shopper with no verified buyer badge", async () => {
    const question = {
      ...QUESTION,
      submittedAt: new Date(ISO),
      publishedAt: new Date(ISO),
      answers: QUESTION.answers.map((a) => ({ ...a, createdAt: new Date(ISO) })),
    } as AdminQaQuestion;
    const view = mount(<AnswerList question={question} />);
    mounted.push(view);
    await settle();
    const community = view.container.querySelector('[data-answer="a-community"]')!;
    expect(community.textContent).toContain("Shopper");
    expect(community.textContent).not.toMatch(/verified/i);
    expect(community.textContent).not.toContain("Edit");
    const buyer = view.container.querySelector('[data-answer="a-buyer"]')!;
    expect(buyer.textContent).toContain("Verified buyer");
  });
});

describe("review sources", () => {
  it("names SMS review requests next to email ones", () => {
    expect(SOURCE_LABELS.request_sms).toBe("From an SMS review request");
    expect(SOURCE_LABELS.request_email).toBe("From a review request");
  });
});
