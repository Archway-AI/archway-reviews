// The database enums and the TypeScript lists are written twice. This keeps them equal, so a
// state added in one place and not the other fails here and not in production.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACTOR_KINDS, RULE_NAMES } from "../../src/domain/actor.ts";
import { FEED_STATES } from "../../src/domain/feed.ts";
import { PUBLICATION_STATES } from "../../src/domain/publication.ts";
import { REJECTION_REASONS } from "../../src/domain/reasons.ts";
import { REQUEST_EXIT_REASONS, REQUEST_STATES, REQUEST_STEPS } from "../../src/domain/request.ts";
import { FLAG_CHECKS, FLAG_STATUSES, SCREENING_STATES } from "../../src/domain/screening.ts";
import { createTestDb, type TestDb } from "../support/db.ts";

describe("database enums match the domain lists", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  const cases: Array<[string, readonly string[]]> = [
    ["publication_state", PUBLICATION_STATES],
    ["screening_state", SCREENING_STATES],
    ["flag_check", FLAG_CHECKS],
    ["flag_status", FLAG_STATUSES],
    ["feed_state", FEED_STATES],
    ["request_state", REQUEST_STATES],
    ["request_exit_reason", REQUEST_EXIT_REASONS],
    ["request_step", REQUEST_STEPS],
    ["rejection_reason", REJECTION_REASONS],
    ["rule_name", RULE_NAMES],
    // Decisions are written by a person, a rule or the importer; an agent only proposes (R7a).
    [
      "decision_actor_kind",
      ACTOR_KINDS.filter((kind) => ["person", "rule", "import"].includes(kind)),
    ],
  ];

  it.each(cases)("%s", async (type, expected) => {
    const { rows } = await db.pool.query<{ label: string }>(
      "select e.enumlabel as label from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = $1 order by e.enumsortorder",
      [type],
    );
    expect(rows.map((row) => row.label)).toEqual([...expected]);
  });
});
