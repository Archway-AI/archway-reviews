import { createHmac } from "node:crypto";
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import type pg from "pg";
import { requireLead, type Actor } from "../domain/actor.ts";
import type { Clock } from "../domain/deadline.ts";
import { isSingleEmailAddress } from "../domain/email-address.ts";
import { ReviewError } from "../domain/errors.ts";
import type { Keyring } from "../domain/keyring.ts";
import { isRecord } from "../domain/policy.ts";
import { normalizePhoneE164, phoneHmac } from "../domain/sms.ts";
import { streamCsvRecords } from "../domain/streaming-import.ts";
import { canonicalUuid } from "../domain/uuid.ts";
import { withTenantTransaction } from "../store/db.ts";
import {
  countExistingOptOuts,
  insertOptOuts,
  optOutImportGeneration,
  type OptOut,
} from "../store/opt-out-import.ts";

function invalid(): never {
  throw new ReviewError("invalid_command");
}

function fields(input: unknown, allowed: string[]) {
  if (!isRecord(input) || Object.keys(input).some((k) => !allowed.includes(k))) invalid();
  return input;
}

/** JSON rows stay small. A CSV upload carries a whole vendor list. */
export const MAX_JSON_OPT_OUTS = 100;
export const MAX_CSV_OPT_OUTS = 5000;
/** Opt-outs written per transaction. */
export const OPT_OUT_BATCH_ROWS = 500;
const CSV_COLUMNS = ["channel", "address", "opted_out_at"] as const;

/**
 * Reads an upload of `channel,address,opted_out_at` (RFC 4180, header row first) into the same
 * row objects as the JSON body. An extra or missing column, a ragged row or a bad quote fails.
 * Every row in the file is an opt-out, so there is no `opt_out` column to get wrong.
 */
async function csvOptOutRows(csv: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  // Spreadsheet exports often start with a byte order mark.
  const text = csv.startsWith("\uFEFF") ? csv.slice(1) : csv;
  for await (const { headers, record } of streamCsvRecords([text], { strictColumns: true })) {
    if (
      headers.length !== CSV_COLUMNS.length ||
      CSV_COLUMNS.some((name) => !headers.includes(name))
    )
      invalid();
    if (rows.length === MAX_CSV_OPT_OUTS) invalid();
    rows.push({
      channel: record.channel,
      address: record.address,
      optOut: true,
      optedOutAt: record.opted_out_at,
    });
  }
  return rows;
}

/** A row of the upload that was left out, counted from 1 below the header. */
export interface SkippedOptOut {
  readonly row: number;
  readonly reason: "duplicate_address";
}

async function parseOptOuts(input: unknown, tenant: string, secret: string, now: Date) {
  const {
    mode,
    vendor,
    host,
    shopKey,
    rows: jsonRows,
    csv,
    planHash,
  } = fields(input, ["mode", "vendor", "host", "shopKey", "rows", "csv", "planHash"]);
  // One source per request: the plan hash must bind a single list.
  if ((jsonRows === undefined) === (csv === undefined)) invalid();
  if (csv !== undefined && typeof csv !== "string") invalid();
  const rows: unknown =
    typeof csv === "string"
      ? await csvOptOutRows(csv)
      : Array.isArray(jsonRows) && jsonRows.length > MAX_JSON_OPT_OUTS
        ? invalid()
        : jsonRows;
  if (
    (mode !== "preview" && mode !== "apply") ||
    (mode === "preview"
      ? planHash !== undefined
      : typeof planHash !== "string" || !/^[a-f0-9]{64}$/.test(planHash)) ||
    (vendor !== "yotpo" && vendor !== "judgeme" && vendor !== "okendo") ||
    (host !== "shopify" && host !== "commerce") ||
    typeof shopKey !== "string" ||
    !shopKey.trim() ||
    shopKey.length > 512 ||
    shopKey.includes("\0") ||
    !Array.isArray(rows) ||
    !rows.length
  )
    invalid();

  const hashed: OptOut[] = [];
  const skipped: SkippedOptOut[] = [];
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const { channel, address, optOut, optedOutAt } = fields(row, [
      "channel",
      "address",
      "optOut",
      "optedOutAt",
    ]);
    if (
      optOut !== true ||
      typeof address !== "string" ||
      typeof optedOutAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(optedOutAt)
    )
      invalid();
    const timestamp = optedOutAt.length === 20 ? optedOutAt.slice(0, -1) + ".000Z" : optedOutAt;
    const date = new Date(timestamp);
    if (
      !Number.isFinite(date.getTime()) ||
      date.toISOString() !== timestamp ||
      date > now ||
      date.getUTCFullYear() < 1
    )
      invalid();

    let hash: string;
    if (channel === "email") {
      if (!isSingleEmailAddress(address)) invalid();
      hash = deriveWorkspaceEmailHmac(secret, tenant, address);
    } else if (channel === "sms") {
      const phone = normalizePhoneE164(address);
      if (!phone || phone !== address) invalid();
      hash = phoneHmac(secret, tenant, phone);
    } else invalid();
    if (seen.has(hash)) {
      skipped.push({ row: index + 1, reason: "duplicate_address" });
      continue;
    }
    seen.add(hash);
    hashed.push({ channel, hash, optedOutAt: timestamp });
  }
  return { mode, vendor, host, shopKey, hashed, skipped, planHash };
}

export function createOptOutImporter({
  pool,
  keyring,
  clock,
  senderHmacSecret,
}: {
  pool: pg.Pool;
  keyring: Keyring;
  clock: Clock;
  senderHmacSecret: string;
}) {
  return async (tenantId: string, actor: Actor, input: unknown) => {
    requireLead(actor);
    const tenant = canonicalUuid(tenantId);
    const {
      mode,
      vendor,
      host,
      shopKey,
      hashed,
      skipped,
      planHash: approved,
    } = await parseOptOuts(input, tenant, senderHmacSecret, clock.now());
    // Approval binds the exact normalized opt-outs and their scope, never the current counts,
    // which can change between preview and retry.
    const planHashFor = (generation: string) =>
      createHmac("sha256", keyring.tenantKey(tenant, keyring.currentKeyId(tenant), "import_key"))
        .update(
          JSON.stringify([
            "reviews.opt-outs.v1",
            tenant,
            generation,
            actor.id,
            host,
            shopKey,
            vendor,
            hashed,
          ]),
        )
        .digest("hex");
    if (mode === "preview") {
      return withTenantTransaction(pool, tenant, async (db) => {
        const planHash = planHashFor(await optOutImportGeneration(db, tenant, host, shopKey));
        const unchanged = await countExistingOptOuts(db, tenant, hashed);
        return {
          mode,
          planHash,
          unchanged,
          wouldInsert: hashed.length - unchanged,
          inserted: 0,
          ...(skipped.length ? { skipped } : {}),
        };
      });
    }
    // Each address takes an advisory lock, so a whole upload in one transaction could run out of
    // lock slots. Every batch checks the approval again: a reinstall or redaction stops the rest.
    // Inserts skip stored opt-outs, so a retry after a failed batch finishes the job.
    let inserted = 0;
    for (let start = 0; start < hashed.length; start += OPT_OUT_BATCH_ROWS) {
      inserted += await withTenantTransaction(pool, tenant, async (db) => {
        const generation = await optOutImportGeneration(db, tenant, host, shopKey);
        if (approved !== planHashFor(generation)) throw new ReviewError("stale_revision");
        return insertOptOuts(db, tenant, hashed.slice(start, start + OPT_OUT_BATCH_ROWS), vendor);
      });
    }
    return {
      mode,
      planHash: approved,
      unchanged: hashed.length - inserted,
      wouldInsert: 0,
      inserted,
      ...(skipped.length ? { skipped } : {}),
    };
  };
}
