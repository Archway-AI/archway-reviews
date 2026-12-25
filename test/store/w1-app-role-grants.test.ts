// The reviews_app role after scripts/grant-app-role.sql, for every table migrations 0034-0038 add.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const WAVE1_TABLES = [
  "custom_question_definition",
  "review_abuse_alert",
  "review_abuse_report",
  "review_helpfulness_summary",
  "review_helpfulness_vote",
  "sms_send_idempotency",
  "sms_suppression",
] as const;

describe("reviews_app grants on the Wave 1 tables", () => {
  let w: World;

  beforeAll(async () => {
    w = await createWorld();
    // Applies scripts/grant-app-role.sql as a real deploy does.
    await (await reviewsAppPool(w.pool)).end();
  });
  afterAll(async () => {
    await w?.close();
  });

  const can = async (table: string, privilege: string) =>
    (
      await w.pool.query<{ ok: boolean }>(
        "select has_table_privilege('reviews_app', $1, $2) as ok",
        [`public.${table}`, privilege],
      )
    ).rows[0]!.ok;

  it("lets the app read and write every new table, under forced row level security", async () => {
    for (const table of WAVE1_TABLES) {
      expect(await can(table, "select"), `${table} select`).toBe(true);
      expect(await can(table, "insert"), `${table} insert`).toBe(true);
      expect(await can(table, "truncate"), `${table} truncate`).toBe(false);
      const { rows } = await w.pool.query<{ rls: boolean; forced: boolean }>(
        `select relrowsecurity as rls, relforcerowsecurity as forced from pg_class
         where relname = $1 and relnamespace = 'public'::regnamespace`,
        [table],
      );
      expect(rows[0], table).toEqual({ rls: true, forced: true });
    }
  });

  it("keeps shopper reports and their alerts append-only, and SMS rows deletable for redaction", async () => {
    for (const table of ["review_abuse_report", "review_abuse_alert"]) {
      expect(await can(table, "update"), `${table} update`).toBe(false);
    }
    for (const table of ["sms_suppression", "sms_send_idempotency"]) {
      expect(await can(table, "delete"), `${table} delete`).toBe(true);
    }
  });
});
