const GID = /^gid:\/\/[^/]+\/([^/]+)\/([^/?#]+)/;

/**
 * A shop owner knows a product by its number. Older Okendo imports stored `shopify-<digits>`, and
 * Shopify's own IDs are addresses that end in the number.
 */
export const plainProductId = (id: string): string =>
  /^(?:shopify-|gid:\/\/shopify\/Product\/)(\d{1,20})$/.exec(id)?.[1] ?? id;

/** A short product label: the stored name, "Whole store", "Product 123" for a GID or numeric ID, or a neutral fallback. */
export function productLabel(id: string | null, name?: string | null): string {
  if (id === null) return "Whole store";
  if (name?.trim()) return name.trim();
  const gid = GID.exec(id);
  if (gid) return `${gid[1]} ${gid[2]}`;
  const plain = plainProductId(id);
  return /^\d{1,20}$/.test(plain) ? `Product ${plain}` : "Unnamed product";
}

/** Some review apps fill the title with the star count, which the stars beside it already say. */
export function visibleTitle(title: string | null, rating: number): string | null {
  const stars = /^\s*([1-5]) stars?\s*$/i.exec(title ?? "")?.[1];
  return Number(stars) === rating ? null : title;
}
