// The wire contract of `POST /v1/checkout-blocks/shopify-render`, as this extension sends and reads
// it. The server owns the full types in src/domain/checkout-cro.ts;
// test/api/w1e-extension-self-contained.test.ts checks at type level that the two stay compatible.

export type CheckoutBlockSlot =
  | "before_express_checkout"
  | "after_order_summary"
  | "before_pay_button"
  | "thank_you_after_details"
  | "order_status_after_details";

export interface CheckoutCartLine {
  readonly productId: string;
  readonly variantId?: string;
  readonly quantity: number;
}

export interface CheckoutBlockRenderRequest {
  readonly slot: CheckoutBlockSlot;
  readonly cartToken: string;
  readonly cartLines: readonly CheckoutCartLine[];
  readonly subtotal: number;
  readonly currencyCode: string;
}

interface BlockPlacement {
  readonly id: string;
  readonly slot: CheckoutBlockSlot;
  readonly order: number;
}

export type RenderedCheckoutBlock = BlockPlacement &
  (
    | { readonly type: "rating_banner"; readonly score: string; readonly label: string }
    | {
        readonly type: "trust_grid";
        readonly heading?: string;
        readonly columns: 1 | 2;
        readonly items: readonly {
          readonly icon: string | { readonly url: string; readonly alt: string };
          readonly title: string;
          readonly subtitle: string;
        }[];
      }
    | {
        readonly type: "callout_banner";
        readonly tone: "info" | "success" | "warning" | "neutral";
        readonly title: string;
        readonly body: string;
      }
    | {
        readonly type: "quote_card";
        readonly heading?: string;
        readonly quote: string;
        readonly rating: number;
        readonly authorName: string;
        readonly verifiedBuyer: boolean;
        readonly incentiveDisclosed: boolean;
        readonly incentiveDisclosure?: string | null;
        readonly insiderLabel: string | null;
      }
    | { readonly type: "control_holdout" }
  );
