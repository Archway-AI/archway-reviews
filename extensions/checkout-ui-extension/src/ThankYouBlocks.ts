import checkoutBlocks from "./CheckoutBlocks.ts";

// Entry for `purchase.thank-you.block.render`: always requests `thank_you_after_details`.
export default function thankYouBlocks() {
  checkoutBlocks({ target: "purchase.thank-you.block.render" });
}
