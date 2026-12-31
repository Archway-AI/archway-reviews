import { fromHundredths } from "../../hundredths.ts";
import type { AdminIncentiveProgramInput } from "../../client.ts";
export function rewardLabel(row: {
  readonly rewardType: AdminIncentiveProgramInput["rewardType"];
  readonly rewardValue: number;
  readonly currencyCode: string | null;
}): string {
  if (row.rewardType === "free_shipping") return "Free shipping";
  if (row.rewardType === "percentage_off") return `${row.rewardValue}% off`;
  if (row.rewardType === "loyalty_points") {
    return `${row.rewardValue.toLocaleString("en-US")} ${row.rewardValue === 1 ? "point" : "points"}`;
  }
  const currency = row.currencyCode ?? "USD";
  const formatter = new Intl.NumberFormat("en-US", { style: "currency", currency });
  const amount = fromHundredths(row.rewardValue);
  // Preserve a fractional discount even when the currency normally hides it.
  const display =
    !Number.isInteger(amount) && formatter.resolvedOptions().maximumFractionDigits === 0
      ? new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2 })
      : formatter;
  return `${display.format(amount)} off`;
}
