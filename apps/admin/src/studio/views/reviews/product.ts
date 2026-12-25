/** Older Okendo imports stored `shopify-<digits>`; a shop owner knows the product by the number. */
export const plainProductId = (id: string): string => /^shopify-(\d{1,20})$/.exec(id)?.[1] ?? id;

export const productLabel = (id: string, name: string | null | undefined): string =>
  name?.trim() || `Product ${plainProductId(id)}`;

/** Some review apps fill the title with the star count, which the stars beside it already say. */
export function visibleTitle(title: string | null, rating: number): string | null {
  const stars = /^\s*([1-5]) stars?\s*$/i.exec(title ?? "")?.[1];
  return Number(stars) === rating ? null : title;
}
