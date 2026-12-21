const SAFE_KEY = /^[A-Za-z0-9_:./-]{1,128}$/;
/**
 * An id the public API may put in a header: a product or variant id, as hosts write them. A
 * newline ends a header and throws, a space splits a surrogate key in two, and a comma or a
 * semicolon splits other lists. Shopify numbers, GIDs and handles all fit.
 */
export const isSafeKey = (value: string): boolean => SAFE_KEY.test(value);
