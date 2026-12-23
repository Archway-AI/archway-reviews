/** Where a review came from, by `review_source`. */
export const SOURCE_LABELS: Readonly<Record<string, string>> = {
  request_email: "From a review request",
  onsite: "Written on your site",
  api: "Sent by another system",
  shop_app: "From the Shop app",
  import_judgeme: "Imported from Judge.me",
  import_okendo: "Imported from Okendo",
  import_trustpilot: "Imported from Trustpilot",
  import_powerreviews: "Imported from PowerReviews",
  import_yotpo: "Imported from Yotpo",
  import_loox: "Imported from Loox",
  import_junip: "Imported from Junip",
  import_klaviyo: "Imported from Klaviyo",
  import_reviewsio: "Imported from REVIEWS.io",
};

/** Reviews does not know product names. Shopify's IDs are long addresses that end in a number. */
export const shortProductId = (productId: string): string =>
  productId.replace(/^gid:\/\/shopify\/Product\//, "");
