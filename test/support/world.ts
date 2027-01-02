import type pg from "pg";
import type { Actor } from "../../src/domain/actor.ts";
import type { Clock } from "../../src/domain/deadline.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import {
  createReviewCore,
  type ReviewCore,
  type SubmitReviewInput,
} from "../../src/service/review-core.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { activeProfileRevision, insertProfileRevision } from "../../src/store/profiles.ts";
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

export const lead: Extract<Actor, { kind: "person" }> = {
  kind: "person",
  id: "person-lead",
  role: "lead",
};
export const moderator: Extract<Actor, { kind: "person" }> = {
  kind: "person",
  id: "person-mod",
  role: "moderator",
};
export const agent: Extract<Actor, { kind: "agent" }> = { kind: "agent", id: "agent-1" };

/** Record an active installation using the tenant's own Shopify identity. */
export async function installTestShop(w: World, tenantId: string) {
  const result = await w.pool.query(
    `insert into host_install (tenant_id, host, shop_domain, installed_at, updated_at)
     select id, host, shop_key, $2, $2 from tenant where id=$1 and host='shopify'`,
    [tenantId, w.clock.now()],
  );
  if (result.rowCount !== 1) throw new Error("Expected one Shopify tenant");
}

/**
 * Turn rating metafield sync on, as a store does once it has cut over from its old reviews app.
 * New tenants start in migration mode (sync off), which queues no `sync_rating` job.
 */
export async function enableMetafieldSync(pool: pg.Pool, tenantId: string, now: Date) {
  await withTenantTransaction(pool, tenantId, async (db) => {
    const active = await activeProfileRevision(db, tenantId);
    if (!active) throw new Error("Expected a profile revision");
    if (active.profile.widgets.metafieldSyncEnabled) return;
    await insertProfileRevision(db, {
      tenantId,
      profile: {
        ...active.profile,
        widgets: { ...active.profile.widgets, metafieldSyncEnabled: true },
      },
      approvedById: "test",
      approvedByRole: "owner",
      now,
    });
  });
}

export interface World {
  readonly db: TestDb;
  readonly pool: pg.Pool;
  readonly clock: TestClock;
  readonly core: ReviewCore;
  /** A fresh tenant, so tests in one file never see each other's reviews. */
  tenant(shopKey?: string): Promise<{ id: string; publicKey: string }>;
  /** A fresh tenant past cutover: rating metafield sync is on. */
  liveTenant(shopKey?: string): Promise<{ id: string; publicKey: string }>;
  /**
   * `core.decide` for a test that means "decide what is there now": it fills in the revision a
   * moderator who had just read the item would send. Race tests call `core.decide` directly.
   */
  decide(
    tenantId: string,
    reviewId: string,
    command: Record<string, unknown>,
    actor: Actor,
    commandId: string,
  ): ReturnType<ReviewCore["decide"]>;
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
  const decide: World["decide"] = async (tenantId, reviewId, command, actor, commandId) => {
    const { rows } = await db.pool.query<{ current: number; published: number | null }>(
      "select current_revision as current, published_revision as published from review where id = $1",
      [reviewId],
    );
    const row = rows[0];
    const needsRevision =
      command.action === "publish" || command.action === "reject" || command.action === "unpublish";
    const revision =
      command.action === "unpublish" ? (row?.published ?? row?.current) : row?.current;
    return core.decide(
      tenantId,
      reviewId,
      needsRevision && command.revision === undefined && revision !== undefined
        ? { ...command, revision }
        : command,
      // Tests of the refusal pass a rule here; the type on `core.decide` is for real callers.
      actor as never,
      commandId,
    );
  };
  return {
    db,
    pool: db.pool,
    clock,
    core,
    decide,
    async tenant(shopKey = `shop-${(counter += 1)}.myshopify.com`) {
      const tenant = await core.createTenant({ host: "shopify", shopKey });
      return { id: tenant.id, publicKey: tenant.publicKey };
    },
    async liveTenant(shopKey = `shop-${(counter += 1)}.myshopify.com`) {
      const tenant = await core.createTenant({ host: "shopify", shopKey });
      await enableMetafieldSync(db.pool, tenant.id, clock.now());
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
