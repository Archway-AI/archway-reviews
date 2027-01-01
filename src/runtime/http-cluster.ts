import cluster, { type Worker } from "node:cluster";
import { once } from "node:events";
import {
  createRateWindows,
  type RateCheck,
  type RateLimitResult,
  type RateWindow,
  type SharedRateLimit,
} from "../api/rate-limit.ts";

export interface RateQuestion extends RateCheck {
  readonly type: "reviews.rate";
  readonly id: number;
}

/** One request counted against every check together, or against none. */
export interface RateAllQuestion {
  readonly type: "reviews.rate.all";
  readonly id: number;
  readonly checks: readonly RateCheck[];
}

interface RateAnswer {
  readonly type: "reviews.rate.answer";
  readonly id: number;
  readonly allowed: boolean;
  readonly retryAfterSec: number;
}

export const MAX_PENDING_RATE_QUESTIONS = 1024;
export const MAX_RATE_CHECKS = 8;
const RATE_ANSWER_TIMEOUT_MS = 2_000;
const MAX_LIMIT_PER_MINUTE = 1_000_000;
const MAX_RETRY_AFTER_SEC = 61;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isIntegerIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

function isRateCheck(value: unknown): value is RateCheck {
  return (
    isRecord(value) &&
    typeof value.scope === "string" &&
    typeof value.key === "string" &&
    isIntegerIn(value.limitPerMinute, 1, MAX_LIMIT_PER_MINUTE) &&
    (value.window === "exact" || value.window === "counter")
  );
}

export function isRateQuestion(message: unknown): message is RateQuestion {
  return (
    isRecord(message) &&
    message.type === "reviews.rate" &&
    isIntegerIn(message.id, 0, Number.MAX_SAFE_INTEGER) &&
    isRateCheck(message)
  );
}

export function isRateAllQuestion(message: unknown): message is RateAllQuestion {
  return (
    isRecord(message) &&
    message.type === "reviews.rate.all" &&
    isIntegerIn(message.id, 0, Number.MAX_SAFE_INTEGER) &&
    Array.isArray(message.checks) &&
    message.checks.length >= 1 &&
    message.checks.length <= MAX_RATE_CHECKS &&
    message.checks.every(isRateCheck)
  );
}

function isRateAnswer(message: unknown): message is RateAnswer {
  return (
    isRecord(message) &&
    message.type === "reviews.rate.answer" &&
    isIntegerIn(message.id, 0, Number.MAX_SAFE_INTEGER) &&
    typeof message.allowed === "boolean" &&
    (message.allowed
      ? message.retryAfterSec === 0
      : isIntegerIn(message.retryAfterSec, 1, MAX_RETRY_AFTER_SEC))
  );
}

/** The part of `process` a worker talks to its primary through. */
export interface PrimaryChannel {
  send?(
    message: unknown,
    sendHandle: undefined,
    options: undefined,
    callback: (error: Error | null) => void,
  ): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "disconnect", listener: () => void): unknown;
}

/**
 * For a worker process: asks the primary, which holds the one set of rate windows for the whole
 * cluster. A question ends in an answer or an error, never in a wait without end: the send
 * failed, the primary disconnected, no valid answer came within `timeoutMs`, or
 * `MAX_PENDING_RATE_QUESTIONS` are already waiting. `send` returning false only means the
 * channel is backed up. The question is still queued, so that is no error.
 */
export function createPrimaryRateLimit(
  channel: PrimaryChannel = process,
  timeoutMs = RATE_ANSWER_TIMEOUT_MS,
): SharedRateLimit {
  const waiting = new Map<
    number,
    {
      readonly resolve: (result: RateLimitResult) => void;
      readonly reject: (error: Error) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();
  let nextId = 0;
  function take(id: number) {
    const question = waiting.get(id);
    if (!question) return undefined;
    waiting.delete(id);
    clearTimeout(question.timer);
    return question;
  }
  channel.on("message", (message: unknown) => {
    if (!isRateAnswer(message)) return;
    take(message.id)?.resolve({ allowed: message.allowed, retryAfterSec: message.retryAfterSec });
  });
  channel.on("disconnect", () => {
    for (const id of waiting.keys()) {
      take(id)?.reject(new Error("The cluster primary disconnected"));
    }
  });
  const ask = (
    toQuestion: (id: number) => RateQuestion | RateAllQuestion,
  ): Promise<RateLimitResult> =>
    new Promise((resolve, reject) => {
      if (waiting.size >= MAX_PENDING_RATE_QUESTIONS) {
        reject(new Error("Too many rate questions wait for the cluster primary"));
        return;
      }
      const id = nextId;
      nextId = (nextId + 1) % Number.MAX_SAFE_INTEGER;
      const question = toQuestion(id);
      const timer = setTimeout(() => {
        take(id)?.reject(new Error("The cluster primary did not answer in time"));
      }, timeoutMs);
      timer.unref();
      waiting.set(id, { resolve, reject, timer });
      try {
        if (!channel.send) throw new Error("The cluster primary is not reachable");
        channel.send(question, undefined, undefined, (error) => {
          if (error) take(id)?.reject(error);
        });
      } catch (error) {
        take(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  return Object.assign(
    (scope: string, key: string, limitPerMinute: number, window: RateWindow = "exact") =>
      ask((id) => ({ type: "reviews.rate", id, scope, key, limitPerMinute, window })),
    {
      checkAll: (checks: readonly RateCheck[]) =>
        ask((id) => ({ type: "reviews.rate.all", id, checks })),
    },
  );
}

/** A worker that disconnects while its answer is on the way no longer needs the answer. */
function ignoreSendError(): void {}

export interface HttpClusterOptions {
  /** How many worker processes share the port. */
  readonly workers: number;
  /** The script each worker runs. It must listen on the port its environment names. */
  readonly exec: string;
  /** The environment of worker `index`, counted from 1. */
  readonly envFor: (index: number) => NodeJS.ProcessEnv;
  readonly onMessage?: (index: number, message: unknown) => void;
  /** A worker exited while the cluster was not closing. Called at most once. */
  readonly onWorkerLost?: (index: number) => void;
}

export interface HttpCluster {
  /**
   * Sends `signal` to every worker and waits for all of them to drain and exit. Resolves true
   * when every worker exited with code 0.
   */
  close(signal?: NodeJS.Signals): Promise<boolean>;
}

/**
 * Forks the workers and resolves once every one of them listens. `node:cluster` hands each
 * connection to a worker. The primary keeps the per-IP rate windows, so a limit holds across the
 * workers. A worker that exits before all listen, even one that already listened, stops the
 * others and rejects.
 */
export async function startHttpCluster(options: HttpClusterOptions): Promise<HttpCluster> {
  cluster.setupPrimary({ exec: options.exec });
  let serving = false;
  let closing = false;
  let lost = false;
  const decideRate = createRateWindows();
  const exits: Promise<boolean>[] = [];
  const forked: Worker[] = [];
  const listening: Promise<unknown>[] = [];
  const earlyExits: Promise<never>[] = [];
  for (let index = 1; index <= options.workers; index++) {
    const worker = cluster.fork(options.envFor(index));
    forked.push(worker);
    const exited = once(worker, "exit").then(([code]) => code === 0);
    exits.push(exited);
    listening.push(once(worker, "listening"));
    earlyExits.push(
      exited.then(() => {
        throw new Error(`HTTP worker ${index} exited before every worker listened`);
      }),
    );
    worker.on("message", (message: unknown) => {
      if (!isRateQuestion(message) && !isRateAllQuestion(message)) {
        if (
          isRecord(message) &&
          (message.type === "reviews.rate" || message.type === "reviews.rate.all") &&
          isIntegerIn(message.id, 0, Number.MAX_SAFE_INTEGER)
        ) {
          const refused: RateAnswer = {
            type: "reviews.rate.answer",
            id: message.id,
            allowed: false,
            retryAfterSec: 1,
          };
          if (worker.isConnected()) worker.send(refused, ignoreSendError);
          return;
        }
        return options.onMessage?.(index, message);
      }
      const answer: RateAnswer = {
        type: "reviews.rate.answer",
        id: message.id,
        ...decideRate(message.type === "reviews.rate" ? [message] : message.checks),
      };
      if (worker.isConnected()) worker.send(answer, ignoreSendError);
    });
    void exited.then(() => {
      if (!serving || closing || lost) return;
      lost = true;
      options.onWorkerLost?.(index);
    });
  }

  async function close(signal: NodeJS.Signals = "SIGTERM"): Promise<boolean> {
    closing = true;
    for (const worker of forked) {
      if (!worker.isDead()) worker.process.kill(signal);
    }
    return (await Promise.all(exits)).every(Boolean);
  }

  try {
    await Promise.race([Promise.all(listening), ...earlyExits]);
  } catch (error) {
    await close();
    throw error;
  }
  serving = true;
  return { close };
}
