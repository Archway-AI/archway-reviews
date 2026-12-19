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
