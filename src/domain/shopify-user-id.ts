const SHOPIFY_USER_ID = /^(?:gid:\/\/shopify\/(?:User|StaffMember)\/)?([1-9]\d{0,19})$/;

/** A Shopify user id as `host_install.lead_user_ids` stores it: the bare number. */
export function parseShopifyUserId(raw: string): string | null {
  return SHOPIFY_USER_ID.exec(raw.trim())?.[1] ?? null;
}
