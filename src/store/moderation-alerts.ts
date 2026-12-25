import {
  MODERATION_ALERT_KINDS,
  moderationAlertDelayMs,
  moderationAlertNeedsOpenFlag,
  type ModerationAlertRecord,
} from "../domain/moderation-alerts.ts";
import type { Db } from "./db.ts";
import { ALERT_ACTIVE, AWAITING_SINCE, ON_THE_CLOCK, TEXT_AWAITING } from "./reads.ts";

const DAY_MS = 86_400_000;
const SWEEP_BATCH = 200;

const OPEN_FLAG = `exists (select 1 from screening_flag f
      where f.review_id = r.id and f.revision_n = r.current_revision and f.status <> 'cleared')`;

/**
 * Every (review, kind) that is due and not yet recorded. `$2` is now, `$3..$5` are the kinds with
 * their delays, `$6` is the deadline in milliseconds. The clock starts when the wait began
 * (`AWAITING_SINCE`), so a photo added to an old published review starts its own clock. Flag alerts
 * are about text, so they fire only while text waits. A review at or past the deadline belongs to
 * `sweepDeadlines`, so the two time bounds cannot both hold for a kind that falls due at or after
 * the deadline, and such a kind never fires.
 */
const DUE = `
  from review r
  join review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
  left join screening_result sr on sr.review_id = r.id and sr.revision_n = r.current_revision
  cross join lateral (select ${AWAITING_SINCE} as since) w
  cross join unnest($3::text[], $4::bigint[], $5::boolean[]) as k(kind, delay_ms, needs_open_flag)
  where r.tenant_id = $1 and ${ON_THE_CLOCK}
    and w.since <= $2::timestamptz - k.delay_ms * interval '1 millisecond'
    and w.since > $2::timestamptz - $6::bigint * interval '1 millisecond'
    and (not k.needs_open_flag or (${TEXT_AWAITING} and sr.state = 'flagged' and ${OPEN_FLAG}))
    and not exists (select 1 from moderation_alert a
      where a.tenant_id = r.tenant_id and a.review_id = r.id
        and a.revision_n = r.current_revision and a.kind = k.kind)`;

const ALERT_COLUMNS = `a.id, a.kind, a.review_id as "reviewId", a.revision_n as "revisionN",
  r.subject_kind as "subjectKind", r.product_id as "productId",
  coalesce(sr.state, 'not_run') as screening,
  array(select distinct f.check_kind::text from screening_flag f
    where f.review_id = a.review_id and f.revision_n = a.revision_n and f.status <> 'cleared'
    order by 1) as "flagChecks",
  v.submitted_at as "submittedAt", a.due_at as "dueAt", a.deadline_at as "deadlineAt",
  a.decision_sla_hours as "decisionSlaHours", a.deadline_days as "deadlineDays",
  a.policy_version as "policyVersion", a.triggered_at as "triggeredAt",
  ${ALERT_ACTIVE} as active`;

const ALERT_JOINS = `join review r on r.id = a.review_id
  join review_revision v on v.review_id = a.review_id and v.n = a.revision_n
  left join screening_result sr on sr.review_id = a.review_id and sr.revision_n = a.revision_n`;

/**
 * Records up to ${SWEEP_BATCH} due alerts for `tenantId`, oldest first, and returns the new ones.
 * The caller holds the tenant's lifecycle lock. The first statement picks the due (review, kind)
 * pairs and share-locks their reviews. A review another transaction has locked is left for the
 * next sweep. The second statement inserts those same pairs and no others, and checks each again:
 * the lock holds a decision or an erasure back until this transaction commits, so the insert
 * reads each review as it will still be at commit.
 */
export async function recordDueModerationAlerts(
  db: Db,
  tenantId: string,
  input: {
    readonly now: Date;
    readonly policyVersion: number;
    readonly decisionSlaHours: number;
    readonly deadlineDays: number;
  },
): Promise<ModerationAlertRecord[]> {
  const due = [
    tenantId,
    input.now,
    [...MODERATION_ALERT_KINDS],
    MODERATION_ALERT_KINDS.map((kind) => moderationAlertDelayMs(kind, input.decisionSlaHours)),
    MODERATION_ALERT_KINDS.map(moderationAlertNeedsOpenFlag),
    input.deadlineDays * DAY_MS,
  ];
  const picked = await db.query<{ reviewId: string; revisionN: number; kind: string }>(
    `select r.id as "reviewId", r.current_revision as "revisionN", k.kind ${DUE}
     order by w.since, r.id, k.kind limit ${SWEEP_BATCH}
     for share of r skip locked`,
    due,
  );
  if (picked.rows.length === 0) return [];
  const { rows } = await db.query<ModerationAlertRecord>(
    `with inserted as (
       insert into moderation_alert (tenant_id, review_id, revision_n, kind, policy_version,
         decision_sla_hours, deadline_days, due_at, deadline_at, triggered_at)
       select r.tenant_id, r.id, r.current_revision, k.kind, $10, $11, $12,
         w.since + k.delay_ms * interval '1 millisecond',
         w.since + $6::bigint * interval '1 millisecond', $2::timestamptz
       ${DUE} and (r.id, r.current_revision, k.kind) in (
         select * from unnest($7::uuid[], $8::int[], $9::text[]))
       order by w.since, r.id, k.kind
       on conflict (tenant_id, review_id, revision_n, kind) do nothing
       returning *
     )
     select ${ALERT_COLUMNS} from inserted a ${ALERT_JOINS}
     order by v.submitted_at, a.review_id, a.kind`,
    [
      ...due,
      picked.rows.map((row) => row.reviewId),
      picked.rows.map((row) => row.revisionN),
      picked.rows.map((row) => row.kind),
      input.policyVersion,
      input.decisionSlaHours,
      input.deadlineDays,
    ],
  );
  return rows;
}

export async function listModerationAlerts(
  db: Pick<Db, "query">,
  tenantId: string,
  options: { readonly limit: number; readonly activeOnly: boolean },
): Promise<ModerationAlertRecord[]> {
  const { rows } = await db.query<ModerationAlertRecord>(
    `select ${ALERT_COLUMNS} from moderation_alert a ${ALERT_JOINS}
     where a.tenant_id = $1
       ${options.activeOnly ? `and ${ALERT_ACTIVE}` : ""}
     order by a.triggered_at desc, a.id desc limit $2`,
    [tenantId, options.limit],
  );
  return rows;
}
