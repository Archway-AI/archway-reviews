import type pg from "pg";
import type { Actor } from "../../src/domain/actor.ts";
import type { Clock } from "../../src/domain/deadline.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createReviewCore,
  type ReviewCore,
  type SubmitReviewInput,
} from "../../src/service/review-core.ts";
import { createTestDb, type TestDb } from "./db.ts";

export const DAY = 24 * 60 * 60 * 1000;
export const MINUTE = 60 * 1000;

/** A clock the test moves by hand. Nothing in the core reads the database's `now()`. */
export class TestClock implements Clock {
  #now: Date;
  constructor(start = "2026-12-01T09:00:00.000Z") {
    this.#now = new Date(start);
  }
  now(): Date {
    return new Date(this.#now);
  }
  advance(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }
  set(iso: string): void {
    this.#now = new Date(iso);
  }
}

export const lead: Actor = { kind: "person", id: "person-lead", role: "lead" };
export const moderator: Actor = { kind: "person", id: "person-mod", role: "moderator" };
export const agent: Actor = { kind: "agent", id: "agent-1" };

export interface World {
  readonly db: TestDb;
  readonly pool: pg.Pool;
  readonly clock: TestClock;
  readonly core: ReviewCore;
  /** A fresh tenant, so tests in one file never see each other's reviews. */
  tenant(shopKey?: string): Promise<{ id: string; publicKey: string }>;
  close(): Promise<void>;
}

let counter = 0;

export async function createWorld(
  options: { beforeCommit?: () => void | Promise<void> } = {},
): Promise<World> {
  const db = await createTestDb();
  const clock = new TestClock();
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const core = createReviewCore({
    pool: db.pool,
    clock,
    keyring,
    ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}),
  });
  return {
    db,
    pool: db.pool,
    clock,
    core,
    async tenant(shopKey = `shop-${(counter += 1)}.myshopify.com`) {
      const tenant = await core.createTenant({ host: "shopify", shopKey });
      return { id: tenant.id, publicKey: tenant.publicKey };
    },
    close: () => db.drop(),
  };
}

export function reviewInput(overrides: Partial<SubmitReviewInput> = {}): SubmitReviewInput {
  return {
    subject: { kind: "product", productId: "prod-1" },
    content: { title: "Nice mug", body: "Keeps my tea warm for an hour.", rating: 4 },
    author: { customerId: "cust-1", displayName: "Sam", email: "sam@example.com" },
    order: { orderId: "order-1", lineItemId: "li-1" },
    ...overrides,
  };
}
