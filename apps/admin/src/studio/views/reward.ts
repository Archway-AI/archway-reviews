import { rewardSummary } from "../../../../../src/domain/incentive-program.ts";
import type { AdminIncentiveProgramInput } from "../../client.ts";

/** "10% off", "¥100 off", "KWD 100.000 off", "Free shipping": the same words as the coupon email. */
export function rewardLabel(row: {
  readonly rewardType: AdminIncentiveProgramInput["rewardType"];
  readonly rewardValue: number;
  readonly currencyCode: string | null;
}): string {
  return rewardSummary(row.rewardType, row.rewardValue, row.currencyCode);
}
