import { Button } from "@archwayai/ui";
import { useState, useEffect, useRef } from "react";
import type { ImportPreview } from "../../../../../../src/service/importers.ts";
import type { ReviewsAdminClient } from "../../../client.ts";
import { splitCsv } from "./parts.ts";
import type { CheckedSource } from "./file-check.ts";

type Inputs = { client: ReviewsAdminClient; format: CheckedSource; payload: string };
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
export function ServerPreview({ client, format, payload }: Inputs) {
  const [result, set] = useState<Result>();
  const active = useRef(0);
  useEffect(() => {
    set(undefined);
    return () => {
      active.current++;
    };
  }, [client, format, payload]);
  const current =
    result?.client === client && result.format === format && result.payload === payload
      ? result
      : null;
  const check = async () => {
    const token = ++active.current;
    const previews: ImportPreview[] = [];
    const inputs = { client, format, payload };
    set({ ...inputs, status: "busy", previews: [] });
    try {
      for (const part of splitCsv(payload)) {
        if (active.current !== token) return;
        const response = await client.previewImport({
          format,
          payload: part.payload,
          ...(part.part ? { part: part.part } : {}),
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
    <section aria-label="Store comparison" className="space-y-2 text-sm">
      <Button
        size="sm"
        variant="secondary"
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
            <details>
              <summary className="cursor-pointer">Review exceptions ({issues.length})</summary>
              <ul>
                {issues.slice(0, 20).map((r) => (
                  <li key={r.row}>
                    Record {r.row} · {r.action} · {r.reason.replaceAll("_", " ")}
                  </li>
                ))}
              </ul>
              {issues.length > 20 && <p>Download the report for all records.</p>}
            </details>
          )}
          <Button size="sm" variant="ghost" onClick={() => download(current.previews)}>
            Download row report
          </Button>
          <p className="text-xs text-ds-muted">
            Estimates use current store records. Confirm product and variant mappings with your
            catalog before importing.
          </p>
        </div>
      )}
    </section>
  );
}
