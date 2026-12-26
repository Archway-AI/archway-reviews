// R4 group D: an uninstalled or redacting shop takes no new merchant write through review-core or
// qa-and-ai, and no AI draft. Each writer that locks a review row locks the tenant row first, as
// shop/redact does; the other order deadlocks against a redaction.
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_PUBLISH_POLICY } from "../../src/domain/policy.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

const INACTIVE = [
  ["uninstalled", "update tenant set uninstalled_at = now() where id = $1"],
  [
    "redacting",
    "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1",
  ],
] as const;

const TENANT_INACTIVE = { code: "illegal_transition", detail: { reason: "tenant_inactive" } };

const CONFIG = {
  schema: "archway.reviews.config.v1",
  publish_policy: { deadline_days: 7 },
} as const;

const PROFILE = {
  schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
  requestPolicy: {
    enabled: true,
    senderName: "Mug Store",
    postalAddress: "100 Main St, Austin, TX 78701",
    senderAdapter: "capture",
  },
} as const;

async function waitForLockWaiter(pool: pg.Pool): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const { rows } = await pool.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    );
    if (rows[0]!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no backend ever waited on a lock");
}

interface Write {
  /** The review row the write locks, when it locks one. */
  readonly reviewId?: string;
  readonly write: () => Promise<unknown>;
  /** What the write changes, read back. */
  readonly observe: () => Promise<unknown>;
}

describe("R4 group D tenant fencing", () => {
  let w: World;
  let qa: ReturnType<typeof createQaAndAiService>;
  beforeAll(async () => {
    w = await createWorld();
    qa = createQaAndAiService({ pool: w.pool, keyring, clock: w.clock });
  });
  afterAll(() => w.close());

  const one = async (sql: string, params: unknown[]) =>
    (await w.pool.query<{ v: unknown }>(sql, params)).rows[0]?.v;

  async function pendingReview(tenantId: string, body = "Keeps my tea warm for an hour.") {
    const { reviewId } = await w.core.submitReview(
      tenantId,
      reviewInput({ content: { body, rating: 3 } }),
    );
    return reviewId;
  }

  const decide = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId);
    return {
      reviewId,
      write: () => w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`),
      observe: () => one("select state as v from review where id = $1", [reviewId]),
    };
  };

  const resolveFlag = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId, "see https://r4d-flag.example");
    const flag = (await w.core.moderationItem(tenantId, reviewId)).review.pending.flags.find(
      (f) => f.check === "spam_links",
    );
    if (!flag) throw new Error("the link must raise a spam_links flag");
    return {
      reviewId,
      write: () => w.core.resolveFlag(tenantId, flag.id, "clear", moderator),
      observe: () => one("select status as v from screening_flag where id = $1", [flag.id]),
    };
  };

  const moderateMedia = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId);
    const { rows } = await w.pool.query<{ id: string }>(
      `insert into review_media (tenant_id, review_id, kind, storage_key, status)
       values ($1, $2, 'image', $3, 'pending') returning id`,
      [tenantId, reviewId, `media/${tenantId}/r4d.jpg`],
    );
    const mediaId = rows[0]!.id;
    return {
      reviewId,
      write: () => w.core.moderateMedia(tenantId, reviewId, mediaId, { action: "reject" }, lead),
      observe: () => one("select status as v from review_media where id = $1", [mediaId]),
    };
  };

  const setReviewAffiliation = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId);
    return {
      reviewId,
      write: () =>
        w.core.setReviewAffiliation(tenantId, reviewId, {
          affiliation: "employee",
          reason: "Works at the flagship store",
          actor: lead,
          commandId: `aff-${reviewId}`,
        }),
      observe: () => one("select affiliation::text as v from review where id = $1", [reviewId]),
    };
  };

  const setReviewAttributes = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId);
    return {
      reviewId,
      write: () =>
        qa.setReviewAttributes(tenantId, reviewId, [
          { attributeKey: "fit", attributeLabel: "Fit", valueText: "Small", numericScale: 2 },
        ]),
      observe: () =>
        one("select count(*)::int as v from review_attribute where review_id = $1", [reviewId]),
    };
  };

  const publishPolicy = async (tenantId: string): Promise<Write> => ({
    write: () =>
      w.core.publishPolicy(tenantId, { ...DEFAULT_PUBLISH_POLICY, deadline_days: 7 }, lead),
    observe: () => w.core.exportConfig(tenantId),
  });

  const applyConfig = async (tenantId: string): Promise<Write> => {
    const plan = await w.core.planConfig(tenantId, CONFIG);
    return {
      write: () => w.core.applyConfig(tenantId, CONFIG, plan, lead),
      observe: () => w.core.exportConfig(tenantId),
    };
  };

  const applyProfile = async (tenantId: string): Promise<Write> => {
    const plan = await w.core.planProfile(tenantId, PROFILE);
    return {
      write: () => w.core.applyProfile(tenantId, PROFILE, plan, lead),
      observe: () => w.core.exportProfile(tenantId),
    };
  };

  const draftReplyForReview = async (tenantId: string): Promise<Write> => {
    const reviewId = await pendingReview(tenantId);
    await w.decide(tenantId, reviewId, { action: "publish" }, lead, `pub-${reviewId}`);
    let modelCalls = 0;
    return {
      write: () =>
        qa.draftReplyForReview(
          tenantId,
          reviewId,
          async () => {
            modelCalls += 1;
            return "Thank you for the kind words about the mug.";
          },
          lead,
        ),
      observe: async () => modelCalls,
    };
  };

  const WRITES = Object.entries({
    decide,
    resolveFlag,
    moderateMedia,
    setReviewAffiliation,
    setReviewAttributes,
    publishPolicy,
    applyConfig,
    applyProfile,
    draftReplyForReview,
  });

  describe("an inactive shop gets tenant_inactive and no write", () => {
    const cases = WRITES.flatMap(([name, setup]) =>
      INACTIVE.map(([lifecycle, end]) => [name, lifecycle, setup, end] as const),
    );
    it.each(cases)("%s, for a shop that is %s", async (_, __, setup, end) => {
      const { id } = await w.tenant();
      const { write, observe } = await setup(id);
      const before = await observe();
      await w.pool.query(end, [id]);

      await expect(write()).rejects.toMatchObject(TENANT_INACTIVE);
      expect(await observe()).toEqual(before);
    });
  });

  describe("a writer waits on the tenant row before it locks the review", () => {
    const cases = WRITES.filter(([name]) =>
      [
        "decide",
        "resolveFlag",
        "moderateMedia",
        "setReviewAffiliation",
        "setReviewAttributes",
      ].includes(name),
    );
    it.each(cases)("%s", async (_, setup) => {
      const { id } = await w.tenant();
      const { reviewId, write, observe } = await setup(id);
      const before = await observe();
      const holder = await w.pool.connect();
      let writing: Promise<unknown> | undefined;
      try {
        // Hold the tenant row as shop/redact does. The write must queue on it holding no review.
        await holder.query("begin");
        await holder.query("select 1 from tenant where id = $1 for update", [id]);
        writing = write();
        await waitForLockWaiter(w.pool);
        await holder.query(
          "select 1 from review where tenant_id = $1 and id = $2 for update nowait",
          [id, reviewId],
        );
        await holder.query("commit");
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
      await writing;
      expect(await observe()).not.toEqual(before);
    });
  });
});
