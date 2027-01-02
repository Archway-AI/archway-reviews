import type { EmailHmac } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { parseYotpoQa } from "../domain/yotpo-qa.ts";
import type { Db } from "./db.ts";

type Question = ReturnType<typeof parseYotpoQa>["questions"][number];
type Transfer = Omit<Question, "authorEmail"> & { email: EmailHmac };

export async function qaImportGeneration(
  db: Db,
  tenant: string,
  host: string,
  shopKey: string,
  apply: boolean,
  authorHashes: string[],
) {
  // Standalone Q&A erasure scrubs the identity. Invalidate older previews even
  // then. Full customer erasure also prevents a fresh preview under a new ID.
  const { rows } = await db.query<{ generation: string; available: boolean; erased: boolean }>(
    `select lifecycle_generation::text || ':' || (
         select count(*) from product_question where tenant_id=$1 and state='erased'
       )::text as generation,
       exists(select 1 from suppression where tenant_id=$1 and erasure_locked
         and email_hmac=any($5::text[])) as erased,
       case when $4 then pg_try_advisory_xact_lock(hashtextextended('reviews.yotpo_qa:' || id::text, 0))
         else pg_try_advisory_xact_lock_shared(hashtextextended('reviews.yotpo_qa:' || id::text, 0))
       end as available
     from tenant where id=$1 and host=$2 and shop_key=$3`,
    [tenant, host, shopKey, apply, authorHashes],
  );
  if (!rows[0]) throw new ReviewError("not_found");
  if (!rows[0].available)
    throw new ReviewError("command_conflict", { reason: "import_in_progress" });
  if (rows[0].erased) throw new ReviewError("command_conflict", { reason: "customer_erased" });
  return rows[0].generation;
}

type ExistingText = {
  sourceId: string;
  body: string;
  name: string | null;
  at: Date;
  state: string;
};
type ExistingQuestion = ExistingText & {
  id: string;
  mapping: string;
  product: string;
  hash: string | null;
};
type ExistingAnswer = ExistingText & { parent: string; kind: string };

/** Also read missing/moved answer IDs. An omission or changed parent needs reconciliation. */
export async function importedThreads(
  db: Db,
  tenant: string,
  threads: readonly Transfer[],
  apply: boolean,
) {
  const qids = threads.map((q) => q.id);
  const aids = threads.flatMap((q) => q.answers.map((a) => a.id));
  const questions = await db.query<ExistingQuestion>(
    `select id, yotpo_id as "sourceId", yotpo_mapping as mapping, product_id as product,
        author_email_hmac as hash, author_display_name as name, body, state, submitted_at as at
       from product_question where tenant_id=$1 and yotpo_id=any($2::text[])
       ${apply ? "for update" : ""}`,
    [tenant, qids],
  );
  const answers = await db.query<ExistingAnswer>(
    `select a.yotpo_id as "sourceId", a.question_id as parent, a.author_kind as kind,
        a.author_display_name as name, a.body, a.state, a.created_at as at
       from product_answer a
       where a.tenant_id=$1 and a.yotpo_id is not null and
         (a.yotpo_id=any($2::text[]) or a.question_id=any($3::uuid[]))
       ${apply ? "for update of a" : ""}`,
    [tenant, aids, questions.rows.map((q) => q.id)],
  );
  const byQuestion = new Map<string, number>();
  for (const { parent } of answers.rows) byQuestion.set(parent, (byQuestion.get(parent) ?? 0) + 1);
  return {
    questions: new Map(questions.rows.map((q) => [q.sourceId, q])),
    answers: new Map(answers.rows.map((a) => [a.sourceId, a])),
    answerCounts: byQuestion,
  };
}

/** Insert whole new threads only. No address, mutable decisions or event payload goes to SQL. */
export async function stageThreads(
  db: Db,
  tenant: string,
  product: string,
  mapping: string,
  threads: readonly Transfer[],
) {
  const { rows } = await db.query<{ questions: number; answers: number }>(
    `with source as (
        select * from jsonb_to_recordset($4::jsonb)
          as s(id text, name text, email jsonb, body text, "createdAt" timestamptz, answers jsonb)
      ), added as (
        insert into product_question(tenant_id,product_id,yotpo_mapping,yotpo_id,
          author_display_name,author_email_hmac,author_email_key_id,body,state,submitted_at)
        select $1,$2,$3,id,name,email->>'hmac',email->>'keyId',body,'pending',"createdAt"
          from source returning id,yotpo_id
      ), replies as (
        insert into product_answer(tenant_id,question_id,yotpo_id,author_kind,author_display_name,body,state,created_at)
        select $1,q.id,a.id,a."authorKind",a.name,a.body,'hidden',a."createdAt"
          from source s join added q on q.yotpo_id=s.id
          cross join lateral jsonb_to_recordset(s.answers)
            as a(id text,"authorKind" text,name text,body text,"createdAt" timestamptz)
        returning id
      )
      select (select count(*)::int from added) questions,(select count(*)::int from replies) answers`,
    [tenant, product, mapping, JSON.stringify(threads)],
  );
  if (
    !rows[0] ||
    rows[0].questions !== threads.length ||
    rows[0].answers !== threads.reduce((n, q) => n + q.answers.length, 0)
  )
    throw new ReviewError("command_conflict");
  return rows[0];
}
