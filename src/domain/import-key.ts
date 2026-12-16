import { createHmac } from "node:crypto";
import { bodyHash } from "./content.ts";
import type { Keyring } from "./keyring.ts";

export type ImportSource = "import_judgeme" | "import_okendo" | "import_trustpilot";

export interface NormalizedImportRow {
  readonly source: ImportSource;
  readonly sourceId: string | null;
  readonly subjectKind: "product" | "store";
  readonly productId: string | null;
  readonly productHandle: string | null;
  readonly sku: string | null;
  readonly title: string | null;
  readonly body: string;
  readonly rating: number;
  readonly submittedAt: Date;
  readonly authorName: string | null;
  readonly authorEmail: string | null;
  readonly sourceStatus: "published" | "hidden" | "pending" | "archived" | "rejected";
  readonly replyBody: string | null;
  readonly replyDate: Date | null;
  readonly replyIsPublic: boolean;
  readonly imageUrls: readonly string[];
  /** Kept as import claim ONLY — never displayed until host order re-verification (§7.2). */
  readonly vendorVerifiedClaim: boolean;
}

export interface ImportKeyInput {
  readonly emailOrName: string;
  readonly productMatchKey: string;
  readonly submittedAt: Date;
  readonly body: string;
}

function utcDayOffset(date: Date, offsetDays: number): string {
  const shifted = new Date(date.getTime() + offsetDays * 86_400_000);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Derived vendor-agnostic `import_key` per DESIGN-reviews.md §7.2:
 * HMAC-SHA256(perTenantImportKey, normalizedEmailOrName | productMatchKey | utcDay | bodySha256).
 */
export function deriveImportKey(
  keyring: Keyring,
  tenantId: string,
  input: ImportKeyInput,
  options: { readonly keyId?: string; readonly dayOffset?: number } = {},
): { readonly importKey: string; readonly keyId: string } {
  const keyId = options.keyId ?? keyring.currentKeyId(tenantId);
  const key = keyring.tenantKey(tenantId, keyId, "import_key");
  const normalizedActor = input.emailOrName.trim().toLowerCase();
  const day = utcDayOffset(input.submittedAt, options.dayOffset ?? 0);
  const hash = bodyHash(input.body);
  const payload = `${normalizedActor}\0${input.productMatchKey}\0${day}\0${hash}`;
  const importKey = createHmac("sha256", key).update(payload, "utf8").digest("hex");
  return { importKey, keyId };
}

/**
 * Returns derived import keys across `[day - 1, day, day + 1]` and all retained key IDs so
 * neighbouring UTC day discrepancies between CSV and API match as one review (§7.2).
 */
export function importKeyWindow(
  keyring: Keyring,
  tenantId: string,
  input: ImportKeyInput,
  retainedKeyIds?: readonly string[],
): string[] {
  const keyIds =
    retainedKeyIds && retainedKeyIds.length > 0
      ? [...new Set(retainedKeyIds)]
      : [keyring.currentKeyId(tenantId)];
  const out: string[] = [];
  for (const keyId of keyIds) {
    for (const dayOffset of [-1, 0, 1]) {
      out.push(deriveImportKey(keyring, tenantId, input, { keyId, dayOffset }).importKey);
    }
  }
  return out;
}

/** Minimal RFC 4180 CSV parser handling quoted fields, embedded commas, and escaped `""`. */
export function parseCsv(csvText: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csvText[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0]!.map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((cells) => {
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      rec[headers[c]!] = (cells[c] ?? "").trim();
    }
    return rec;
  });
}

function parseDateSafe(raw: string | undefined): Date {
  if (!raw) return new Date(0);
  const parsed = new Date(raw.replace(" UTC", "Z"));
  return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function parseUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,;]+/)
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
}

function normalizeStatus(raw: string | undefined): NormalizedImportRow["sourceStatus"] {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "published" || s === "ok" || s === "approved" || s === "active") return "published";
  if (s === "archived") return "archived";
  if (s === "rejected") return "rejected";
  if (s === "pending") return "pending";
  if (s === "hidden" || s === "spam" || s === "flagged" || s === "unpublished") return "hidden";
  return "published";
}

function clampRating(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "0", 10);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}

export function parseJudgemeCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText)
    .map((r): NormalizedImportRow | null => {
      const body = r.body ?? "";
      const rating = clampRating(r.rating);
      if (!body || rating === 0) return null;
      const productId = r.product_id || null;
      const productHandle = r.product_handle || null;
      const isStore = !productId && !productHandle;
      return {
        source: "import_judgeme",
        sourceId: r.id || null,
        subjectKind: isStore ? "store" : "product",
        productId,
        productHandle,
        sku: null,
        title: r.title || null,
        body,
        rating,
        submittedAt: parseDateSafe(r.review_date || r.date),
        authorName: r.reviewer_name || r.name || null,
        authorEmail: r.reviewer_email || r.email || null,
        sourceStatus: normalizeStatus(r.status || r.curated),
        replyBody: r.reply || null,
        replyDate: r.reply_date ? parseDateSafe(r.reply_date) : null,
        replyIsPublic: true,
        imageUrls: parseUrls(r.picture_urls || r.images),
        vendorVerifiedClaim: (r.verified ?? "").toLowerCase() === "verified-buyer",
      };
    })
    .filter((row): row is NormalizedImportRow => row !== null);
}

export function parseOkendoCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText)
    .map((r): NormalizedImportRow | null => {
      const body = r.body ?? "";
      const rating = clampRating(r.rating);
      if (!body || rating === 0) return null;
      const handle = r.handle || null;
      const productId = r.productid || r.product_id || null;
      const sku = r.sku || null;
      const isStore = handle?.toLowerCase() === "site_review" || (!handle && !productId && !sku);
      return {
        source: "import_okendo",
        sourceId: r.reviewid || r.id || null,
        subjectKind: isStore ? "store" : "product",
        productId: isStore ? null : productId,
        productHandle: isStore ? null : handle,
        sku: isStore ? null : sku,
        title: r.title || null,
        body,
        rating,
        submittedAt: parseDateSafe(r.datecreated || r.date_created),
        authorName: r.name || null,
        authorEmail: r.email || null,
        sourceStatus: normalizeStatus(r.status),
        replyBody: r.reply || null,
        replyDate: r.replydate ? parseDateSafe(r.replydate) : null,
        replyIsPublic: (r.replyispublic ?? "true").toLowerCase() !== "false",
        imageUrls: parseUrls(r.imageurls || r.image_urls),
        vendorVerifiedClaim: (r.isverifiedbuyer ?? "").toLowerCase() === "true",
      };
    })
    .filter((row): row is NormalizedImportRow => row !== null);
}

export function parseTrustpilotCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText)
    .map((r): NormalizedImportRow | null => {
      const body = r.body || r.text || "";
      const rating = clampRating(r.rating || r.stars);
      if (!body || rating === 0) return null;
      const sku = r.sku || null;
      const productHandle = r.product_handle || r.handle || null;
      const productId = r.product_id || null;
      const isStore = !sku && !productHandle && !productId;
      return {
        source: "import_trustpilot",
        sourceId: r.review_id || r.id || null,
        subjectKind: isStore ? "store" : "product",
        productId,
        productHandle,
        sku,
        title: r.title || null,
        body,
        rating,
        submittedAt: parseDateSafe(r.created_at || r.date),
        authorName: r.consumer_name || r.name || null,
        authorEmail: r.consumer_email || r.email || null,
        sourceStatus: normalizeStatus(r.status),
        replyBody: r.reply || r.company_reply || null,
        replyDate: r.reply_date ? parseDateSafe(r.reply_date) : null,
        replyIsPublic: true,
        imageUrls: parseUrls(r.image_urls),
        vendorVerifiedClaim: (r.is_verified ?? "").toLowerCase() === "true",
      };
    })
    .filter((row): row is NormalizedImportRow => row !== null);
}
