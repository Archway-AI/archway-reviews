import { useEffect, useState } from "react";
import { formatCount } from "../../shell-chrome.ts";
import { checkFile, type CheckedSource, warnings } from "./file-check.ts";

const notes = {
  yotpo:
    "Yotpo leaves Q&A out of this file and may miss the latest 24 hours. Transfer questions separately and run a final export after that window.",
  judgeme:
    "Judge.me exports up to 100,000 reviews per file. Check the total in Judge.me and split larger exports by date.",
  okendo:
    "Compare variants, recommendations, videos and buyer attributes separately with your Okendo export.",
};

type Report = Awaited<ReturnType<typeof checkFile>>;

export function FileCheck({ source, text }: { source: CheckedSource; text: string }) {
  const [state, setState] = useState<{
    text: string;
    source: CheckedSource;
    report: Report | null;
  }>();
  useEffect(() => {
    const controller = new AbortController();
    const finish = (report: Report | null) => {
      if (!controller.signal.aborted) setState({ text, source, report });
    };
    const timer = setTimeout(() => {
      void checkFile(source, text, controller.signal).then(finish, () => finish(null));
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, text]);
  const report = state?.source === source && state.text === text ? state.report : undefined;
  return (
    <section
      aria-label="File preview"
      aria-live="polite"
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
    >
      <h3 className="font-medium">Before you import</h3>
      {report === undefined ? (
        <p>Checking this file in your browser…</p>
      ) : !report ? (
        <p role="alert">
          Could not preview the file. Check for repeated or unsupported column names, uneven rows,
          broken quotes or a file over 20 MB before importing.
        </p>
      ) : !report.total ? (
        <p>No review rows found. Check the header and the selected file.</p>
      ) : (
        <Summary report={report} />
      )}
      <p className="text-ds-muted">{notes[source]}</p>
    </section>
  );
}

function Summary({ report: r }: { report: Report }) {
  const metrics = [
    ["Product reviews", r.product],
    ["Store reviews", r.store],
    ["Picture links", r.pictures],
    ["Verification claims", r.claims],
    ["Reviews with buyer answers", r.attributes],
    ["Skipped rows", r.skipped],
  ] as const;
  const routes: readonly (readonly [string, number, string])[] = [
    ["Published", r.published, "Read as published in the file."],
    ...(r.pending === null
      ? []
      : ([["Pending", r.pending, "Wait for a timed moderation deadline."]] as const)),
    ["Held back", r.held, "Need manual review before they go live."],
    ["Replies ready (public)", r.publicReplies, "Show on the storefront."],
    ["Replies ready (private)", r.privateReplies, "Stay off the storefront."],
    ["Replies discarded", r.repliesDiscarded, "Not imported. The review still comes in."],
  ];
  return (
    <>
      <dl
        aria-label="Where reviews and replies go"
        className="grid grid-cols-2 gap-3 sm:grid-cols-3"
      >
        {routes.map(([name, value, hint]) => (
          <div key={name}>
            <dt className="text-xs text-ds-muted">{name}</dt>
            <dd className="font-semibold tabular-nums">{formatCount(value)}</dd>
            <dd className="text-xs text-ds-muted">{hint}</dd>
          </div>
        ))}
      </dl>
      {r.repliesDiscarded > 0 && (
        <p>
          <strong>
            {formatCount(r.repliesDiscarded)} {r.repliesDiscarded === 1 ? "reply" : "replies"}
          </strong>
          {" · "}
          {r.repliesDiscardedExamples.length > 0
            ? `${r.repliesDiscardedExamples
                .map(
                  ({ rowIndex, reason }) =>
                    `Data row ${rowIndex + 1} (${reason.replaceAll("_", " ")})`,
                )
                .join(", ")}${r.repliesDiscarded > r.repliesDiscardedExamples.length ? "…" : "."}`
            : "Row numbers are not available."}
        </p>
      )}
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {metrics.map(([name, value]) => (
          <div key={name}>
            <dt className="text-xs text-ds-muted">{name}</dt>
            <dd className="font-semibold tabular-nums">{formatCount(value)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-ds-muted">
        Checked {formatCount(r.total)} data rows before product matching, validation and merging.
        Buyer claims still need order verification.
      </p>
      {r.published > 0 && (
        <details>
          <summary className="cursor-pointer">Compare published ratings</summary>
          <table className="mt-2 w-full text-right text-xs tabular-nums">
            <caption className="pb-2 text-left text-ds-muted">
              Rows read as published, including repeats. Compare each column with the source before
              switching.
            </caption>
            <thead>
              <tr>
                <th scope="col" className="text-left">
                  Reviews
                </th>
                {[1, 2, 3, 4, 5].map((star) => (
                  <th scope="col" key={star}>
                    {star}★
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(["product", "store"] as const).map((kind) => (
                <tr key={kind}>
                  <th scope="row" className="text-left">
                    {kind === "product" ? "Product" : "Store"}
                  </th>
                  {r.publishedStars[kind].map((count, index) => (
                    <td key={index}>{formatCount(count)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {!r.hasStatus && (
        <p className="font-medium">
          No publication column. New reviews will stay off the storefront until someone approves
          them. To preserve publication status, export again with visibility included.
        </p>
      )}
      {(Object.keys(warnings) as (keyof typeof warnings)[]).map((key) => {
        const { count, examples } = r.issues[key];
        return count > 0 ? (
          <p key={key}>
            <strong>
              {formatCount(count)} {count === 1 ? "row" : "rows"}
            </strong>
            {" · "}
            {warnings[key]} Data {examples.length === 1 ? "row" : "rows"} {examples.join(", ")}
            {count > examples.length ? "…" : "."}
          </p>
        ) : null;
      })}
    </>
  );
}
