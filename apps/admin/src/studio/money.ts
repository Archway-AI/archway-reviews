import { iso4217MinorUnitDigits } from "../../../../src/domain/incentive-disclosure.ts";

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

/** ISO 4217 minor-unit digits from the single authoritative domain table. */
export function minorUnits(currencyCode: string): 0 | 2 | 3 | 4 {
  return iso4217MinorUnitDigits(currencyCode);
}
