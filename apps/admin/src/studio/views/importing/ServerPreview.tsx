import { Button } from "@archwayai/ui";
import { useState, useEffect, useRef } from "react";
import type { ImportPreview } from "../../../../../../src/service/importers.ts";
import type { ReviewsAdminClient } from "../../../client.ts";
import { csvParts, type LargeCsv } from "./parts.ts";
import type { CheckedSource } from "./file-check.ts";

type Inputs = {
  client: ReviewsAdminClient;
  format: CheckedSource;
  /** The file as text, or a large file read in slices. */
  payload: string | LargeCsv;
  /** Replies without a visibility column count as public only when the merchant confirms it. */
  confirmPublicReplies?: boolean;
};
type Result = Inputs & { status: "busy" | "failed" | "ready"; previews: ImportPreview[] };
function download(previews: ImportPreview[]) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(previews)], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "review-import-check.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function ServerPreview({ client, format, payload, confirmPublicReplies = false }: Inputs) {
  const [result, set] = useState<Result>();
  const active = useRef(0);
  useEffect(() => {
    set(undefined);
    return () => {
      active.current++;
    };
  }, [client, format, payload, confirmPublicReplies]);
  const current =
    result?.client === client &&
    result.format === format &&
    result.payload === payload &&
    result.confirmPublicReplies === confirmPublicReplies
      ? result
      : null;
  const check = async () => {
    const token = ++active.current;
    const previews: ImportPreview[] = [];
    const inputs = { client, format, payload, confirmPublicReplies };
    set({ ...inputs, status: "busy", previews: [] });
    try {
      for await (const part of csvParts(payload)) {
        if (active.current !== token) return;
        const response = await client.previewImport({
          format,
          payload: part.payload,
          ...(part.part ? { part: part.part } : {}),
          ...(confirmPublicReplies ? { confirmPublicReplies: true } : {}),
        });
        if (response.rows.length !== part.rows) throw new Error("Incomplete check");
        previews.push(response);
      }
      if (active.current === token) set({ ...inputs, status: "ready", previews });
    } catch {
      if (active.current === token) set({ ...inputs, status: "failed", previews: [] });
    }
  };
  const rows = current?.previews.flatMap((p) => p.rows) ?? [];
  const issues = rows.filter(
    (r) => r.action === "reject" || r.action === "skip" || r.action === "hold",
  );
  return (
    <section
      aria-label="Store comparison"
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Store comparison</h3>
        {current?.status === "ready" && (
          <Button size="sm" variant="secondary" onClick={() => download(current.previews)}>
            Download row report
          </Button>
        )}
      </div>
      <Button
        size="sm"
        variant="primary"
        disabled={current?.status === "busy"}
        onClick={() => void check()}
      >
        {current?.status === "busy" ? "Checking store…" : "Check against store"}
      </Button>
      <p className="text-xs text-ds-muted">
        Sends this file to your store for matching. Saves row decisions without importing reviews or
        sending messages.
      </p>
      {current?.status === "failed" && (
        <p role="alert">The store check did not finish. Check the file and try again.</p>
      )}
      {current?.status === "ready" && (
        <div aria-live="polite" className="space-y-2">
          <p>
            {rows.length} records checked. {rows.filter((r) => r.privateReply).length} replies will
            stay private.
          </p>
          <dl className="flex flex-wrap gap-4">
            {(["create", "merge", "hold", "reject", "skip"] as const).map((action) => (
              <div key={action}>
                <dt className="capitalize">{action}</dt>
                <dd className="font-semibold">{rows.filter((r) => r.action === action).length}</dd>
              </div>
            ))}
          </dl>
          {current.previews.length > 1 && (
            <p role="alert">
              Each part was checked independently. A repeat across parts may merge during import.
            </p>
          )}
          {issues.length > 0 && (
            <div className="min-w-0 overflow-x-auto">
              <table className="w-full text-left text-[13px]">
                <caption className="text-left font-medium">
                  Review exceptions ({issues.length})
                </caption>
                <thead>
                  <tr>
                    <th>Record</th>
                    <th>Action</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {issues.slice(0, 20).map((r, i) => (
                    <tr className="border-t border-ds-line" key={i}>
                      <td className="py-2">{r.row}</td>
                      <td className="pr-3 capitalize">{r.action}</td>
                      <td>{r.reason.replaceAll("_", " ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {issues.length > 20 && <p>Download the report for all records.</p>}
            </div>
          )}
          <p className="text-xs text-ds-muted">
            Estimates use current store records. Confirm product and variant mappings with your
            catalog before importing.
          </p>
        </div>
      )}
    </section>
  );
}
