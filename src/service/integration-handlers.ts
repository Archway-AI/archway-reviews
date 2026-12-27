// The contract between the integration delivery engine (`integration-delivery.ts`) and each
// action's request builder (Klaviyo, helpdesks, loyalty). A handler reads live state at send
// time and returns one HTTP call or a reason to skip. It never sends: the engine owns SSRF
// checks, DNS pinning, the shadow fence, retries and the delivery log.
import type { ClaimedIntegrationDelivery } from "../store/ecosystem-integrations.ts";
import type { TenantRow } from "../store/tenants.ts";
import type { Db } from "../store/db.ts";

/** What a delivery may know about the reviewer, resolved at send time. */
export interface ReviewSubject {
  readonly host: TenantRow["host"];
  readonly reviewId: string;
  readonly erased: boolean;
  readonly state: string;
  readonly productId: string | null;
  readonly orderId: string | null;
  readonly customerId: string | null;
  readonly verifiedBuyer: boolean;
  /**
   * The order's sealed buyer address, decrypted for this one send. Null when the order has no
   * address, its collection link was revoked, or the address is suppressed (unsubscribed,
   * bounced, complained or erased).
   */
  readonly email: string | null;
  readonly suppressed: boolean;
}

export interface DeliveryContext {
  /** The tenant transaction the handler reads in. Read only. */
  readonly db: Db;
  readonly tenantId: string;
  readonly delivery: ClaimedIntegrationDelivery;
  /** The connector credential, decrypted in memory for this send. Never log it. */
  readonly credential: string | null;
  /** The sealed question-asker address on the row, decrypted for this send. */
  readonly subjectEmail: string | null;
  readonly now: Date;
  /** Studio origin for links in tickets, e.g. `https://studio.example.com`. */
  readonly studioBaseUrl: string | null;
  readonly loadReviewSubject: (reviewId: string) => Promise<ReviewSubject | null>;
}

export interface DeliveryHttpCall {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type DeliveryPreparation =
  | { readonly kind: "send"; readonly call: DeliveryHttpCall }
  | { readonly kind: "skip"; readonly reason: string };

export type DeliveryHandler = (ctx: DeliveryContext) => Promise<DeliveryPreparation>;
