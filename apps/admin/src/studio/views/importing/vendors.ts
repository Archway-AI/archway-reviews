import type { ImportHistoryEntry } from "../../../../../../src/service/importers.ts";
import type { AdminImportFormat } from "../../../client.ts";

/** The import history's name for the app a file came from. */
export const IMPORT_SOURCE: Readonly<Record<AdminImportFormat, ImportHistoryEntry["source"]>> = {
  judgeme: "import_judgeme",
  okendo: "import_okendo",
  trustpilot: "import_trustpilot",
  powerreviews_csv: "import_powerreviews",
  powerreviews_xml: "import_powerreviews",
  yotpo: "import_yotpo",
  loox: "import_loox",
  junip: "import_junip",
  klaviyo: "import_klaviyo",
  reviewsio: "import_reviewsio",
};

export const IMPORT_VENDORS: Readonly<Record<ImportHistoryEntry["source"], string>> = {
  import_judgeme: "Judge.me",
  import_okendo: "Okendo",
  import_trustpilot: "Trustpilot",
  import_powerreviews: "PowerReviews",
  import_yotpo: "Yotpo",
  import_loox: "Loox",
  import_junip: "Junip",
  import_klaviyo: "Klaviyo",
  import_reviewsio: "REVIEWS.io",
};
