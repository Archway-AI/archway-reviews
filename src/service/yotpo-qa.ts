import { createHmac } from "node:crypto";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, emailHmacsForAllKeys } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { parseYotpoQa } from "../domain/yotpo-qa.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  assertTenantActive,
  bumpMatchingOpenRedactionJobsBatchInTx,
  lockTenantRedactionGateShared,
} from "../store/tenants.ts";
import { importedThreads, qaImportGeneration, stageThreads } from "../store/yotpo-qa.ts";

type HistoricalText = { name: string | null; body: string; createdAt: string };
function matches(source: HistoricalText, row: { name: string | null; body: string; at: Date }) {
  return (
    source.body === row.body &&
    source.name === row.name &&
    source.createdAt === row.at.toISOString()
  );
}

export type QaImportCommand = { mode: "preview" } | { mode: "apply"; planHash: string };

export async function importYotpoQa(
  pool: pg.Pool,
  keyring: Keyring,
  clock: Clock,
  tenant: string,
  actor: Actor,
  input: unknown,
  command: QaImportCommand,
) {
  requireLead(actor);
  const { host, shopKey, productId, mapping, questions } = parseYotpoQa(input, actor, clock.now());
  const threads = questions.map(({ authorEmail, ...question }) => ({
    ...question,
    email: emailHmac(keyring, tenant, authorEmail),
  }));
  const authorHashes = questions.map(({ authorEmail }) =>
    emailHmacsForAllKeys(keyring, tenant, authorEmail).map((e) => e.hmac),
  );
  const apply = command.mode === "apply";
  return withTenantTransaction(pool, tenant, async (db) => {
    await assertTenantActive(db, tenant);
    await lockTenantRedactionGateShared(db, tenant);
    const generation = await qaImportGeneration(
      db,
      tenant,
      host,
      shopKey,
      apply,
      authorHashes.flat(),
    );
    // Bind the approved input, not the count of new records. A retry after a lost
    // acknowledgement sees the same plan, even though the inserts are now replays.
    const planHash = createHmac(
      "sha256",
      keyring.tenantKey(tenant, keyring.currentKeyId(tenant), "import_key"),
    )
      .update(
        JSON.stringify([
          "yotpo.qa.v1",
          tenant,
          generation,
          actor.id,
          host,
          shopKey,
          productId,
          mapping,
          threads,
        ]),
      )
      .digest("hex");
    if (apply && command.planHash !== planHash) throw new ReviewError("stale_revision");
    const saved = await importedThreads(db, tenant, threads, apply);
    const rows = threads.map((q, i) => {
      const existing = saved.questions.get(q.id);
      const row = { row: i + 1, questionId: q.id, answers: q.answers.length };
      if (!existing) {
        return {
          ...row,
          disposition: q.answers.some((a) => saved.answers.has(a.id)) ? "conflict" : "create",
        };
      }
      if (existing.state === "erased") return { ...row, disposition: "erased" };
      const same =
        existing.product === productId &&
        existing.mapping === mapping &&
        matches(q, existing) &&
        existing.hash !== null &&
        authorHashes[i]!.includes(existing.hash) &&
        (saved.answerCounts.get(existing.id) ?? 0) === q.answers.length &&
        q.answers.every((a) => {
          const previous = saved.answers.get(a.id);
          return (
            previous?.parent === existing.id &&
            previous.kind === "merchant" &&
            previous.state !== "erased" &&
            matches(a, previous)
          );
        });
      return { ...row, disposition: same ? "unchanged" : "conflict" };
    });
    const fresh = rows.filter((r) => r.disposition === "create");
    const unchanged = rows.filter((r) => r.disposition === "unchanged").length;
    const conflicts = rows.length - fresh.length - unchanged;
    if (apply && conflicts) throw new ReviewError("command_conflict", { rows });
    const result = {
      planHash,
      rows,
      wouldCreate: fresh.length,
      unchanged,
      conflicts,
      inserted: 0,
      answersInserted: 0,
    };
    if (!apply || !fresh.length) return result;
    const added = await stageThreads(
      db,
      tenant,
      productId,
      mapping,
      fresh.map((r) => threads[r.row - 1]!),
    );
    await bumpMatchingOpenRedactionJobsBatchInTx(
      db,
      tenant,
      fresh.map(({ row }) => ({
        emailHmacs: [threads[row - 1]!.email],
        hmacForKeyId: (keyId: string) =>
          emailHmac(keyring, tenant, questions[row - 1]!.authorEmail, keyId).hmac,
        fallbackKeyIds: keyring.keyIds(),
      })),
      clock.now(),
    );
    return { ...result, inserted: added.questions, answersInserted: added.answers };
  });
}
