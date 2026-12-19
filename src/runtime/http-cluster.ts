import cluster, { type Worker } from "node:cluster";
import { once } from "node:events";
import { createRateLimiter, type SharedRateLimit } from "../api/rate-limit.ts";

interface RateQuestion {
  readonly type: "reviews.rate";
  readonly id: number;
  readonly scope: string;
  readonly key: string;
  readonly limitPerMinute: number;
}

interface RateAnswer {
  readonly type: "reviews.rate.answer";
  readonly id: number;
  readonly allowed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function isRateQuestion(message: unknown): message is RateQuestion {
  return (
    isRecord(message) &&
    message.type === "reviews.rate" &&
    typeof message.id === "number" &&
    typeof message.scope === "string" &&
    typeof message.key === "string" &&
    typeof message.limitPerMinute === "number"
  );
}

function isRateAnswer(message: unknown): message is RateAnswer {
  return (
    isRecord(message) &&
    message.type === "reviews.rate.answer" &&
    typeof message.id === "number" &&
    typeof message.allowed === "boolean"
  );
}

/**
 * For a worker process: asks the primary, which holds the one set of rate windows for the whole
 * cluster. A worker exits when its primary goes away, so an unanswered question ends with it.
 */
export function createPrimaryRateLimit(): SharedRateLimit {
  const waiting = new Map<number, (allowed: boolean) => void>();
  let nextId = 0;
  process.on("message", (message: unknown) => {
    if (!isRateAnswer(message)) return;
    waiting.get(message.id)?.(message.allowed);
    waiting.delete(message.id);
  });
  return (scope, key, limitPerMinute) =>
    new Promise((resolve, reject) => {
      const question: RateQuestion = {
        type: "reviews.rate",
        id: nextId++,
        scope,
        key,
        limitPerMinute,
      };
      waiting.set(question.id, resolve);
      if (!process.send?.(question)) {
        waiting.delete(question.id);
        reject(new Error("The cluster primary is not reachable"));
      }
    });
}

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
 * workers. A worker that exits before all listen stops the others and rejects.
 */
export async function startHttpCluster(options: HttpClusterOptions): Promise<HttpCluster> {
  cluster.setupPrimary({ exec: options.exec });
  let serving = false;
  let closing = false;
  let lost = false;
  const limiters = new Map<string, (key: string) => boolean>();
  function allowRate(question: RateQuestion): boolean {
    const name = `${question.scope}\n${question.limitPerMinute}`;
    let limiter = limiters.get(name);
    if (!limiter) {
      limiter = createRateLimiter(question.limitPerMinute);
      limiters.set(name, limiter);
    }
    return limiter(question.key);
  }
  const exits: Promise<boolean>[] = [];
  const forked: Worker[] = [];
  const listening: Promise<unknown>[] = [];
  for (let index = 1; index <= options.workers; index++) {
    const worker = cluster.fork(options.envFor(index));
    forked.push(worker);
    const exited = once(worker, "exit").then(([code]) => code === 0);
    exits.push(exited);
    listening.push(
      Promise.race([
        once(worker, "listening"),
        exited.then(() => {
          throw new Error(`HTTP worker ${index} exited before it listened`);
        }),
      ]),
    );
    worker.on("message", (message: unknown) => {
      if (!isRateQuestion(message)) return options.onMessage?.(index, message);
      const answer: RateAnswer = {
        type: "reviews.rate.answer",
        id: message.id,
        allowed: allowRate(message),
      };
      if (worker.isConnected()) worker.send(answer);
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
    await Promise.all(listening);
  } catch (error) {
    await close();
    throw error;
  }
  serving = true;
  return { close };
}
