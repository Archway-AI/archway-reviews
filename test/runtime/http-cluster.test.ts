import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPrimaryRateLimit,
  isRateAllQuestion,
  isRateQuestion,
  MAX_PENDING_RATE_QUESTIONS,
  MAX_RATE_CHECKS,
  type PrimaryChannel,
  type RateAllQuestion,
  type RateQuestion,
} from "../../src/runtime/http-cluster.ts";

type SendCallback = (error: Error | null) => void;

type Question = RateQuestion | RateAllQuestion;

function fakePrimary(send?: (question: Question, callback: SendCallback) => boolean) {
  const events = new EventEmitter();
  const asked: Question[] = [];
  const channel: PrimaryChannel = {
    on: (event, listener) => events.on(event, listener),
    send(message, _handle, _options, callback) {
      if (!isRateQuestion(message) && !isRateAllQuestion(message)) {
        throw new Error("the worker sent no rate question");
      }
      asked.push(message);
      return send ? send(message, callback) : true;
    },
  };
  return {
    channel,
    asked,
    answer: (message: unknown) => events.emit("message", message),
    disconnect: () => events.emit("disconnect"),
  };
}

const allowed = (id: number) => ({
  type: "reviews.rate.answer",
  id,
  allowed: true,
  retryAfterSec: 0,
});

describe("rate questions from a worker to the cluster primary", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks with the scope, key, limit and window, and resolves with the answer", async () => {
    const primary = fakePrimary();
    const limit = createPrimaryRateLimit(primary.channel);
    const first = limit("public-reads", "203.0.113.1", 600, "counter");
    const second = limit("public-questions", "203.0.113.1", 10);
    expect(primary.asked).toEqual([
      {
        type: "reviews.rate",
        id: 0,
        scope: "public-reads",
        key: "203.0.113.1",
        limitPerMinute: 600,
        window: "counter",
      },
      {
        type: "reviews.rate",
        id: 1,
        scope: "public-questions",
        key: "203.0.113.1",
        limitPerMinute: 10,
        window: "exact",
      },
    ]);
    primary.answer({ type: "reviews.rate.answer", id: 1, allowed: false, retryAfterSec: 61 });
    primary.answer(allowed(0));
    expect(await first).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(await second).toEqual({ allowed: false, retryAfterSec: 61 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks once for a list of checks the primary decides together", async () => {
    const primary = fakePrimary();
    const checks = [
      { scope: "ai-generation-actor", key: "a", limitPerMinute: 1, window: "counter" },
      { scope: "ai-generation-tenant", key: "t", limitPerMinute: 2, window: "counter" },
    ] as const;
    const outcome = createPrimaryRateLimit(primary.channel).checkAll(checks);
    expect(primary.asked).toEqual([{ type: "reviews.rate.all", id: 0, checks }]);
    primary.answer({ type: "reviews.rate.answer", id: 0, allowed: false, retryAfterSec: 30 });
    expect(await outcome).toEqual({ allowed: false, retryAfterSec: 30 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats send returning false as backpressure and resolves on the later answer", async () => {
    const primary = fakePrimary((_question, callback) => {
      queueMicrotask(() => callback(null));
      return false;
    });
    const limit = createPrimaryRateLimit(primary.channel);
    const asked = limit("public-reads", "ip", 600, "counter");
    await vi.advanceTimersByTimeAsync(1_500);
    primary.answer(allowed(0));
    expect(await asked).toEqual({ allowed: true, retryAfterSec: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects when the send callback reports an error, and forgets the question", async () => {
    const primary = fakePrimary((_question, callback) => {
      queueMicrotask(() => callback(new Error("EPIPE")));
      return true;
    });
    const limit = createPrimaryRateLimit(primary.channel);
    await expect(limit("public-reads", "ip", 600, "counter")).rejects.toThrow("EPIPE");
    expect(vi.getTimerCount()).toBe(0);
    primary.answer(allowed(0));
  });

  it("rejects when send throws or the process has no channel, and forgets the question", async () => {
    const throwing = fakePrimary(() => {
      throw new Error("ERR_IPC_CHANNEL_CLOSED");
    });
    await expect(
      createPrimaryRateLimit(throwing.channel)("public-reads", "ip", 600, "counter"),
    ).rejects.toThrow("ERR_IPC_CHANNEL_CLOSED");
    await expect(
      createPrimaryRateLimit({ on: () => undefined })("public-reads", "ip", 600, "counter"),
    ).rejects.toThrow("The cluster primary is not reachable");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects after the timeout when no answer comes, and ignores the answer that comes late", async () => {
    const primary = fakePrimary();
    const limit = createPrimaryRateLimit(primary.channel);
    const outcome = limit("public-reads", "ip", 600, "counter").catch((error: Error) => error);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toEqual(new Error("The cluster primary did not answer in time"));
    primary.answer(allowed(0));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { name: "a refusal with no wait", answer: { ...allowed(0), allowed: false } },
    {
      name: "a refusal past 61 seconds",
      answer: { ...allowed(0), allowed: false, retryAfterSec: 62 },
    },
    { name: "a part of a second", answer: { ...allowed(0), allowed: false, retryAfterSec: 1.5 } },
    { name: "an allowance with a wait", answer: { ...allowed(0), retryAfterSec: 5 } },
    { name: "a negative id", answer: allowed(-1) },
    { name: "a fractional id", answer: allowed(0.5) },
    { name: "a text id", answer: { ...allowed(0), id: "0" } },
    { name: "no allowed flag", answer: { type: "reviews.rate.answer", id: 0, retryAfterSec: 0 } },
    { name: "another message type", answer: { ...allowed(0), type: "reviews.rate" } },
    { name: "no object", answer: null },
  ])("ignores a malformed answer ($name) and times out", async ({ answer }) => {
    const primary = fakePrimary();
    const limit = createPrimaryRateLimit(primary.channel, 250);
    const outcome = limit("public-reads", "ip", 600, "counter").catch((error: Error) => error);
    primary.answer(answer);
    await vi.advanceTimersByTimeAsync(250);
    expect(await outcome).toEqual(new Error("The cluster primary did not answer in time"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects every waiting question when the primary disconnects", async () => {
    const primary = fakePrimary();
    const limit = createPrimaryRateLimit(primary.channel);
    const outcomes = [0, 1, 2].map((n) =>
      limit("public-reads", `ip-${n}`, 600, "counter").catch((error: Error) => error.message),
    );
    primary.disconnect();
    expect(await Promise.all(outcomes)).toEqual(
      Array.from({ length: 3 }, () => "The cluster primary disconnected"),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds at most 1024 questions, and takes new ones again once those are settled", async () => {
    expect(MAX_PENDING_RATE_QUESTIONS).toBe(1024);
    const primary = fakePrimary();
    const limit = createPrimaryRateLimit(primary.channel);
    const waiting = Array.from({ length: MAX_PENDING_RATE_QUESTIONS }, (_, n) =>
      limit("public-reads", `ip-${n}`, 600, "counter").catch((error: Error) => error.message),
    );
    await expect(limit("public-reads", "one-more", 600, "counter")).rejects.toThrow(
      "Too many rate questions wait for the cluster primary",
    );
    expect(primary.asked).toHaveLength(MAX_PENDING_RATE_QUESTIONS);

    primary.answer(allowed(0));
    const next = limit("public-reads", "after-one-answer", 600, "counter");
    primary.answer(allowed(MAX_PENDING_RATE_QUESTIONS));
    expect(await next).toEqual({ allowed: true, retryAfterSec: 0 });

    await vi.advanceTimersByTimeAsync(2_000);
    expect((await Promise.all(waiting)).slice(1)).toEqual(
      Array.from(
        { length: MAX_PENDING_RATE_QUESTIONS - 1 },
        () => "The cluster primary did not answer in time",
      ),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("rate questions the primary accepts", () => {
  const question = {
    type: "reviews.rate",
    id: 0,
    scope: "public-reads",
    key: "203.0.113.1",
    limitPerMinute: 600,
    window: "counter",
  };

  it("accepts the two windows and the limit bounds", () => {
    expect(isRateQuestion(question)).toBe(true);
    expect(isRateQuestion({ ...question, window: "exact", limitPerMinute: 1 })).toBe(true);
    expect(isRateQuestion({ ...question, limitPerMinute: 1_000_000 })).toBe(true);
    expect(isRateQuestion({ ...question, id: Number.MAX_SAFE_INTEGER })).toBe(true);
  });

  it.each([
    { id: -1 },
    { id: 1.5 },
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: "0" },
    { limitPerMinute: 0 },
    { limitPerMinute: 1_000_001 },
    { limitPerMinute: 10.5 },
    { limitPerMinute: Number.NaN },
    { window: "sliding" },
    { window: undefined },
    { scope: 7 },
    { key: null },
    { type: "reviews.rate.answer" },
  ])("refuses %j", (change) => {
    expect(isRateQuestion({ ...question, ...change })).toBe(false);
  });
});

describe("check lists the primary accepts", () => {
  const check = { scope: "ai-generation-actor", key: "a", limitPerMinute: 1, window: "counter" };
  const question = { type: "reviews.rate.all", id: 0, checks: [check] };

  it("accepts one to eight valid checks", () => {
    expect(isRateAllQuestion(question)).toBe(true);
    expect(
      isRateAllQuestion({
        ...question,
        checks: Array.from({ length: MAX_RATE_CHECKS }, () => check),
      }),
    ).toBe(true);
  });

  it.each([
    { checks: [] },
    { checks: Array.from({ length: MAX_RATE_CHECKS + 1 }, () => check) },
    { checks: [{ ...check, limitPerMinute: 0 }] },
    { checks: [{ ...check, window: "sliding" }] },
    { checks: check },
    { id: -1 },
    { type: "reviews.rate" },
  ])("refuses %j", (change) => {
    expect(isRateAllQuestion({ ...question, ...change })).toBe(false);
  });
});
