import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createOptOutImporter, OPT_OUT_BATCH_ROWS } from "../../src/service/opt-out-import.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const secret = "S".repeat(32);
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const OPT_OUT_HEADER = "channel,address,opted_out_at";
const QA_HEADER =
  "question_id,question_body,question_created_at,asker_name,asker_email,answer_id,answer_body,answer_created_at,answerer_name,answer_author_kind";

describe("opt-out and Q&A CSV uploads", () => {
  let w: World;
  let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
  let optOuts: ReturnType<typeof createOptOutImporter>;
  let qa: ReturnType<typeof createQaAndAiService>;
  let shops = 0;

  beforeAll(async () => {
    w = await createWorld();
    pool = await reviewsAppPool(w.pool);
    optOuts = createOptOutImporter({ pool, keyring, clock: w.clock, senderHmacSecret: secret });
    qa = createQaAndAiService({ pool, clock: w.clock, keyring });
  });
  afterAll(async () => {
    await pool.end();
    await w.close();
  });

  async function shop() {
    const shopKey = `w2a-csv-${++shops}.example.org`;
    const { id } = await w.core.createTenant({ host: "shopify", shopKey });
    return { id, shopKey };
  }
  const read = <T extends object>(tenantId: string, sql: string) =>
    withTenantTransaction(pool, tenantId, async (db) => (await db.query<T>(sql, [tenantId])).rows);

  describe("opt-outs", () => {
    const base = (shopKey: string) => ({ vendor: "yotpo", host: "shopify", shopKey }) as const;
    const day = "2020-05-01T10:00:00Z";
    const rowsOf = (n: number) =>
      Array.from({ length: n }, (_, i) => `email,person${i}@example.org,${day}`);

    it("skips a repeated address with a row-level error and imports the rest", async () => {
      const { id, shopKey } = await shop();
      const csv = [
        OPT_OUT_HEADER,
        `email,First@example.org,${day}`,
        `email,second@example.org,${day}`,
        `email,FIRST@example.org,${day}`,
      ].join("\n");
      const preview = await optOuts(id, lead, { mode: "preview", ...base(shopKey), csv });
      expect(preview).toMatchObject({
        wouldInsert: 2,
        skipped: [{ row: 3, reason: "duplicate_address" }],
      });
      const applied = await optOuts(id, lead, {
        mode: "apply",
        ...base(shopKey),
        csv,
        planHash: preview.planHash,
      });
      expect(applied).toMatchObject({
        inserted: 2,
        skipped: [{ row: 3, reason: "duplicate_address" }],
      });
    });

    it("previews and applies a CSV, and binds the same plan as the same rows sent as JSON", async () => {
      const { id, shopKey } = await shop();
      const csv = [
        "﻿Address,Channel,Opted Out At",
        `"Blocked@example.org",email,${day}`,
        `"+15550100001",sms,2020-05-02T10:00:00.250Z`,
      ].join("\r\n");
      const preview = await optOuts(id, lead, { mode: "preview", ...base(shopKey), csv });
      expect(preview).toMatchObject({ wouldInsert: 2, unchanged: 0, inserted: 0 });
      const asJson = await optOuts(id, lead, {
        mode: "preview",
        ...base(shopKey),
        rows: [
          { channel: "email", address: "Blocked@example.org", optOut: true, optedOutAt: day },
          {
            channel: "sms",
            address: "+15550100001",
            optOut: true,
            optedOutAt: "2020-05-02T10:00:00.250Z",
          },
        ],
      });
      expect(asJson.planHash).toBe(preview.planHash);

      const applied = await optOuts(id, lead, {
        mode: "apply",
        ...base(shopKey),
        csv,
        planHash: preview.planHash,
      });
      expect(applied).toMatchObject({ inserted: 2, unchanged: 0 });
      expect(
        await read(id, "select email_hmac from mail_suppression_v2 where tenant_id = $1"),
      ).toEqual([{ email_hmac: deriveWorkspaceEmailHmac(secret, id, "Blocked@example.org") }]);
      expect(await read(id, "select 1 from sms_suppression where tenant_id = $1")).toHaveLength(1);
      expect(
        await optOuts(id, lead, {
          mode: "apply",
          ...base(shopKey),
          csv,
          planHash: preview.planHash,
        }),
      ).toMatchObject({ inserted: 0, unchanged: 2 });
    });

    it("keeps the confirm step: a changed file no longer matches the approved plan", async () => {
      const { id, shopKey } = await shop();
      const approved = [OPT_OUT_HEADER, ...rowsOf(2)].join("\n");
      const { planHash } = await optOuts(id, lead, {
        mode: "preview",
        ...base(shopKey),
        csv: approved,
      });
      await expect(
        optOuts(id, lead, {
          mode: "apply",
          ...base(shopKey),
          csv: [OPT_OUT_HEADER, ...rowsOf(3)].join("\n"),
          planHash,
        }),
      ).rejects.toMatchObject({ code: "stale_revision" });
      expect(await read(id, "select 1 from mail_suppression_v2 where tenant_id = $1")).toEqual([]);
    });

    it("takes up to 5,000 opt-outs in one CSV and refuses 5,001", async () => {
      const { id, shopKey } = await shop();
      const csv = [OPT_OUT_HEADER, ...rowsOf(5000)].join("\n");
      const preview = await optOuts(id, lead, { mode: "preview", ...base(shopKey), csv });
      expect(preview).toMatchObject({ wouldInsert: 5000 });
      const applied = await optOuts(id, lead, {
        mode: "apply",
        ...base(shopKey),
        csv,
        planHash: preview.planHash,
      });
      expect(applied).toMatchObject({ inserted: 5000 });
      await expect(
        optOuts(id, lead, {
          mode: "preview",
          ...base(shopKey),
          csv: [OPT_OUT_HEADER, ...rowsOf(5001)].join("\n"),
        }),
      ).rejects.toMatchObject({ code: "invalid_command" });
    }, 60_000);

    it("applies a CSV larger than one write batch, counting opt-outs already stored", async () => {
      const { id, shopKey } = await shop();
      const apply = async (rows: number) => {
        const csv = [OPT_OUT_HEADER, ...rowsOf(rows)].join("\n");
        const preview = await optOuts(id, lead, { mode: "preview", ...base(shopKey), csv });
        return optOuts(id, lead, {
          mode: "apply",
          ...base(shopKey),
          csv,
          planHash: preview.planHash,
        });
      };
      expect(await apply(OPT_OUT_BATCH_ROWS + 100)).toMatchObject({
        inserted: OPT_OUT_BATCH_ROWS + 100,
        unchanged: 0,
      });
      expect(await apply(2 * OPT_OUT_BATCH_ROWS + 201)).toMatchObject({
        inserted: OPT_OUT_BATCH_ROWS + 101,
        unchanged: OPT_OUT_BATCH_ROWS + 100,
      });
      const stored = await read<{ hash: string }>(
        id,
        "select email_hmac as hash from mail_suppression_v2 where tenant_id = $1",
      );
      expect(stored.map((row) => row.hash).toSorted()).toEqual(
        Array.from({ length: 2 * OPT_OUT_BATCH_ROWS + 201 }, (_, i) =>
          deriveWorkspaceEmailHmac(secret, id, `person${i}@example.org`),
        ).toSorted(),
      );
    }, 60_000);

    it("keeps JSON rows at 100 and refuses a request that sends both forms", async () => {
      const { id, shopKey } = await shop();
      const rows = Array.from({ length: 101 }, (_, i) => ({
        channel: "email",
        address: `p${i}@example.org`,
        optOut: true,
        optedOutAt: day,
      }));
      await expect(
        optOuts(id, lead, { mode: "preview", ...base(shopKey), rows }),
      ).rejects.toMatchObject({ code: "invalid_command" });
      await expect(
        optOuts(id, lead, {
          mode: "preview",
          ...base(shopKey),
          rows: rows.slice(0, 1),
          csv: [OPT_OUT_HEADER, ...rowsOf(1)].join("\n"),
        }),
      ).rejects.toMatchObject({ code: "invalid_command" });
    });

    it.each([
      ["an extra column", `${OPT_OUT_HEADER},note\nemail,a@example.org,${day},x`],
      ["a missing column", "channel,address\nemail,a@example.org"],
      ["a repeated column", `${OPT_OUT_HEADER},channel\nemail,a@example.org,${day},email`],
      ["a short row", `${OPT_OUT_HEADER}\nemail,a@example.org`],
      ["an unclosed quote", `${OPT_OUT_HEADER}\nemail,"a@example.org,${day}`],
      ["a quote inside a bare field", `${OPT_OUT_HEADER}\nemail,a"b@example.org,${day}`],
      ["only a header", OPT_OUT_HEADER],
      ["a date that is not UTC", `${OPT_OUT_HEADER}\nemail,a@example.org,2020-05-01`],
    ])("refuses %s", async (_name, csv) => {
      const { id, shopKey } = await shop();
      await expect(
        optOuts(id, lead, { mode: "preview", ...base(shopKey), csv }),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^invalid_(command|content)$/) });
    });
  });

  describe("Yotpo Q&A", () => {
    const envelope = (shopKey: string) => ({
      host: "shopify",
      shopKey,
      account: "merchant-migration",
      sourceProductId: "sku-red",
      productId: "prod-1",
    });
    const asked = "2025-04-01T08:11:12Z";
    const answered = "2025-04-02T08:11:12.500Z";

    async function apply(id: string, batch: unknown) {
      const preview = await qa.importYotpoQa(id, lead, batch, { mode: "preview" });
      const result = await qa.importYotpoQa(id, lead, batch, {
        mode: "apply",
        planHash: preview.planHash,
      });
      return { preview, result };
    }

    it("imports questions and merchant answers from a CSV, with and without an asker address", async () => {
      const { id, shopKey } = await shop();
      const csv = [
        QA_HEADER,
        `101,"Fits a 14 inch laptop, right?",${asked},Alex,asker@example.org,201,"Yes, up to 15 inches.",${answered},Team,merchant`,
        `101,"Fits a 14 inch laptop, right?",${asked},Alex,asker@example.org,202,Also in blue.,${answered},Team,`,
        `102,Is it waterproof?,${asked},,,,,,,`,
      ].join("\r\n");
      const { preview, result } = await apply(id, { ...envelope(shopKey), csv });
      expect(preview).toMatchObject({ wouldCreate: 2, conflicts: 0, inserted: 0 });
      expect(result).toMatchObject({ inserted: 2, answersInserted: 2 });
      expect(JSON.stringify(preview)).not.toContain("asker@example.org");
      const questions = await read<{ yotpo_id: string; hmac: string | null; state: string }>(
        id,
        `select yotpo_id, author_email_hmac as hmac, state from product_question
          where tenant_id = $1 order by yotpo_id`,
      );
      expect(questions.map((q) => [q.yotpo_id, q.hmac !== null, q.state])).toEqual([
        ["101", true, "pending"],
        ["102", false, "pending"],
      ]);
      expect(
        await read<{ state: string; author_kind: string }>(
          id,
          "select state, author_kind from product_answer where tenant_id = $1",
        ),
      ).toEqual([
        { state: "hidden", author_kind: "merchant" },
        { state: "hidden", author_kind: "merchant" },
      ]);
      // A replay sees the same plan, and the question without an address is unchanged.
      const again = await qa.importYotpoQa(
        id,
        lead,
        { ...envelope(shopKey), csv },
        {
          mode: "preview",
        },
      );
      expect(again).toMatchObject({ unchanged: 2, wouldCreate: 0, conflicts: 0 });
    });

    it("binds the same plan for the same Q&A sent as CSV or as JSON, and takes JSON without an address", async () => {
      const { id, shopKey } = await shop();
      const csv = [
        QA_HEADER,
        `101,Does it ship?,${asked},Alex,,201,Yes.,${answered},Team,merchant`,
      ].join("\n");
      const json = {
        ...envelope(shopKey),
        questionCount: 1,
        answerCount: 1,
        questions: [
          {
            id: "101",
            visibility: "public",
            body: "Does it ship?",
            authorDisplayName: "Alex",
            createdAt: "2025-04-01T08:11:12.000Z",
            answers: [
              {
                id: "201",
                visibility: "public",
                authorKind: "merchant",
                body: "Yes.",
                authorDisplayName: "Team",
                createdAt: answered,
              },
            ],
          },
        ],
      };
      const fromCsv = await qa.importYotpoQa(
        id,
        lead,
        { ...envelope(shopKey), csv },
        {
          mode: "preview",
        },
      );
      const fromJson = await qa.importYotpoQa(id, lead, json, { mode: "preview" });
      expect(fromJson.planHash).toBe(fromCsv.planHash);
      const { result } = await apply(id, json);
      expect(result).toMatchObject({ inserted: 1, answersInserted: 1 });
      expect(
        await read(
          id,
          "select 1 from product_question where tenant_id=$1 and author_email_hmac is null",
        ),
      ).toHaveLength(1);
    });

    it("takes up to 1,000 rows in one CSV, across many parser slices, and refuses 1,001", async () => {
      const { id, shopKey } = await shop();
      const lines = (n: number) =>
        Array.from({ length: n }, (_, i) => {
          const q = 1000 + Math.floor(i / 2);
          return `${q},Question ${q}?,${asked},Alex,a${q}@example.org,${5000 + i},Answer ${i}.,${answered},Team,merchant`;
        });
      const { result } = await apply(id, {
        ...envelope(shopKey),
        csv: [QA_HEADER, ...lines(1000)].join("\n"),
      });
      expect(result).toMatchObject({ inserted: 500, answersInserted: 1000 });
      const { id: other, shopKey: otherKey } = await shop();
      await expect(
        qa.importYotpoQa(
          other,
          lead,
          { ...envelope(otherKey), csv: [QA_HEADER, ...lines(1001)].join("\n") },
          { mode: "preview" },
        ),
      ).rejects.toMatchObject({ code: "invalid_command" });
    }, 60_000);

    it("stores a community answer as written by the community, never as the store", async () => {
      const { id, shopKey } = await shop();
      const batch = {
        ...envelope(shopKey),
        csv: [
          QA_HEADER,
          `101,Does it ship?,${asked},Alex,a@example.org,201,Yes it does.,${answered},Sam,community`,
        ].join("\n"),
      };
      const { result } = await apply(id, batch);
      expect(result).toMatchObject({ inserted: 1, answersInserted: 1 });
      expect(await read(id, "select author_kind from product_answer where tenant_id=$1")).toEqual([
        { author_kind: "community" },
      ]);
      expect(await qa.importYotpoQa(id, lead, batch, { mode: "preview" })).toMatchObject({
        unchanged: 1,
        conflicts: 0,
      });
    });

    it.each([
      [
        "rows of one question that disagree",
        [
          `101,Does it ship?,${asked},Alex,,201,Yes.,${answered},Team,merchant`,
          `101,Does it fly?,${asked},Alex,,202,No.,${answered},Team,merchant`,
        ],
      ],
      [
        "an answer ID used twice",
        [
          `101,Does it ship?,${asked},Alex,,201,Yes.,${answered},Team,merchant`,
          `102,Does it fly?,${asked},Alex,,201,No.,${answered},Team,merchant`,
        ],
      ],
      ["an answer without a date", [`101,Does it ship?,${asked},Alex,,201,Yes.,,Team,merchant`]],
      ["an address that is not one", [`101,Does it ship?,${asked},Alex,not-an-address,,,,,`]],
    ])("refuses %s", async (_name, rows) => {
      const { id, shopKey } = await shop();
      await expect(
        qa.importYotpoQa(
          id,
          lead,
          { ...envelope(shopKey), csv: [QA_HEADER, ...rows].join("\n") },
          { mode: "preview" },
        ),
      ).rejects.toMatchObject({ code: "invalid_command" });
    });

    it("refuses a CSV with an unknown column, or sent next to JSON questions", async () => {
      const { id, shopKey } = await shop();
      await expect(
        qa.importYotpoQa(
          id,
          lead,
          {
            ...envelope(shopKey),
            csv: `${QA_HEADER},extra\n101,Does it ship?,${asked},,,,,,,,x`,
          },
          { mode: "preview" },
        ),
      ).rejects.toMatchObject({ code: "invalid_command" });
      await expect(
        qa.importYotpoQa(
          id,
          lead,
          { ...envelope(shopKey), csv: QA_HEADER, questions: [], questionCount: 0, answerCount: 0 },
          { mode: "preview" },
        ),
      ).rejects.toMatchObject({ code: "invalid_command" });
    });
  });
});
