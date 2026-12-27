import { normalizeLanguageTag } from "./locales.ts";
import { importColumns } from "./csv-headings.ts";
import { createHmac } from "node:crypto";
import { bodyHash } from "./content.ts";
import { ReviewError } from "./errors.ts";
import type { Keyring } from "./keyring.ts";
import {
  csvColumn,
  normalizeJudgemeRecord,
  normalizeOkendoRecord,
  normalizePowerReviewsRecord,
  normalizeTrustpilotRecord,
  normalizeYotpoRecord,
  toNormalizedRow,
  type ImportSource,
  type NormalizedImportRow,
} from "./csv-vendors.ts";

export * from "./csv-vendors.ts";

/** Export columns that carry a review's language or locale, checked in this order. */
const LANGUAGE_COLUMNS = ["language", "review_language", "locale", "lang", "language_code"];

function declaredLanguage(value: string): string | null {
  const language = normalizeLanguageTag(value);
  if (!language || /^[a-z]{2}(?:[-_](?:[a-z]{2}|[0-9]{3}))?$/i.test(value)) return language;
  // A valid primary code alone cannot establish the syntax of a compound tag.
  try {
    Intl.getCanonicalLocales(value.replaceAll("_", "-"));
    return language;
  } catch {
    return null;
  }
}

/** Import keeps the first valid tag. Reconciliation also checks the other declarations. */
export function importLanguage(record: Readonly<Record<string, string>>) {
  let language: string | null = null;
  let unresolvedLanguage = false;
  for (const column of LANGUAGE_COLUMNS) {
    const value = record[column]?.trim();
    if (!value) continue;
    const normalized = declaredLanguage(value);
    if (!normalized || (language && language !== normalized)) unresolvedLanguage = true;
    language ??= normalized;
  }
  return { language, unresolvedLanguage };
}

export function withRecordLanguage(
  row: NormalizedImportRow | null,
  record: Readonly<Record<string, string>>,
): NormalizedImportRow | null {
  if (!row || row.language) return row;
  const { language } = importLanguage(record);
  return language ? { ...row, language } : row;
}

/**
 * The product keys a stored `import_key` of this row may hold. Okendo reviews imported before
 * `okendoProductId` built theirs from the prefixed form.
 */
export function productMatchKeys(source: ImportSource, productMatchKey: string): string[] {
  return source === "import_okendo" && /^\d{1,20}$/.test(productMatchKey)
    ? [productMatchKey, `shopify-${productMatchKey}`]
    : [productMatchKey];
}

export type ImportRowChunkStream =
  Iterable<readonly NormalizedImportRow[]> | AsyncIterable<readonly NormalizedImportRow[]>;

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
  options: {
    readonly keyId?: string;
    readonly dayOffset?: number;
    readonly bodySha256?: string;
  } = {},
): { readonly importKey: string; readonly keyId: string } {
  const keyId = options.keyId ?? keyring.currentKeyId(tenantId);
  const key = keyring.tenantKey(tenantId, keyId, "import_key");
  const normalizedActor = input.emailOrName.trim().toLowerCase();
  const day = utcDayOffset(input.submittedAt, options.dayOffset ?? 0);
  const hash = options.bodySha256 ?? bodyHash(input.body);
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
  options: { readonly bodySha256?: string } = {},
): string[] {
  const keyIds =
    retainedKeyIds && retainedKeyIds.length > 0
      ? [...new Set(retainedKeyIds)]
      : [keyring.currentKeyId(tenantId)];
  const normalizedActor = input.emailOrName.trim().toLowerCase();
  const hash = options.bodySha256 ?? bodyHash(input.body);
  const days = [
    utcDayOffset(input.submittedAt, -1),
    utcDayOffset(input.submittedAt, 0),
    utcDayOffset(input.submittedAt, 1),
  ];
  const out: string[] = [];
  for (const keyId of keyIds) {
    const key = keyring.tenantKey(tenantId, keyId, "import_key");
    for (const day of days) {
      const payload = `${normalizedActor}\0${input.productMatchKey}\0${day}\0${hash}`;
      out.push(createHmac("sha256", key).update(payload, "utf8").digest("hex"));
    }
  }
  return out;
}

const MAX_CSV_COLUMNS = 256;
const MAX_CSV_FIELD_CHARS = 128 * 1024;
const MAX_CSV_ROW_BYTES = 1_048_576;
const DEFAULT_CSV_TOTAL_BYTES = 16 * 1024 * 1024;

/**
 * Minimal RFC 4180 CSV reader handling quoted fields, embedded commas and newlines, escaped `""`
 * and a UTF-8 BOM. Yields one record per data row, keyed by trimmed, lower-cased header, so
 * callers can shape and chunk rows without holding every parsed record at once.
 */
export function* csvRecords(
  csvText: string,
  options: { readonly maxTotalBytes?: number; readonly source?: ImportSource } = {},
): Generator<Record<string, string>> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_CSV_TOTAL_BYTES;
  if (Buffer.byteLength(csvText, "utf8") > maxTotalBytes) {
    throw new ReviewError("invalid_content", { reason: "csv_total_too_large" });
  }
  let headers: readonly string[] | null = null;
  let strictRows = false;
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let rowBytes = 0;

  function countRowBytes(byteCount: number): void {
    rowBytes += byteCount;
    if (rowBytes > MAX_CSV_ROW_BYTES) {
      throw new ReviewError("invalid_content", { reason: "csv_row_too_large" });
    }
  }

  function* flush(): Generator<Record<string, string>> {
    row.push(field);
    const cells = row;
    row = [];
    field = "";
    rowBytes = 0;
    if (!cells.some((cell) => cell.trim() !== "")) return;
    if (!headers) {
      if (cells.length > MAX_CSV_COLUMNS) {
        throw new ReviewError("invalid_content", { reason: "csv_too_many_columns" });
      }
      ({ columns: headers, strictRows } = importColumns(cells.map(csvColumn), options.source));
      return;
    }
    if (strictRows && cells.length !== headers.length) {
      throw new ReviewError("invalid_content", { reason: "csv_column_count" });
    }
    const rec: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      rec[headers[c]!] = (cells[c] ?? "").trim();
    }
    yield rec;
  }

  for (let i = csvText.charCodeAt(0) === 0xfeff ? 1 : 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    const code = csvText.charCodeAt(i);
    const rowEnd = !inQuotes && (ch === "\r" || ch === "\n");
    if (!rowEnd) {
      countRowBytes(code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3);
    }
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          countRowBytes(1);
          i++;
        } else {
          const next = csvText[i + 1];
          if (options.source && next && next !== "," && next !== "\r" && next !== "\n") {
            throw new ReviewError("invalid_content", { reason: "csv_invalid_quotes" });
          }
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      if (field.length > MAX_CSV_FIELD_CHARS) {
        throw new ReviewError("invalid_content", { reason: "csv_field_too_large" });
      }
    } else if (ch === '"') {
      if (options.source && field.length > 0) {
        throw new ReviewError("invalid_content", { reason: "csv_invalid_quotes" });
      }
      inQuotes = true;
    } else if (ch === ",") {
      if (row.length >= MAX_CSV_COLUMNS) {
        throw new ReviewError("invalid_content", { reason: "csv_too_many_columns" });
      }
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && csvText[i + 1] === "\n") i++;
      yield* flush();
    } else {
      field += ch;
      if (field.length > MAX_CSV_FIELD_CHARS) {
        throw new ReviewError("invalid_content", { reason: "csv_field_too_large" });
      }
    }
  }
  if (options.source && inQuotes) {
    throw new ReviewError("invalid_content", { reason: "csv_invalid_quotes" });
  }
  yield* flush();
}

/** Every data row of a CSV export, keyed by `csvColumn`. */
export function parseCsv(csvText: string): Record<string, string>[] {
  return [...csvRecords(csvText)];
}

function isRow(row: NormalizedImportRow | null): row is NormalizedImportRow {
  return row !== null;
}

export function parseJudgemeCsv(csvText: string): NormalizedImportRow[] {
  return [...csvRecords(csvText, { source: "import_judgeme" })]
    .map((record) => withRecordLanguage(normalizeJudgemeRecord(record), record))
    .filter(isRow);
}

export function parseOkendoCsv(csvText: string): NormalizedImportRow[] {
  return [...csvRecords(csvText, { source: "import_okendo" })]
    .map((record) => withRecordLanguage(normalizeOkendoRecord(record), record))
    .filter(isRow);
}

export function parseTrustpilotCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizeTrustpilotRecord).filter(isRow);
}

export function parsePowerReviewsCsv(csvText: string): NormalizedImportRow[] {
  return parseCsv(csvText).map(normalizePowerReviewsRecord).filter(isRow);
}

export function parseYotpoCsv(csvText: string): NormalizedImportRow[] {
  return [...csvRecords(csvText, { source: "import_yotpo" })]
    .map((record) => withRecordLanguage(normalizeYotpoRecord(record), record))
    .filter(isRow);
}

interface XmlElement {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function xmlInvalid(reason: string): ReviewError {
  return new ReviewError("invalid_content", { reason });
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&([^;&\s]{1,32});/g, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const hex = ref[1] === "x" || ref[1] === "X";
      const digits = ref.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        throw xmlInvalid("xml_bad_char_ref");
      }
      const code = Number.parseInt(digits, hex ? 16 : 10);
      const allowed =
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff);
      if (!allowed) throw xmlInvalid("xml_bad_char_ref");
      return String.fromCodePoint(code);
    }
    const named = Object.hasOwn(NAMED_ENTITIES, ref) ? NAMED_ENTITIES[ref] : undefined;
    if (typeof named !== "string") throw xmlInvalid(`xml_unknown_entity:${whole}`);
    return named;
  });
}

const MAX_XML_CHARS = 12 * 1024 * 1024;
const MAX_XML_DEPTH = 32;
const MAX_XML_ELEMENTS = 100_000;
const MAX_XML_ATTRS_PER_TAG = 32;
const MAX_XML_TEXT_CHARS = 64 * 1024;

function isXmlNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isXmlNameChar(code: number): boolean {
  return (
    isXmlNameStart(code) || (code >= 48 && code <= 57) || code === 45 || code === 46 || code === 58
  );
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  let i = 0;
  let count = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    if (!isXmlNameStart(raw.charCodeAt(i))) {
      while (i < len && raw.charCodeAt(i) > 32) i++;
      continue;
    }
    const nameStart = i;
    i++;
    while (i < len && isXmlNameChar(raw.charCodeAt(i))) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len || raw[i] !== "=") continue;
    i++;
    while (i < len && raw.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    const quote = raw[i];
    if (quote !== '"' && quote !== "'") continue;
    i++;
    const valStart = i;
    const valEnd = raw.indexOf(quote, valStart);
    if (valEnd === -1) throw xmlInvalid("xml_unterminated_attr");
    if (++count > MAX_XML_ATTRS_PER_TAG) throw xmlInvalid("xml_too_many_attrs");
    attrs[name] = decodeXmlEntities(raw.slice(valStart, valEnd));
    i = valEnd + 1;
  }
  return attrs;
}

function findTagEnd(xmlText: string, lt: number): number {
  let quote: string | null = null;
  for (let j = lt + 1; j < xmlText.length; j++) {
    const ch = xmlText[j];
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return j;
    }
  }
  return -1;
}

function appendBoundedText(el: XmlElement, chunk: string): void {
  if (!chunk) return;
  if (el.text.length + chunk.length > MAX_XML_TEXT_CHARS) {
    throw xmlInvalid("xml_text_too_large");
  }
  el.text += chunk;
}

const XML_CONTAINER_TAGS = new Set(["#document", "reviews", "review", "media"]);

function appendXmlText(stack: readonly XmlElement[], top: XmlElement, chunk: string): void {
  appendBoundedText(top, chunk);
  const container = stack.findLastIndex((el) => XML_CONTAINER_TAGS.has(el.name));
  const field = stack[container + 1];
  if (field && field !== top) appendBoundedText(field, chunk);
}

function parseXmlDocument(xmlText: string): XmlElement {
  if (xmlText.length > MAX_XML_CHARS) {
    throw xmlInvalid("xml_too_large");
  }
  if (/<!DOCTYPE/i.test(xmlText) || /<!ENTITY/i.test(xmlText)) {
    throw xmlInvalid("xml_dtd_forbidden");
  }
  const root: XmlElement = { name: "#document", attrs: {}, children: [], text: "" };
  const stack: XmlElement[] = [root];
  let elementCount = 0;
  let i = 0;
  while (i < xmlText.length) {
    const lt = xmlText.indexOf("<", i);
    const top = stack[stack.length - 1]!;
    if (lt === -1) {
      if (!XML_CONTAINER_TAGS.has(top.name)) {
        appendXmlText(stack, top, decodeXmlEntities(xmlText.slice(i)));
      }
      break;
    }
    if (lt > i && !XML_CONTAINER_TAGS.has(top.name)) {
      appendXmlText(stack, top, decodeXmlEntities(xmlText.slice(i, lt)));
    }

    if (xmlText.startsWith("<![CDATA[", lt)) {
      const end = xmlText.indexOf("]]>", lt + 9);
      if (end === -1) throw xmlInvalid("xml_unterminated_cdata");
      if (!XML_CONTAINER_TAGS.has(top.name)) {
        appendXmlText(stack, top, xmlText.slice(lt + 9, end));
      }
      i = end + 3;
    } else if (xmlText.startsWith("<!--", lt)) {
      const end = xmlText.indexOf("-->", lt + 4);
      if (end === -1) throw xmlInvalid("xml_unterminated_comment");
      i = end + 3;
    } else if (xmlText.startsWith("<?", lt)) {
      const end = xmlText.indexOf("?>", lt + 2);
      if (end === -1) throw xmlInvalid("xml_unterminated_pi");
      i = end + 2;
    } else if (xmlText.startsWith("<!", lt)) {
      throw xmlInvalid("xml_declaration_forbidden");
    } else {
      const gt = findTagEnd(xmlText, lt);
      if (gt === -1) throw xmlInvalid("xml_unterminated_tag");
      const inner = xmlText.slice(lt + 1, gt);
      if (inner.startsWith("/")) {
        const name = inner.slice(1).trim().toLowerCase();
        if (stack.length < 2 || top.name !== name) throw xmlInvalid("xml_mismatched_tag");
        stack.pop();
      } else {
        const selfClosing = inner.endsWith("/");
        const body = selfClosing ? inner.slice(0, -1) : inner;
        const nameMatch = /^([A-Za-z_][\w.:-]*)/.exec(body);
        if (!nameMatch) throw xmlInvalid("xml_bad_tag");
        if (++elementCount > MAX_XML_ELEMENTS) throw xmlInvalid("xml_too_many_elements");
        const el: XmlElement = {
          name: nameMatch[1]!.toLowerCase(),
          attrs: parseXmlAttrs(body.slice(nameMatch[1]!.length)),
          children: [],
          text: "",
        };
        top.children.push(el);
        if (!selfClosing) {
          if (stack.length > MAX_XML_DEPTH) throw xmlInvalid("xml_depth_exceeded");
          stack.push(el);
        }
      }
      i = gt + 1;
    }
  }
  if (stack.length !== 1) throw xmlInvalid("xml_unclosed_tag");
  return root;
}

function* xmlDescendants(root: XmlElement, name: string): Generator<XmlElement> {
  const stack: XmlElement[] = [];
  for (let i = root.children.length - 1; i >= 0; i--) {
    stack.push(root.children[i]!);
  }
  while (stack.length > 0) {
    const el = stack.pop()!;
    if (el.name === name) yield el;
    for (let i = el.children.length - 1; i >= 0; i--) {
      stack.push(el.children[i]!);
    }
  }
}

function xmlChildText(el: XmlElement, ...names: string[]): string {
  for (const name of names) {
    const child = el.children.find((c) => c.name === name);
    const text = child?.text.trim();
    if (text) return text;
  }
  return "";
}

/**
 * PowerReviews XML export: `<reviews><review>...</review></reviews>`. Rejects any DTD (XXE),
 * decodes predefined/numeric entities and CDATA, and reads `<media><url>` image URLs.
 */
export function parsePowerReviewsXml(xmlText: string): NormalizedImportRow[] {
  const doc = parseXmlDocument(xmlText);
  const rows: NormalizedImportRow[] = [];
  for (const review of xmlDescendants(doc, "review")) {
    const mediaUrls: string[] = [];
    for (const media of review.children.filter((c) => c.name === "media")) {
      for (const url of xmlDescendants(media, "url")) {
        const u = url.text.trim();
        if (u) mediaUrls.push(u);
      }
    }
    const row = toNormalizedRow(
      "import_powerreviews",
      {
        sourceId:
          xmlChildText(review, "review_id", "pr_review_id", "id") || (review.attrs.id ?? ""),
        productId: xmlChildText(review, "page_id", "merchant_product_id", "product_id"),
        productHandle: xmlChildText(review, "product_handle"),
        sku: xmlChildText(review, "sku", "upc"),
        rating: xmlChildText(review, "rating", "overall_rating"),
        title: xmlChildText(review, "headline", "title"),
        body: xmlChildText(review, "comments", "body"),
        authorName: xmlChildText(review, "nickname", "author_name"),
        authorEmail: xmlChildText(review, "email"),
        submittedAt: xmlChildText(review, "created_date", "created_at"),
        verified: xmlChildText(review, "is_verified_buyer", "verified_buyer"),
        status: review.children.some((c) => c.name === "status")
          ? xmlChildText(review, "status")
          : undefined,
        replyBody: xmlChildText(review, "merchant_response"),
        replyDate: xmlChildText(review, "merchant_response_date"),
        mediaUrls,
      },
      false,
    );
    const language = normalizeLanguageTag(xmlChildText(review, "locale", "language"));
    if (row) rows.push(language ? { ...row, language } : row);
  }
  return rows;
}
