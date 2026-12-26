/** Formats minor units in `currencyCode`. An unknown code falls back to a plain amount and the code. */
export function formatMoney(cents: number, currencyCode: string): string {
  const digits = minorUnits(currencyCode);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(cents / 10 ** digits);
  } catch {
    return `${(cents / 10 ** digits).toFixed(digits)} ${currencyCode}`;
  }
}

/**
 * The server's ISO 4217 minor-unit table (`currencyMinorUnits` in `src/domain/attribution.ts`).
 * This bundle cannot import that module, because it pulls in `node:crypto`, so a test pins the
 * two copies together. Intl's own digits differ for some codes (AFN, ALL), so they are not used.
 */
const ZERO_DECIMAL = new Set(
  "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF".split(" "),
);
const THREE_DECIMAL = new Set("BHD IQD JOD KWD LYD OMR TND".split(" "));

export function minorUnits(currencyCode: string): 0 | 2 | 3 {
  const code = currencyCode.toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  return THREE_DECIMAL.has(code) ? 3 : 2;
}
