/** `product_name.name` checks the same bound. */
export const MAX_PRODUCT_NAME_CHARS = 200;

/** A product name from an import, made fit to store; null when it holds nothing to show. */
export function cleanProductName(raw: string | null | undefined): string | null {
  const text = (raw ?? "").replace(/[\p{Cc}\s]+/gu, " ").trim();
  // Cut by code points, as the database counts them, so no character is split.
  const name = [...text].slice(0, MAX_PRODUCT_NAME_CHARS).join("").trim();
  // Characters that only steer the text, such as a zero width space, show nothing on their own.
  return name.replace(/[\p{Cf}\s]/gu, "") === "" ? null : name;
}

/** A product's name as one imported record gave it. */
export interface NamedProduct {
  readonly productId: string;
  readonly name: string;
  readonly namedAt: Date;
  /** The product's storefront URL, when the record knows it. */
  readonly productUrl?: string | null;
}

/** One name per product: the newest record's, and of two from the same time the later one. */
export function newestProductNames(seen: readonly NamedProduct[]): NamedProduct[] {
  const newest = new Map<string, NamedProduct>();
  for (const item of seen) {
    const held = newest.get(item.productId);
    if (!held || item.namedAt >= held.namedAt) newest.set(item.productId, item);
  }
  return [...newest.values()];
}
