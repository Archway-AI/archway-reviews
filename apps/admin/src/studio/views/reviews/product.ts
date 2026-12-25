/**
 * A shop owner knows a product by its number. Older Okendo imports stored `shopify-<digits>`, and
 * Shopify's own IDs are addresses that end in the number.
 */
export const plainProductId = (id: string): string =>
  /^(?:shopify-|gid:\/\/shopify\/Product\/)(\d{1,20})$/.exec(id)?.[1] ?? id;

export const productLabel = (id: string, name: string | null | undefined): string =>
  name?.trim() || `Product ${plainProductId(id)}`;

/** Some review apps fill the title with the star count, which the stars beside it already say. */
export function visibleTitle(title: string | null, rating: number): string | null {
  const stars = /^\s*([1-5]) stars?\s*$/i.exec(title ?? "")?.[1];
  return Number(stars) === rating ? null : title;
}
