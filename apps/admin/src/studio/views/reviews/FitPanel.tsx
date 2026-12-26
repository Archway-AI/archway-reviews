import { Button } from "@archwayai/ui";
import { useState } from "react";
import type { ReviewsAdminClient } from "../../../client.ts";
import type { FitEvidence } from "../../../../../../src/domain/fit-evidence.ts";

export function FitPanel({ client, productId }: { client: ReviewsAdminClient; productId: string }) {
  const [state, set] = useState<{
    client: ReviewsAdminClient;
    productId: string;
    result: FitEvidence | "loading" | "error";
  }>();
  const result = state?.client === client && state.productId === productId ? state.result : null;
  const check = () => {
    set({ client, productId, result: "loading" });
    void client.getFitEvidence(productId).then(
      (data) => set({ client, productId, result: data }),
      () => set({ client, productId, result: "error" }),
    );
  };
  return (
    <section
      aria-label="Product fit"
      className="space-y-2 rounded-ds-md border border-ds-line p-3 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Does this product run narrow?</h3>
        <Button variant="secondary" size="sm" onClick={check} disabled={result === "loading"}>
          {result === "loading"
            ? "Checking…"
            : result && result !== "error"
              ? "Refresh evidence"
              : "Check published reviews"}
        </Button>
      </div>
      {result === "error" ? (
        <p role="alert">Fit evidence is unavailable. Use the published reviews.</p>
      ) : result && result !== "loading" ? (
        <div aria-live="polite" className="space-y-2">
          <p>
            {result.status === "insufficient"
              ? "Too few reviews mention width to draw a conclusion."
              : result.status === "mixed"
                ? "Reviewers describe different fits."
                : "Reviewers mention width."}
          </p>
          <p>
            {result.current.mentions.narrow} of {result.current.sampled} recent reviews mention a
            narrow fit, compared with {result.previous.mentions.narrow} of {result.previous.sampled}{" "}
            in the previous 28 days.
          </p>
          {result.narrowShareChangePoints !== null && (
            <p>
              Change in share · {result.narrowShareChangePoints > 0 ? "+" : ""}
              {result.narrowShareChangePoints} percentage points
            </p>
          )}
          <p className="text-xs text-ds-muted">
            Two consecutive 28-day periods. English phrases in published reviews across all
            variants. Star ratings do not affect the counts.{" "}
            {result.current.truncated || result.previous.truncated
              ? "Only the latest 500 reviews per period are included."
              : ""}
          </p>
          {(
            [
              ["Current", result.current],
              ["Previous", result.previous],
            ] as const
          ).map(([period, data]) =>
            data.citations.length ? (
              <details key={period}>
                <summary className="cursor-pointer">
                  {period} excerpts · {data.from.slice(0, 10)} to {data.untilExclusive.slice(0, 10)}{" "}
                  UTC
                </summary>
                {data.citations.map((c) => (
                  <blockquote
                    className="my-2 border-l-2 border-ds-line pl-2"
                    key={c.reviewId + c.signal}
                  >
                    “{c.quote}”
                    <footer className="break-all text-xs text-ds-muted">
                      {c.signal} · {c.reviewId} · revision {c.revision}
                    </footer>
                  </blockquote>
                ))}
              </details>
            ) : null,
          )}
        </div>
      ) : null}
    </section>
  );
}
