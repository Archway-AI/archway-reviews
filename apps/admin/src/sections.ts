export const ADMIN_SECTION_IDS = [
  "moderation",
  "qa",
  "replies",
  "ai",
  "incentives",
  "requests",
  "cro",
  "importers",
  "groups",
  "feeds",
  "integrations",
  "profile",
] as const;

export type AdminSectionId = (typeof ADMIN_SECTION_IDS)[number];

const SECTION_ID_SET: ReadonlySet<string> = new Set(ADMIN_SECTION_IDS);

function sectionFromSegment(segment: string): AdminSectionId | null {
  return SECTION_ID_SET.has(segment) ? (segment as AdminSectionId) : null;
}

/**
 * Resolves a Console location to an admin section. A valid `#<section-id>`
 * fragment wins over the path; otherwise a section path (`/qa`, `/moderation`,
 * ...) decides, and anything else opens moderation.
 */
export function resolveReviewsAdminSection(pathname: string, hash?: string): AdminSectionId {
  const fromHash = hash?.startsWith("#") ? sectionFromSegment(hash.slice(1)) : null;
  if (fromHash) return fromHash;
  const trimmed = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const fromPath = trimmed.startsWith("/") ? sectionFromSegment(trimmed.slice(1)) : null;
  return fromPath ?? "moderation";
}
