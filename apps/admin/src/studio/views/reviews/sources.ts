/** Where a review came from, by `review_source`. */
export const SOURCE_LABELS: Readonly<Record<string, string>> = {
  request_email: "From a review request",
  request_sms: "From an SMS review request",
  onsite: "Written on your site",
  api: "Sent by another system",
  sampling: "From a sampling campaign",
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
