import type { DecisionLookup, DecisionRecord } from "../domain/decision.ts";
import type { Db } from "./db.ts";

const COLUMNS = `id, review_id as "reviewId", revision_n as "revisionN", scope, action,
  reason_code as "reason", evidence, actor_kind as "actorKind", actor_id as "actorId",
  actor_role as "actorRole", rule, policy_version as "policyVersion",
  state_before as "stateBefore", state_after as "stateAfter",
  reverts_decision_id as "revertsDecisionId", command_id as "commandId", at`;

interface DecisionDbRow {
  id: string;
  reviewId: string;
  revisionN: number;
  scope: DecisionRecord["scope"];
  action: DecisionRecord["action"];
  reason: DecisionRecord["reason"];
  evidence: unknown;
  actorKind: DecisionRecord["actor"]["kind"];
  actorId: string | null;
  actorRole: string | null;
  rule: DecisionRecord["actor"]["rule"];
  policyVersion: number | null;
  stateBefore: DecisionRecord["stateBefore"];
  stateAfter: DecisionRecord["stateAfter"];
  revertsDecisionId: string | null;
  commandId: string;
  at: Date;
}

function toRecord(row: DecisionDbRow): DecisionRecord {
  return {
    id: row.id,
    reviewId: row.reviewId,
    revisionN: row.revisionN,
    scope: row.scope,
    action: row.action,
    reason: row.reason,
    evidence: row.evidence,
    actor: {
      kind: row.actorKind,
      id: row.actorId,
      role: row.actorRole,
      rule: row.rule,
      policyVersion: row.policyVersion,
    },
    stateBefore: row.stateBefore,
    stateAfter: row.stateAfter,
    revertsDecisionId: row.revertsDecisionId,
    commandId: row.commandId,
    at: row.at,
  };
}

export type NewDecision = Omit<DecisionRecord, "id">;

export async function insertDecision(
  db: Db,
  tenantId: string,
  d: NewDecision,
): Promise<DecisionRecord> {
  const { rows } = await db.query<DecisionDbRow>(
    `insert into decision (tenant_id, review_id, revision_n, scope, action, reason_code, evidence,
       actor_kind, actor_id, actor_role, rule, policy_version, state_before, state_after,
       reverts_decision_id, command_id, at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     returning ${COLUMNS}`,
    [
      tenantId,
      d.reviewId,
      d.revisionN,
      d.scope,
      d.action,
      d.reason,
      d.evidence === null ? null : JSON.stringify(d.evidence),
      d.actor.kind,
      d.actor.id,
      d.actor.role,
      d.actor.rule,
      d.actor.policyVersion,
      d.stateBefore,
      d.stateAfter,
      d.revertsDecisionId,
      d.commandId,
      d.at,
    ],
  );
  return toRecord(rows[0] as DecisionDbRow);
}

export async function decisionByCommandId(
  db: Db,
  tenantId: string,
  commandId: string,
): Promise<DecisionRecord | undefined> {
  const { rows } = await db.query<DecisionDbRow>(
    `select ${COLUMNS} from decision where tenant_id = $1 and command_id = $2`,
    [tenantId, commandId],
  );
  return rows[0] && toRecord(rows[0]);
}

export async function decisionById(
  db: Db,
  tenantId: string,
  reviewId: string,
  id: string,
): Promise<DecisionRecord | undefined> {
  const { rows } = await db.query<DecisionDbRow>(
    `select ${COLUMNS} from decision where tenant_id = $1 and review_id = $2 and id = $3`,
    [tenantId, reviewId, id],
  );
  return rows[0] && toRecord(rows[0]);
}

/** The effective review-level decision: the latest one that is not a revert and not reverted. */
export async function effectiveReviewDecisionId(
  db: Pick<Db, "query">,
  reviewId: string,
): Promise<string | undefined> {
  const { rows } = await db.query<{ id: string }>(
    `select d.id from decision d
     where d.review_id = $1 and d.scope = 'review' and d.action <> 'revert'
       and not exists (select 1 from decision r where r.tenant_id = d.tenant_id
         and r.review_id = d.review_id and r.reverts_decision_id = d.id)
     order by d.seq desc limit 1`,
    [reviewId],
  );
  return rows[0]?.id;
}

/** A revision rejection is final: the reviewer edits again to make a new revision. */
export async function revisionWasRejected(db: Db, reviewId: string, n: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `select 1 from decision where review_id = $1 and revision_n = $2 and scope = 'revision'
       and action = 'reject'`,
    [reviewId, n],
  );
  return (rowCount ?? 0) > 0;
}

export async function decisionHistory(
  db: Db,
  tenantId: string,
  reviewId: string,
  lookup: DecisionLookup,
): Promise<DecisionRecord[]> {
  const { rows } = await db.query<DecisionDbRow>(
    `with target as (
       select id as target_id from decision
       where tenant_id=$1 and review_id=$2 and actor_kind='person'
         and action in ('publish','reject') and (id=$3 or command_id=$4)
     )
     select id, review_id as "reviewId", revision_n as "revisionN", scope, action,
       reason_code as reason, null as evidence, actor_kind as "actorKind", null as "actorId",
       actor_role as "actorRole", rule, policy_version as "policyVersion",
       state_before as "stateBefore", state_after as "stateAfter",
       reverts_decision_id as "revertsDecisionId", command_id as "commandId", at
     from decision join target on id=target_id or reverts_decision_id=target_id
     where tenant_id=$1 and review_id=$2 and actor_kind='person'
     order by seq limit 2`,
    [
      tenantId,
      reviewId,
      lookup.decisionId ?? null,
      lookup.batchId ? `${lookup.batchId}:${reviewId}` : null,
    ],
  );
  return rows.map(toRecord);
}

export async function decisionsForReview(
  db: Pick<Db, "query">,
  tenantId: string,
  reviewId: string,
): Promise<DecisionRecord[]> {
  const { rows } = await db.query<DecisionDbRow>(
    `select ${COLUMNS} from decision where tenant_id = $1 and review_id = $2 order by seq`,
    [tenantId, reviewId],
  );
  return rows.map(toRecord);
}
