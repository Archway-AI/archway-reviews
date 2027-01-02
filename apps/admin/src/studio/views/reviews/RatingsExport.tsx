import { REVIEW_EXPORT_LIMIT } from "../../../../../../src/domain/review-export.ts";
import { Button } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import {
  ReviewsAdminApiError,
  type AdminDecidedReviewListOptions,
  type ReviewsAdminClient,
} from "../../../client.ts";

function saveFile(filename: string, body: string, type: string): void {
  const url = URL.createObjectURL(new Blob([body], { type }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function RatingsExport({
  client,
  options,
  total,
}: {
  client: ReviewsAdminClient;
  options: AdminDecidedReviewListOptions;
  total: number;
}) {
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState({ ratings: "", rows: "", csv: "" });
  const epoch = useRef(0);
  const key = JSON.stringify(options);
  useEffect(() => {
    setBusy(false);
    setMessages({ ratings: "", rows: "", csv: "" });
    return () => {
      epoch.current++;
    };
  }, [client, key, total]);
  const download = async (format: "ratings" | "rows" | "csv") => {
    if (busy) return;
    const token = ++epoch.current;
    setBusy(true);
    const setMessage = (text: string) => setMessages((current) => ({ ...current, [format]: text }));
    setMessage("Preparing file…");
    try {
      const { limit, offset, ...filters } = options;
      void limit;
      void offset;
      if (format === "csv") {
        const csv = await client.exportReviewsCsv(filters);
        if (token !== epoch.current) return;
        saveFile(`reviews-${options.state ?? "all-decisions"}.csv`, csv, "text/csv");
        setMessage(`Exported a CSV for ${total.toLocaleString()} matching reviews.`);
        return;
      }
      const ratings = format === "ratings" ? await client.exportReviewRatings(filters) : null;
      const rows = ratings ?? (await client.exportReviewRows(filters));
      if (token !== epoch.current) return;
      const n = ratings
        ? ratings.reduce((sum, row) => row.stars.reduce((a, b) => a + b, sum), 0)
        : rows.length;
      if (n !== total) {
        setMessage("The number of matches changed. Refresh the list and try again.");
        return;
      }
      saveFile(
        `${ratings ? "ratings" : "review-index"}-${options.state ?? "all-decisions"}.json`,
        JSON.stringify(rows),
        "application/json",
      );
      setMessage(
        `Exported ${ratings ? "star counts" : "review details"} for ${n.toLocaleString()} matching reviews.`,
      );
    } catch (error) {
      if (token !== epoch.current) return;
      const status = error instanceof ReviewsAdminApiError ? error.status : 0;
      setMessage(
        status === 403
          ? "Only a store lead can export review data."
          : status === 413
            ? "Too many matches for one file. Narrow the filters and try again."
            : "Could not export review data. Try again.",
      );
    } finally {
      if (token === epoch.current) setBusy(false);
    }
  };
  return (
    <div className="my-3 grid gap-3 text-[13px] leading-[18px] text-ds-muted sm:grid-cols-2 lg:grid-cols-3">
      <section className="space-y-3 rounded-ds-md border border-ds-line p-4">
        <h3 className="text-sm font-medium text-ds-foreground">Ratings</h3>
        <p>
          Star counts for all matches, by product and store.
          {options.state !== "published" ? " Choose Published to compare live ratings." : ""}
        </p>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => void download("ratings")}
        >
          Export ratings
        </Button>
        <p role="status">{messages.ratings}</p>
      </section>
      {typeof client.exportReviewRows === "function" && (
        <section className="space-y-3 rounded-ds-md border border-ds-line p-4">
          <h3 className="text-sm font-medium text-ds-foreground">Review index</h3>
          <p>
            Review IDs, products, dates, states, revisions and stars. Excludes buyer details and
            text.
          </p>
          <p>
            {total > REVIEW_EXPORT_LIMIT ? "Narrow the filters to " : "Export up to "}
            {REVIEW_EXPORT_LIMIT.toLocaleString("en-US")}
            {total > REVIEW_EXPORT_LIMIT ? " reviews or fewer." : " matching reviews."}
          </p>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || total > REVIEW_EXPORT_LIMIT}
            onClick={() => void download("rows")}
          >
            Export review index
          </Button>
          <p role="status">{messages.rows}</p>
        </section>
      )}
      {typeof client.exportReviewsCsv === "function" && (
        <section className="space-y-3 rounded-ds-md border border-ds-line p-4">
          <h3 className="text-sm font-medium text-ds-foreground">Reviews CSV</h3>
          <p>
            One row per matching review, with the review text and author names, for a spreadsheet.
          </p>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || total === 0}
            onClick={() => void download("csv")}
          >
            Export CSV
          </Button>
          <p role="status">{messages.csv}</p>
        </section>
      )}
    </div>
  );
}
