// Bulk publish and reject (16 CFR 465, R7a): one immutable decision per review, idempotent on the
// command id, rating-blind input, bulk reject only with a flag of the reason's check.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/domain/actor.ts";
import {
  BulkReasonRefusal,
  bulkDecide,
  parseBulkDecide,
} from "../../src/service/bulk-moderation.ts";
import { agent, createWorld, lead, moderator, reviewInput, type World } from "../support/world.ts";

const EMAIL = "shopper.bulk@example.com";
const items = (ids: readonly string[]) =>
  ids.map((reviewId) => ({ reviewId, expectedRevision: 1 }));

describe("bulk decide", () => {
  let w: World;
  let tenantId: string;
  beforeAll(async () => {
    w = await createWorld();
    tenantId = (await w.tenant()).id;
  });
  afterAll(() => w.close());

  const submit = async (body = "Keeps my tea warm for an hour.", rating: 1 | 5 = 1) =>
    (await w.core.submitReview(tenantId, reviewInput({ content: { body, rating } }))).reviewId;
  const flagged = () => submit(`Arrived broken. Write to ${EMAIL} about it.`);
  const decisions = async () =>
    (
      await w.pool.query<{ reviewId: string; commandId: string; action: string }>(
        `select review_id as "reviewId", command_id as "commandId", action
         from decision where tenant_id = $1 order by at, id`,
        [tenantId],
      )
    ).rows;
  const stateOf = async (id: string) =>
    (await w.pool.query<{ state: string }>("select state from review where id = $1", [id])).rows[0]
      ?.state;
  const flagsOf = async (id: string) => (await w.core.moderationItem(tenantId, id)).review.pending;
  const run = (raw: unknown, actor: Actor = moderator) => bulkDecide(w.core, tenantId, raw, actor);

  it("publishes N pending reviews with N decision rows, and a retry replays them", async () => {
    const ids = [await submit(), await submit(), await submit()];
    const before = (await decisions()).length;
    const command = { action: "publish", commandId: "bulk-pub-1", items: items(ids) };

    const result = await run(command);
    expect(result.failed).toEqual([]);
    expect(result.succeeded.map((entry) => entry.reviewId)).toEqual(ids);
    for (const entry of result.succeeded) {
      expect(entry.decision).toMatchObject({
        reviewId: entry.reviewId,
        action: "publish",
        revisionN: 1,
        stateBefore: "pending",
        stateAfter: "published",
        commandId: `bulk-pub-1:${entry.reviewId}`,
        actor: { kind: "person", id: moderator.id, role: "moderator" },
      });
      expect(entry).not.toHaveProperty("replayed");
    }
    const rows = await decisions();
    expect(rows).toHaveLength(before + 3);
    for (const id of ids) expect(await stateOf(id)).toBe("published");

    const again = await run(command);
    expect(again.failed).toEqual([]);
    expect(again.succeeded.map((entry) => entry.decision.id)).toEqual(
      result.succeeded.map((entry) => entry.decision.id),
    );
    expect(await decisions()).toHaveLength(before + 3);
  });

  it("refuses a recovery after an upload wins the review lock without changing the text revision", async () => {
    const id = await submit();
    const before = (await decisions()).length;
    const command = { action: "publish", commandId: "recovery-upload-race", items: items([id]) };
    const recovery = { ...command, requireNoPendingMedia: true };
    expect((await w.core.moderationItem(tenantId, id)).review.media ?? []).toHaveLength(0);
    const upload = await w.pool.connect();
    let retry: ReturnType<typeof run> | undefined;
    try {
      await upload.query("begin");
      // Collection takes this row lock before attaching the sanitized image or video.
      await upload.query("select id from review where tenant_id=$1 and id=$2 for update", [
        tenantId,
        id,
      ]);
      await upload.query(
        "insert into review_media (tenant_id,review_id,kind,storage_key,status) values ($1,$2,'video','pending-video','pending')",
        [tenantId, id],
      );
      retry = run(recovery);
      await expect
        .poll(
          async () =>
            (
              await upload.query(
                "select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
              )
            ).rowCount,
        )
        .toBe(1);
      await upload.query("commit");
    } finally {
      upload.release(true);
    }
    expect(await retry).toMatchObject({
      succeeded: [],
      failed: [{ reviewId: id, code: "pending_media" }],
    });
    expect(await stateOf(id)).toBe("pending");
    expect((await w.core.moderationItem(tenantId, id)).review.media).toMatchObject([
      { status: "pending" },
    ]);
    expect(await decisions()).toHaveLength(before);
    const ordinary = await run(command);
    expect(ordinary.succeeded).toHaveLength(1);
    expect(
      (await w.pool.query("select status from review_media where review_id=$1", [id])).rows,
    ).toEqual([{ status: "published" }]);
    await w.pool.query(
      "insert into review_media (tenant_id,review_id,kind,storage_key,status) values ($1,$2,'image','late-photo','pending')",
      [tenantId, id],
    );
    expect(await run(recovery)).toEqual(ordinary);
    expect(
      (
        await w.pool.query("select status from review_media where review_id=$1 and kind='image'", [
          id,
        ])
      ).rows,
    ).toEqual([{ status: "pending" }]);
    expect(await decisions()).toHaveLength(before + 1);
  });

  it("rejects with a bulk reason, citing an upheld flag over an open one, and replays on retry", async () => {
    const twoFlags = await submit(`Broken. Mail ${EMAIL} or call 415-555-0134 please.`);
    const oneFlag = await flagged();
    const pending = await flagsOf(twoFlags);
    const personal = pending.flags.filter((flag) => flag.check === "personal_info");
    expect(personal.length).toBeGreaterThanOrEqual(2);
    const upheld = personal[personal.length - 1]!;
    await w.core.resolveFlag(tenantId, upheld.id, "uphold", lead);
    const openFlag = (await flagsOf(oneFlag)).flags.find((f) => f.check === "personal_info")!;
    const before = (await decisions()).length;

    const command = {
      action: "reject",
      reason: "personal_info",
      commandId: "bulk-rej-1",
      items: items([twoFlags, oneFlag]),
    };
    const result = await run(command);
    expect(result.failed).toEqual([]);
    expect(result.succeeded).toEqual([
      {
        reviewId: twoFlags,
        decision: expect.objectContaining({
          action: "reject",
          reason: "personal_info",
          evidence: { kind: "flag", flagId: upheld.id },
          stateAfter: "rejected",
        }),
      },
      {
        reviewId: oneFlag,
        decision: expect.objectContaining({ evidence: { kind: "flag", flagId: openFlag.id } }),
      },
    ]);
    expect(await decisions()).toHaveLength(before + 2);

    const again = await run(command);
    expect(again.failed).toEqual([]);
    expect(again.succeeded.map((entry) => entry.decision.id)).toEqual(
      result.succeeded.map((entry) => entry.decision.id),
    );
    expect(await decisions()).toHaveLength(before + 2);
  });

  it.each([1, 5] as const)(
    "recovers a lost rejection and undoes only that decision once with a %i-star review",
    async (rating) => {
      const first = await submit(
        `Arrived broken. Write to ${EMAIL} about it.`,
        rating === 1 ? 5 : 1,
      );
      const lost = await submit(`Excellent mug. Questions? Write to ${EMAIL}.`, rating);
      const clean = await submit(undefined, rating);
      const before = (await decisions()).length;
      const command = {
        action: "reject",
        reason: "personal_info",
        commandId: "bulk-partial-recovery",
        items: items([first, lost, clean]),
      };
      const result = await bulkDecide(
        {
          moderationItem: w.core.moderationItem,
          async decide(...args) {
            const saved = await w.core.decide(...args);
            if (args[1] === lost) throw new Error("Response lost after commit");
            return saved;
          },
        },
        tenantId,
        command,
        moderator,
      );
      expect(result.succeeded.map((row) => row.reviewId)).toEqual([first]);
      expect(result.failed).toMatchObject([
        { reviewId: lost, code: "internal_error" },
        { reviewId: clean, code: "evidence_required" },
      ]);
      expect(await decisions()).toHaveLength(before + 2);
      const retry = { ...command, items: items([lost]) };
      const recovered = await run(retry);
      expect(recovered.failed).toEqual([]);
      const target = recovered.succeeded[0]!.decision;
      expect(target.reviewId).toBe(lost);
      expect(await decisions()).toHaveLength(before + 2);

      const undo = (id = `undo-bulk:${target.id}`) =>
        w.core.decide(tenantId, lost, { action: "revert", decisionId: target.id }, moderator, id);
      const reverted = await undo();
      expect(await undo()).toMatchObject({ id: reverted.id });
      expect((await run(retry)).succeeded[0]!.decision.id).toBe(target.id);
      expect(await decisions()).toHaveLength(before + 3);
      expect(await stateOf(first)).toBe("rejected");
      expect(await stateOf(lost)).toBe("pending");
      expect(await stateOf(clean)).toBe("pending");

      expect((await run({ ...retry, commandId: "later-rejection" })).failed).toEqual([]);
      await expect(undo("stale-revert")).rejects.toMatchObject({ code: "decision_not_revertable" });
      expect(await stateOf(lost)).toBe("rejected");
      expect(await decisions()).toHaveLength(before + 4);

      const publication = await run({
        action: "publish",
        commandId: "publish-clean",
        items: items([clean]),
      });
      expect(publication.failed).toEqual([]);
      expect(await stateOf(clean)).toBe("published");
      expect(await decisions()).toHaveLength(before + 5);
    },
  );

  it("fails a review with no usable flag as evidence_required and decides the rest", async () => {
    const clean = await submit();
    const cleared = await flagged();
    const flag = (await flagsOf(cleared)).flags.find((f) => f.check === "personal_info")!;
    await w.core.resolveFlag(tenantId, flag.id, "clear", lead);
    const good = await flagged();
    const before = (await decisions()).length;

    const result = await run({
      action: "reject",
      reason: "personal_info",
      commandId: "bulk-rej-2",
      items: items([clean, cleared, good]),
    });
    expect(result.succeeded.map((entry) => entry.reviewId)).toEqual([good]);
    expect(result.failed).toEqual([
      { reviewId: clean, code: "evidence_required", message: expect.any(String) },
      { reviewId: cleared, code: "evidence_required", message: expect.any(String) },
    ]);
    expect(await decisions()).toHaveLength(before + 1);
    expect(await stateOf(clean)).toBe("pending");
    expect(await stateOf(cleared)).toBe("pending");
  });

  it("refuses evidence that is not a flag for that review only", async () => {
    const quoted = await flagged();
    const other = await flagged();
    const result = await run({
      action: "reject",
      reason: "personal_info",
      commandId: "bulk-rej-3",
      items: [
        { reviewId: quoted, expectedRevision: 1, evidence: { kind: "span", quote: EMAIL } },
        { reviewId: other, expectedRevision: 1 },
      ],
    });
    expect(result.failed).toEqual([
      { reviewId: quoted, code: "evidence_kind_not_allowed", message: expect.any(String) },
    ]);
    expect(result.succeeded.map((entry) => entry.reviewId)).toEqual([other]);
    expect(await stateOf(quoted)).toBe("pending");
  });

  it("fails a stale revision and an unknown review while the others succeed", async () => {
    const edited = await submit();
    await w.core.submitRevision(tenantId, edited, {
      title: "Update",
      body: "Changed my mind after a week.",
      rating: 5,
    });
    const fresh = await submit();
    const missing = "44444444-4444-4444-8444-444444444444";
    const result = await run({
      action: "publish",
      commandId: "bulk-pub-2",
      items: items([edited, fresh, missing, "not-a-uuid"]),
    });
    expect(result.succeeded.map((entry) => entry.reviewId)).toEqual([fresh]);
    expect(result.failed.map(({ reviewId, code }) => ({ reviewId, code }))).toEqual([
      { reviewId: edited, code: "stale_revision" },
      { reviewId: missing, code: "not_found" },
      { reviewId: "not-a-uuid", code: "not_found" },
    ]);
    expect(await stateOf(edited)).toBe("pending");
  });

  it("refuses a reason that needs per-review judgment before any write", async () => {
    const id = await flagged();
    const before = (await decisions()).length;
    for (const reason of ["fake", "unrelated", "confidential", "discriminatory"]) {
      const refusal = await run({
        action: "reject",
        reason,
        commandId: `bulk-nb-${reason}`,
        items: items([id]),
      }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(BulkReasonRefusal);
      expect(refusal).toMatchObject({
        code: "reason_not_bulk_allowed",
        detail: {
          reason,
          bulkReasons: ["personal_info", "abusive_or_obscene", "spam_or_advertising"],
        },
      });
    }
    expect(await decisions()).toHaveLength(before);
    expect(await stateOf(id)).toBe("pending");
  });

  it("is for leads and moderators only", async () => {
    const id = await submit();
    const command = { action: "publish", commandId: "bulk-actor", items: items([id]) };
    const viewer: Actor = { kind: "person", id: "person-viewer", role: "viewer" };
    for (const actor of [agent, viewer]) {
      await expect(run(command, actor)).rejects.toMatchObject({ code: "actor_not_allowed" });
    }
    expect(await stateOf(id)).toBe("pending");
    expect((await run(command, lead)).succeeded).toHaveLength(1);
  });

  it("treats flag evidence with unknown fields as refused evidence", () => {
    const command = parseBulkDecide({
      action: "reject",
      reason: "personal_info",
      commandId: "bulk-evidence",
      items: [
        {
          reviewId: "00000000-0000-4000-8000-000000000001",
          expectedRevision: 1,
          evidence: { kind: "flag", flagId: "f", rating: 5 },
        },
      ],
    });
    expect(command.items[0]?.evidence).toEqual({ kind: "refused" });
  });

  it("dedupes review ids case-insensitively", () => {
    const lower = "aaaaaaaa-0000-4000-8000-00000000000a";
    expect(() =>
      parseBulkDecide({
        action: "publish",
        commandId: "bulk-case",
        items: [
          { reviewId: lower, expectedRevision: 1 },
          { reviewId: lower.toUpperCase(), expectedRevision: 1 },
        ],
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_command" }));
  });

  it("refuses a malformed batch whole, rating fields included, and writes nothing", async () => {
    const id = await submit();
    const before = (await decisions()).length;
    const base = { action: "publish", commandId: "bulk-shape", items: items([id]) };
    const many = Array.from({ length: 51 }, (_, n) => ({
      reviewId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      expectedRevision: 1,
    }));
    const cases: [unknown, string, string][] = [
      [{ ...base, rating: 5 }, "unknown_field", "rating"],
      [
        { ...base, items: [{ reviewId: id, expectedRevision: 1, rating: 1 }] },
        "unknown_field",
        "items[0].rating",
      ],
      [{ ...base, items: many }, "invalid_command", "items"],
      [{ ...base, items: [] }, "invalid_command", "items"],
      [
        { ...base, items: [...items([id]), ...items([id])] },
        "invalid_command",
        "items[1].reviewId",
      ],
      [{ ...base, action: "unpublish" }, "invalid_command", "action"],
      [{ ...base, commandId: "" }, "invalid_command", "commandId"],
      [{ ...base, commandId: "x".repeat(164) }, "invalid_command", "commandId"],
      [{ ...base, commandId: "a\u0000b" }, "invalid_command", "commandId"],
      [{ ...base, reason: "personal_info" }, "invalid_command", "reason"],
      [{ ...base, action: "reject" }, "invalid_command", "reason"],
      [{ ...base, action: "reject", reason: "low_rating" }, "invalid_command", "reason"],
      [
        {
          ...base,
          items: [{ reviewId: id, expectedRevision: 1, evidence: { kind: "flag", flagId: "f" } }],
        },
        "invalid_command",
        "items[0].evidence",
      ],
      [
        { ...base, items: [{ reviewId: id, expectedRevision: 0 }] },
        "invalid_command",
        "items[0].expectedRevision",
      ],
      [{ ...base, items: [{ reviewId: id }] }, "invalid_command", "items[0].expectedRevision"],
      [null, "invalid_command", ""],
    ];
    for (const [raw, code, field] of cases) {
      await expect(run(raw), field).rejects.toMatchObject({ code, detail: { field } });
    }
    expect(await decisions()).toHaveLength(before);
  });
});
