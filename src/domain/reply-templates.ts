import { lintMerchantReply } from "./reply-lint.ts";
export type ReplyTemplate = {
  name: string;
  body: string;
  channel: "public" | "private";
};
export type TemplateSet = { version: number; templates: ReplyTemplate[] };
export type ReplyTemplates = TemplateSet & { canManage: boolean };
export const TEMPLATE_LIMIT = 20;

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
// Static text only. Never load review fields, recipients or team notes into a template.
function storedTemplate(v: unknown): v is ReplyTemplate {
  return (
    record(v) &&
    Object.keys(v).every((k) => ["name", "body", "channel"].includes(k)) &&
    (v.channel === "public" || v.channel === "private") &&
    typeof v.name === "string" &&
    v.name.length > 0 &&
    v.name.length <= 48 &&
    v.name.trim() === v.name &&
    !/[\p{Cc}\p{Cs}@]/u.test(v.name) &&
    typeof v.body === "string" &&
    v.body.length > 0 &&
    v.body.length <= 1000 &&
    v.body.trim() === v.body &&
    !/[^\P{Cc}\t\n\r]|[\p{Cs}@{}]/u.test(v.body)
  );
}
export function validReplyTemplate(v: unknown): v is ReplyTemplate {
  return storedTemplate(v) && lintMerchantReply(v.body).clean;
}
function storedTemplateSet(v: unknown): v is TemplateSet {
  return (
    record(v) &&
    typeof v.version === "number" &&
    Number.isSafeInteger(v.version) &&
    v.version >= 0 &&
    v.version <= 2147483647 &&
    Array.isArray(v.templates) &&
    v.templates.length <= TEMPLATE_LIMIT &&
    v.templates.every(storedTemplate) &&
    new Set(v.templates.map((t) => t.name.normalize("NFC").toLowerCase())).size ===
      v.templates.length
  );
}
export function validTemplateSet(v: unknown): v is TemplateSet {
  return storedTemplateSet(v) && v.templates.every((t) => lintMerchantReply(t.body).clean);
}
// A newly flagged phrase can be read for correction. Keep every privacy and shape
// check, and still require current lint for saves, insertion and posting.
export function isStoredReplyTemplates(v: unknown): v is ReplyTemplates {
  return (
    record(v) &&
    Object.keys(v).length === 3 &&
    typeof v.canManage === "boolean" &&
    storedTemplateSet(v)
  );
}
export function isReplyTemplates(v: unknown): v is ReplyTemplates {
  return isStoredReplyTemplates(v) && v.templates.every((t) => lintMerchantReply(t.body).clean);
}
