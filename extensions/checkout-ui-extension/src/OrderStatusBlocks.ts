import checkoutBlocks from "./CheckoutBlocks.ts";

// Entry for `customer-account.order-status.block.render`: always requests
// `order_status_after_details`.
export default function orderStatusBlocks() {
  checkoutBlocks({ target: "customer-account.order-status.block.render" });
}
