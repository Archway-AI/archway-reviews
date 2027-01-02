import { useState } from "react";
import { Badge, Button } from "@archwayai/ui";
import {
  type AdminDataRequestExportPage,
  type AdminDataRequestExportSummary,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { describeError, useReadAction, useResource, useStudio } from "../../runtime.tsx";
import { ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";

const PAGE_SIZE = 25;

const LEAD_ONLY = {
  title: "Only a store lead can see privacy requests",
  description: "Ask a store lead to open this tab and download the export.",
};

function isForbidden(error: unknown): boolean {
  return (
    error instanceof ReviewsAdminApiError &&
    (error.status === 403 || error.code === "actor_not_allowed")
  );
}

function errorCopy(error: unknown): { readonly title: string; readonly description: string } {
  return isForbidden(error) ? LEAD_ONLY : describeError(error);
}

interface LoadedMore {
  readonly exports: readonly AdminDataRequestExportSummary[];
  readonly nextCursor: string | null;
}

function downloadJson(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function Count(props: { readonly one: string; readonly many: string; readonly value: number }) {
  return (
    <span className="tabular-nums">
      {props.value} {props.value === 1 ? props.one : props.many}
    </span>
  );
}

function Inline(props: { readonly error: unknown }) {
  const copy = errorCopy(props.error);
  return (
    <p role="alert" className="text-[0.8125rem] leading-[1.125rem] text-ds-danger">
      <strong className="font-medium">{copy.title}.</strong> {copy.description}
    </p>
  );
}

function ExportList(props: { readonly first: AdminDataRequestExportPage }) {
  const { client } = useStudio();
  const formatTime = useStoreTime();
  const [more, setMore] = useState<LoadedMore | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);

  const loadMore = useReadAction(
    async (cursor: string) => client.listDataRequestExports({ limit: PAGE_SIZE, cursor }),
    {
      errorShownInline: isForbidden,
      onSuccess: (page) =>
        setMore((prev) => ({
          exports: [...(prev?.exports ?? []), ...page.exports],
          nextCursor: page.nextCursor,
        })),
    },
  );
  const download = useReadAction(
    async (item: AdminDataRequestExportSummary) => {
      setDownloading(item.id);
      try {
        const text = await client.getDataRequestExport(item.id);
        downloadJson(`data-request-${item.shopifyDataRequestId ?? item.id}.json`, text);
      } finally {
        setDownloading(null);
      }
    },
    { errorShownInline: isForbidden },
  );

  const items = [...props.first.exports, ...(more?.exports ?? [])].toSorted(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
  );
  const nextCursor = more ? more.nextCursor : props.first.nextCursor;

  return (
    <SectionCard
      title="Customer data requests"
      description="Exports made when Shopify sent a customer data request. Each one expires."
      badge={<Badge tone="idle">{items.length}</Badge>}
    >
      {items.length === 0 ? (
        <p className="text-sm text-ds-muted">
          No exports right now. An export appears here when Shopify sends a customer data request.
          It is removed when it expires, so download it before then.
        </p>
      ) : (
        <ul className="divide-y divide-ds-line" aria-label="Data request exports">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3"
              data-data-request={item.id}
            >
              <div className="min-w-0">
                <p className="text-sm font-medium text-ds-foreground">
                  Request {item.shopifyDataRequestId ?? item.id}
                </p>
                <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                  Created {formatTime(item.createdAt)} · Expires {formatTime(item.expiresAt)}
                </p>
                <p className="flex flex-wrap gap-x-3 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                  <Count one="review" many="reviews" value={item.reviewCount} />
                  <Count one="question" many="questions" value={item.questionCount} />
                  <Count one="sample" many="samples" value={item.samplingCount} />
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={download.pending}
                aria-label={`Download JSON for request ${item.shopifyDataRequestId ?? item.id}`}
                onClick={() => void download.run(item)}
              >
                {downloading === item.id ? "Preparing…" : "Download JSON"}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {download.error ? <Inline error={download.error} /> : null}
      {loadMore.error ? <Inline error={loadMore.error} /> : null}
      {nextCursor ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={loadMore.pending}
          onClick={() => void loadMore.run(nextCursor)}
        >
          {loadMore.pending ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </SectionCard>
  );
}

export function PrivacyPanel() {
  const { client } = useStudio();
  const exports = useResource("privacy-data-request-exports", async () =>
    client.listDataRequestExports({ limit: PAGE_SIZE }),
  );
  if (exports.status === "error" && isForbidden(exports.error))
    return (
      <SectionCard title="Customer data requests">
        <p role="alert" className="text-sm text-ds-muted">
          <strong className="font-medium text-ds-foreground">{LEAD_ONLY.title}.</strong>{" "}
          {LEAD_ONLY.description}
        </p>
        <Button size="sm" variant="secondary" onClick={exports.reload}>
          Try again
        </Button>
      </SectionCard>
    );
  return (
    <ResourceView resource={exports} label="privacy requests">
      {(first) => <ExportList first={first} />}
    </ResourceView>
  );
}
