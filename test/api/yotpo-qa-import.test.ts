import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AdminAuthContext } from "../../src/api/admin-profile.ts";
import { createAdminQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { resolveEntitlements } from "../../src/domain/billing.ts";
import { emailHmac } from "../../src/domain/email.ts";
import { isRecord } from "../../src/domain/policy.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createPublicReads } from "../../src/service/public-reads.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { reviewsAppPool } from "../support/db.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

function source(host: "shopify" | "commerce", shopKey: string) {
  return {
    host,
    shopKey,
    account: "merchant-migration",
    sourceProductId: "sku-red",
    productId: "prod-1",
    questionCount: 1,
    answerCount: 1,
    questions: [
      {
        id: "9007199254740993",
        visibility: "public",
        body: "Does this fit a 14 inch laptop?",
        authorEmail: "asker@example.org",
        authorDisplayName: "Alex",
        createdAt: "2025-04-01T08:11:12.345Z",
        answers: [
          {
            id: "901",
            visibility: "public",
            authorKind: "merchant",
            body: "Yes, up to 15 inches.",
            authorDisplayName: "Team",
            createdAt: "2025-04-02T08:11:12.345Z",
          },
        ],
      },
    ],
  };
}

describe("Yotpo historical Q&A, separate from CSV reviews", () => {
  let w: World;
  let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
  let qa: ReturnType<typeof createQaAndAiService>;
  let auth: AdminAuthContext | null;
  const events: string[] = [];
  const keyring = derivedKeyring(
    { k1: new Uint8Array(32).fill(7), retired: new Uint8Array(32).fill(5) },
    "k1",
  );
  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
    qa = createQaAndAiService({
      pool,
      clock: w.clock,
      keyring,
      onQaEvent: (e) => {
        events.push(e.kind);
      },
    });
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });
  async function post(batch: unknown, planHash?: string, active = true) {
    const handler = createAdminQaAndAiHandler({
      qaAndAi: qa,
      authenticate: async () => auth,
      getEntitlements: async () =>
        resolveEntitlements({ planTier: "enterprise", status: active ? "active" : "cancelled" }),
    });
    const path = planHash === undefined ? "preview" : "apply";
    const response = await handler(
      new Request("https://reviews.example.org/v1/admin/qa/imports/yotpo/" + path, {
        method: "POST",
        body: JSON.stringify({ batch, planHash }),
        headers: { "content-type": "application/json" },
      }),
    );
    const data: unknown = await response.json();
    if (!isRecord(data)) throw new Error("Expected a JSON object");
    return { status: response.status, data };
  }
  async function previewHash(input: unknown) {
    const preview = await post(input);
    expect(preview.status).toBe(200);
    if (typeof preview.data.planHash !== "string") throw new Error("Missing plan hash");
    return preview.data.planHash;
  }
  it.each(["shopify", "commerce"] as const)(
    "stages once, keeps historical replies hidden and respects erasure on %s",
    async (host) => {
      const batch = source(host, host + "-qa.example.org");
      const { id } = await w.core.createTenant({ host, shopKey: batch.shopKey });
      auth = { tenantId: id, actor: lead };
      events.length = 0;
      const preview = await post(batch);
      expect(preview.status).toBe(200);
      expect(preview.data).toMatchObject({
        wouldCreate: 1,
        unchanged: 0,
        conflicts: 0,
        inserted: 0,
        answersInserted: 0,
      });
      expect(JSON.stringify(preview.data)).not.toContain("asker");
      const admin = () => qa.listAdminQuestions(id, { state: "all", limit: 10, offset: 0 }, lead);
      expect(await admin()).toHaveLength(0);
      const key = await previewHash(batch);
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      expect((await post({ ...batch, productId: "wrong" }, key)).status).toBe(409);
      const applied = await post(batch, key);
      expect(applied.data).toMatchObject({ inserted: 1, answersInserted: 1 });
      expect((await post(batch, key)).data).toMatchObject({ unchanged: 1, inserted: 0 });
      const [question] = await admin();
      expect(question).toMatchObject({
        state: "pending",
        productId: batch.productId,
        submittedAt: new Date(batch.questions[0]!.createdAt),
        answers: [{ state: "hidden", authorKind: "merchant", body: "Yes, up to 15 inches." }],
      });
      expect(await qa.listPublishedQa(id, batch.productId)).toEqual([]);
      const answer = question!.answers[0]!;
      await expect(
        qa.updateAnswer(id, answer.id, { state: "published" }, moderator),
      ).rejects.toMatchObject({
        code: "illegal_transition",
        detail: { reason: "question_not_published" },
      });
      expect(events).toEqual([]);
      await qa.moderateQuestion(id, question!.id, "published", lead);
      expect(await qa.listPublishedQa(id, batch.productId)).toMatchObject([{ answers: [] }]);
      await qa.updateAnswer(id, answer.id, { state: "published" }, moderator);
      expect(await qa.listPublishedQa(id, batch.productId)).toMatchObject([
        { answers: [{ body: answer.body }] },
      ]);
      expect(events).toEqual(["question.published", "answer.published"]);
      expect((await post(batch, key)).data.unchanged).toBe(1);
      expect((await admin())[0]!.state).toBe("published");
      const unseen = source(host, batch.shopKey);
      unseen.questions[0]!.id = "4321";
      unseen.questions[0]!.answers[0]!.id = "7654";
      const oldPlan = await previewHash(unseen);
      await qa.eraseQaForEmail(id, "asker@example.org");
      expect((await post(unseen, oldPlan)).status).toBe(409);
      expect((await post(batch, key)).status).toBe(409);
      expect(await admin()).toHaveLength(0);
      expect(await qa.listPublishedQa(id, batch.productId)).toEqual([]);
      const scrubbed = await w.pool.query(
        "select state,body,author_display_name from product_answer where tenant_id=$1",
        [id],
      );
      expect(scrubbed.rows).toEqual([
        { state: "erased", body: "[erased]", author_display_name: null },
      ]);
    },
  );

  it.each(["k1", "retired"])(
    "refuses a new source ID after customer erasure under %s",
    async (key) => {
      const batch = source("shopify", key + "-removed-qa.example.org");
      const { id } = await w.tenant(batch.shopKey);
      auth = { tenantId: id, actor: lead };
      const before = await previewHash(batch);
      const digest = emailHmac(keyring, id, "ASKER@example.org", key);
      await w.pool.query(
        `insert into suppression(tenant_id, email_hmac, email_key_id, reason, at, erasure_locked)
      values ($1,$2,$3,'host_consent',now(),true)`,
        [id, digest.hmac, key],
      );
      expect((await post(batch, before)).status).toBe(409);
      expect((await post(batch)).status).toBe(409);
      expect(await qa.listAdminQuestions(id, { state: "all", limit: 10, offset: 0 }, lead)).toEqual(
        [],
      );
      const other = await w.tenant(key + "-other-qa.example.org");
      auth = { tenantId: other.id, actor: lead };
      expect((await post(source("shopify", key + "-other-qa.example.org"))).status).toBe(200);
    },
  );

  it("previews a consistent set of questions and answers, or reports a competing writer", async () => {
    const batch = source("shopify", "writing-qa.example.org");
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const writer = await w.pool.connect();
    try {
      await writer.query("begin");
      await writer.query(
        "select pg_advisory_xact_lock(hashtextextended('reviews.yotpo_qa:' || $1::uuid::text,0))",
        [id],
      );
      expect(await post(batch)).toMatchObject({
        status: 409,
        data: { detail: { reason: "import_in_progress" } },
      });
    } finally {
      await writer.query("rollback");
      writer.release();
    }
    expect((await post(batch)).data.wouldCreate).toBe(1);
  });

  it("rejects unauthenticated, non-lead, expired and cross-store transfers", async () => {
    const batch = source("shopify", "lead-qa.example.org");
    const first = await w.tenant(batch.shopKey);
    auth = null;
    expect((await post(batch)).status).toBe(401);
    for (const actor of [agent, moderator]) {
      auth = { tenantId: first.id, actor };
      expect((await post(batch)).status).toBe(403);
    }
    auth = { tenantId: first.id, actor: lead };
    expect((await post(batch, undefined, false)).status).toBe(402);
    const hash = await previewHash(batch);
    expect((await post({ ...batch, host: "commerce" })).status).toBe(404);
    auth = { tenantId: first.id, actor: { ...lead, id: "second-lead" } };
    expect((await post(batch, hash)).status).toBe(409);
    const other = await w.tenant("other-qa.example.org");
    auth = { tenantId: other.id, actor: lead };
    expect((await post(batch, hash)).status).toBe(404);
    const otherBatch = { ...batch, shopKey: "other-qa.example.org" };
    expect((await post(otherBatch, hash)).status).toBe(409);
    expect((await post(otherBatch, await previewHash(otherBatch))).data.inserted).toBe(1);
    auth = { tenantId: first.id, actor: lead };
    expect((await post(batch, hash)).data.inserted).toBe(1);
    await w.pool.query("update tenant set uninstalled_at=now() where id=$1", [first.id]);
    expect((await post(batch, hash)).status).toBe(409);
    await w.pool.query("update tenant set uninstalled_at=null where id=$1", [first.id]);
    expect((await post(batch, hash)).status).toBe(409);
  });

  it("never guesses public status, authorship, identity, dates, counts or mappings", async () => {
    const batch = source("shopify", "restricted-qa.example.org");
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const q = batch.questions[0]!,
      a = q.answers[0]!;
    for (const invalid of [
      { ...batch, questions: [{ ...q, visibility: "private" }] },
      { ...batch, questions: [{ ...q, visibility: undefined }] },
      { ...batch, questions: [{ ...q, id: 42 }] },
      { ...batch, questions: [{ ...q, id: "0309" }] },
      { ...batch, questions: [{ ...q, authorEmail: "bad" }] },
      { ...batch, questions: [{ ...q, createdAt: "2025-02-30T08:11:12.345Z" }] },
      { ...batch, questions: [{ ...q, answers: [{ ...a, visibility: "hidden" }] }] },
      { ...batch, questions: [{ ...q, answers: [{ ...a, authorKind: "verified_buyer" }] }] },
      {
        ...batch,
        questions: [{ ...q, answers: [{ ...a, createdAt: "2023-12-01T00:00:00.000Z" }] }],
      },
      { ...batch, questions: [{ ...q, answers: [{ ...a, private: true }] }] },
      { ...batch, questionCount: 2, answerCount: 2, questions: [q, q] },
      { ...batch, questionCount: 2, answerCount: 2, questions: [q, { ...q, id: "88" }] },
      { ...batch, questions: [], questionCount: 0, answerCount: 0 },
      { ...batch, answerCount: 0 },
      { ...batch, sourceProductId: "" },
      { ...batch, productId: "a b" },
    ])
      expect((await post(invalid)).status).toBe(400);
    expect(await qa.listAdminQuestions(id, {}, lead)).toEqual([]);
  });

  it("reports edited, omitted and moved replies without writing any row of a conflicting slice", async () => {
    const batch = source("shopify", "delta-qa.example.org");
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const q = batch.questions[0]!,
      a = q.answers[0]!;
    expect((await post(batch, await previewHash(batch))).status).toBe(200);
    const fresh = { ...q, id: "45", answers: [] };
    for (const delta of [
      { ...batch, account: "another" },
      { ...batch, sourceProductId: "changed" },
      { ...batch, questions: [{ ...q, body: "Rewritten question?" }] },
      { ...batch, questions: [{ ...q, authorEmail: "new@example.org" }] },
      { ...batch, questions: [{ ...q, answers: [{ ...a, body: "Updated answer." }] }] },
      { ...batch, questions: [{ ...q, id: "56" }] },
      { ...batch, questions: [{ ...q, answers: [] }], answerCount: 0 },
    ]) {
      const input = { ...delta, questions: [...delta.questions, fresh], questionCount: 2 };
      expect((await post(input)).data).toMatchObject({ conflicts: 1, wouldCreate: 1 });
      expect((await post(input, await previewHash(input))).status).toBe(409);
    }
    expect(await qa.listAdminQuestions(id, {}, lead)).toMatchObject([
      { body: q.body, answers: [{ body: a.body }] },
    ]);
  });

  it("rolls back the entire slice on an answer failure and fences simultaneous replays", async () => {
    const batch = source("shopify", "rollback-qa.example.org");
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const first = batch.questions[0]!;
    batch.questions.push({ ...first, id: "47", answers: [{ ...first.answers[0]!, id: "912" }] });
    batch.questionCount = batch.answerCount = 2;
    const key = await previewHash(batch);
    await w.pool.query(`create function fail_import() returns trigger language plpgsql as $$
      begin if new.yotpo_id='912' then raise exception 'fixture'; end if;return new; end $$;
      create trigger fail_transfer before insert on product_answer for each row execute function fail_import()`);
    expect((await post(batch, key)).status).toBe(500);
    expect(await qa.listAdminQuestions(id, {}, lead)).toHaveLength(0);
    await w.pool.query("drop trigger fail_transfer on product_answer");
    const replies = await Promise.all([post(batch, key), post(batch, key)]);
    expect(replies.filter((r) => r.data.inserted === 2)).toHaveLength(1);
    for (const reply of replies) {
      if (reply.status === 409) expect(reply.data.detail).toEqual({ reason: "import_in_progress" });
      else expect(reply.status).toBe(200);
    }
    expect((await post(batch, key)).data.unchanged).toBe(2);
    expect(await qa.listAdminQuestions(id, {}, lead)).toHaveLength(2);
  });
  it("limits round trips as a slice grows, then reconciles every question and answer on retry", async () => {
    const counted = createQueryCounter(pool);
    const service = createQaAndAiService({ pool: counted.pool, clock: w.clock, keyring });
    const profile = process.env.REVIEWS_QA_BENCH === "1";
    for (const size of [1, 10, 50]) {
      const batch = source("shopify", "batch-" + size + ".example.org");
      const { id } = await w.tenant(batch.shopKey);
      const first = batch.questions[0]!;
      const times: number[] = [];
      const cpu = process.cpuUsage();
      const count = profile ? 101 : 1;
      for (let round = 0; round < count; round++) {
        const start = round * 50 + 1;
        batch.questions = Array.from({ length: size }, (_, i) => ({
          ...first,
          id: String(start + i),
          answers: [{ ...first.answers[0]!, id: String(start + i) }],
        }));
        batch.questionCount = batch.answerCount = size;
        counted.reset();
        const preview = await service.importYotpoQa(id, lead, batch, { mode: "preview" });
        expect(counted.sqlCount()).toBe(5);
        expect(preview.wouldCreate).toBe(size);
        const command = { mode: "apply", planHash: preview.planHash } as const;
        counted.reset();
        const t = performance.now();
        const added = await service.importYotpoQa(id, lead, batch, command);
        times.push(performance.now() - t);
        expect(added).toMatchObject({ inserted: size, answersInserted: size });
        expect(counted.sqlCount()).toBe(7);
        counted.reset();
        const replay = await service.importYotpoQa(id, lead, batch, command);
        expect(replay).toMatchObject({ unchanged: size, inserted: 0, answersInserted: 0 });
        expect(counted.sqlCount()).toBe(5);
      }
      if (profile) {
        const { user, system } = process.cpuUsage(cpu);
        times.sort((a, b) => a - b);
        const at = (pct: number) => times[Math.ceil((times.length * pct) / 100) - 1];
        console.info(
          JSON.stringify({
            qaThreads: size,
            count,
            applySql: 7,
            p50: at(50),
            p95: at(95),
            p99: at(99),
            cycleCpuMs: (user + system) / 1000,
            nodePeakKiB: process.resourceUsage().maxRSS,
          }),
        );
      }
      batch.questions.push({ ...first, id: "601234" });
      batch.questionCount = batch.answerCount = size + 1;
      if (size === 50)
        await expect(
          service.importYotpoQa(id, lead, batch, { mode: "preview" }),
        ).rejects.toMatchObject({ code: "invalid_command" });
    }
  }, 120000);

  it("imports a shopper's reply as a community answer and shows it as one once published", async () => {
    const batch = source("shopify", "community-qa.example.org");
    const reply = {
      ...batch.questions[0]!.answers[0]!,
      authorKind: "community",
      authorDisplayName: "Sam",
      body: "Mine fits a 14 inch laptop.",
    };
    batch.questions[0]!.answers = [reply];
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const key = await previewHash(batch);
    expect((await post(batch, key)).data).toMatchObject({ inserted: 1, answersInserted: 1 });
    expect((await post(batch, key)).data).toMatchObject({ unchanged: 1, conflicts: 0 });

    const [question] = await qa.listAdminQuestions(
      id,
      { state: "all", limit: 10, offset: 0 },
      lead,
    );
    await qa.moderateQuestion(id, question!.id, "published", lead);
    await qa.updateAnswer(id, question!.answers[0]!.id, { state: "published" }, moderator);

    const shown = { authorKind: "community", authorDisplayName: "Sam", body: reply.body };
    expect(await qa.listPublishedQa(id, batch.productId)).toMatchObject([{ answers: [shown] }]);
    const widget = await createPublicReads(pool).productWidgetBundle(id, batch.productId, {});
    expect(widget.qa).toMatchObject([{ answers: [shown] }]);
  });

  it("joins a matching open erasure and never includes the address in the receipt", async () => {
    const batch = source("shopify", "privacy-qa.example.org");
    const { id } = await w.tenant(batch.shopKey);
    auth = { tenantId: id, actor: lead };
    const digest = emailHmac(keyring, id, "asker@example.org");
    const jobs = await w.pool.query(
      `insert into customer_redaction_job(id,tenant_id,customer_id,email_hmacs,created_at,updated_at)
       values(gen_random_uuid(),$1,'buyer',$2,now(),now()) returning revision`,
      [id, JSON.stringify([digest])],
    );
    const result = await post(batch, await previewHash(batch));
    expect(result.status).toBe(200);
    expect(JSON.stringify(result.data)).not.toContain(digest.hmac);
    expect(JSON.stringify(result.data)).not.toContain("example.org");
    const changed = await w.pool.query(
      "select revision from customer_redaction_job where tenant_id=$1",
      [id],
    );
    expect(Number(changed.rows[0].revision)).toBe(Number(jobs.rows[0].revision) + 1);
  });
});
