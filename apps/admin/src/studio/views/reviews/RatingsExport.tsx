import { Button } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import {
  ReviewsAdminApiError,
  type AdminDecidedReviewListOptions,
  type ReviewsAdminClient,
} from "../../../client.ts";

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
  const [message, setMessage] = useState("");
  const epoch = useRef(0);
  const key = JSON.stringify(options);
  useEffect(() => {
    setBusy(false);
    setMessage("");
    return () => {
      epoch.current++;
    };
  }, [client, key, total]);
  const download = async () => {
    const token = ++epoch.current;
    setBusy(true);
    setMessage("");
    try {
      const { limit, offset, ...filters } = options;
      void limit;
      void offset;
      const rows = await client.exportReviewRatings(filters);
      if (token !== epoch.current) return;
      const n = rows.reduce((sum, row) => row.stars.reduce((a, b) => a + b, sum), 0);
      if (n !== total) {
        setMessage("The number of matches changed. Refresh the list and try again.");
        return;
      }
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(rows)], { type: "application/json" }),
      );
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = `ratings-${options.state ?? "all-decisions"}.json`;
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setMessage(`Exported star counts for ${n.toLocaleString()} matching reviews.`);
    } catch (error) {
      if (token !== epoch.current) return;
      const status = error instanceof ReviewsAdminApiError ? error.status : 0;
      setMessage(
        status === 403
          ? "Only a store lead can export ratings."
          : status === 413
            ? "Too many products for one file. Narrow the filters and try again."
            : "Could not export ratings. Try again.",
      );
    } finally {
      if (token === epoch.current) setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-ds-muted">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void download()}>
        {busy ? "Preparing ratings…" : "Export ratings"}
      </Button>
      <span>
        Star counts for all matches, by product and store.
        {options.state !== "published" ? " Choose Published to compare live ratings." : ""}
      </span>
      <span role="status">{message}</span>
    </div>
  );
}
