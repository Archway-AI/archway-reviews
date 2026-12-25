/**
 * Product names are kept under the plain product number. Okendo reviews imported before that number
 * was stored plain hold `shopify-<digits>`, so a stored ID is read through this to find its name.
 */
export const plainProductIdSql = (column: string): string =>
  `regexp_replace(${column}, '^shopify-(?=[0-9]{1,20}$)', '')`;
