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

function parseOptOuts(input: unknown, tenant: string, secret: string, now: Date) {
  const { mode, vendor, host, shopKey, rows, planHash } = fields(input, [
    "mode",
    "vendor",
    "host",
    "shopKey",
    "rows",
    "planHash",
  ]);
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
    !rows.length ||
    rows.length > 100
  )
    invalid();

  const hashed: OptOut[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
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
    if (seen.has(hash)) invalid();
    seen.add(hash);
    hashed.push({ channel, hash, optedOutAt: timestamp });
  }
  return { mode, vendor, host, shopKey, hashed, planHash };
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
      planHash: approved,
    } = parseOptOuts(input, tenant, senderHmacSecret, clock.now());
    return withTenantTransaction(pool, tenant, async (db) => {
      const generation = await optOutImportGeneration(db, tenant, host, shopKey);
      // Counts can change between preview and retry. Bind only the exact
      // normalized opt-outs and their approval scope, never the current counts.
      const planHash = createHmac(
        "sha256",
        keyring.tenantKey(tenant, keyring.currentKeyId(tenant), "import_key"),
      )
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
        const unchanged = await countExistingOptOuts(db, tenant, hashed);
        return { mode, planHash, unchanged, wouldInsert: hashed.length - unchanged, inserted: 0 };
      }
      if (approved !== planHash) throw new ReviewError("stale_revision");
      const inserted = await insertOptOuts(db, tenant, hashed, vendor);
      return { mode, planHash, unchanged: hashed.length - inserted, wouldInsert: 0, inserted };
    });
  };
}
