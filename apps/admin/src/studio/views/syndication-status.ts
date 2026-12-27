import type { SyndicationDeliveryStatus } from "../../../../../src/service/retail-syndication-delivery.ts";

export function syndicationStatusBadge(status: SyndicationDeliveryStatus): {
  readonly tone: "ok" | "warn" | "err" | "neutral";
  readonly label: string;
} {
  if (status === "delivered") return { tone: "ok", label: "Delivered" };
  if (status === "failed") return { tone: "warn", label: "Failed, will try again" };
  if (status === "dead_letter") return { tone: "err", label: "Failed, gave up" };
  return { tone: "neutral", label: "Queued" };
}
