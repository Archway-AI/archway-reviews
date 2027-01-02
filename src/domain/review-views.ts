import { validTag } from "./review-follow-up.ts";
import { isSafeKey } from "./safe-key.ts";

export const REVIEW_SOURCES = [
  "request_email",
  "request_sms",
  "onsite",
  "api",
  "sampling",
  "shop_app",
  "import_judgeme",
  "import_okendo",
  "import_trustpilot",
  "import_powerreviews",
  "import_yotpo",
  "import_loox",
  "import_junip",
  "import_klaviyo",
  "import_reviewsio",
] as const;
export interface ExtraReviewFilters {
  readonly tag?: string;
  readonly assignment?: "mine" | "assigned" | "unassigned";
  readonly escalation?: "open" | "none";
  readonly source?: string;
  readonly media?: "with" | "without" | "image" | "video";
  readonly buyer?: "verified" | "other";
  readonly from?: string;
  readonly through?: string;
  readonly products?: string;
}
function validDay(value: string) {
  return (
    typeof value === "string" &&
    /^[1-9]\d{3}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
export function validExtraFilters(f: ExtraReviewFilters) {
  return (
    (f.tag === undefined || validTag(f.tag)) &&
    (f.assignment === undefined ||
      f.assignment === "mine" ||
      f.assignment === "assigned" ||
      f.assignment === "unassigned") &&
    (f.escalation === undefined || f.escalation === "open" || f.escalation === "none") &&
    (f.source === undefined || (REVIEW_SOURCES as readonly string[]).includes(f.source)) &&
    (f.media === undefined ||
      f.media === "with" ||
      f.media === "without" ||
      f.media === "image" ||
      f.media === "video") &&
    (f.buyer === undefined || f.buyer === "verified" || f.buyer === "other") &&
    (f.from === undefined || validDay(f.from)) &&
    (f.through === undefined || validDay(f.through)) &&
    (!f.from || !f.through || f.from <= f.through) &&
    (f.products === undefined ||
      (typeof f.products === "string" &&
        f.products.split(",").length <= 20 &&
        f.products.split(",").every(isSafeKey)))
  );
}
export type ReplyScope = "site" | "private";
export type ReplyFilter = boolean | ReplyScope;
export function isReplyScope(value: unknown): value is ReplyScope {
  return value === "site" || value === "private";
}

export interface SavedReviewView {
  name: string;
  shared: boolean;
  pinned: boolean;
  defaultView?: boolean;
  layout: "cards" | "table";
  filters: ExtraReviewFilters & {
    state: "all" | "published" | "unpublished" | "rejected";
    rating: 1 | 2 | 3 | 4 | 5 | "all";
    subject: "all" | "product" | "store";
    reply: "all" | "with" | "without" | ReplyScope;
    productId: string;
  };
}
export interface ReviewWorkspace {
  version: number;
  views: SavedReviewView[];
  shared: SavedReviewView[];
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const fields = new Set([
  "state",
  "rating",
  "subject",
  "reply",
  "productId",
  "media",
  "buyer",
  "tag",
  "assignment",
  "escalation",
  "source",
  "from",
  "through",
  "products",
]);
export function isSavedView(v: unknown): v is SavedReviewView {
  if (
    !object(v) ||
    Object.keys(v).some(
      (k) => !["name", "layout", "shared", "pinned", "filters", "defaultView"].includes(k),
    ) ||
    typeof v.name !== "string" ||
    !v.name ||
    v.name.trim() !== v.name ||
    v.name.length > 48 ||
    /[\p{Cc}@]/u.test(v.name) ||
    typeof v.shared !== "boolean" ||
    typeof v.pinned !== "boolean" ||
    (v.defaultView !== undefined && typeof v.defaultView !== "boolean") ||
    (v.layout !== "cards" && v.layout !== "table") ||
    !object(v.filters)
  )
    return false;
  const f = v.filters;
  return (
    Object.keys(f).every((k) => fields.has(k)) &&
    validExtraFilters(f) &&
    ["published", "rejected", "unpublished", "all"].some((x) => x === f.state) &&
    ["product", "store", "all"].some((x) => x === f.subject) &&
    (["with", "without", "all"].some((x) => x === f.reply) || isReplyScope(f.reply)) &&
    ["all", 1, 2, 3, 4, 5].some((x) => x === f.rating) &&
    typeof f.productId === "string" &&
    (f.productId === "" || (isSafeKey(f.productId) && !f.products))
  );
}
export function isReviewWorkspace(v: unknown): v is ReviewWorkspace {
  return (
    object(v) &&
    typeof v.version === "number" &&
    Number.isSafeInteger(v.version) &&
    v.version >= 0 &&
    Array.isArray(v.views) &&
    v.views.length <= 12 &&
    v.views.every(isSavedView) &&
    v.views.filter((view) => view.defaultView).length <= 1 &&
    Array.isArray(v.shared) &&
    v.shared.every((x) => isSavedView(x) && x.shared)
  );
}
