import { TOPIC_LABELS } from "./webhook-topics.ts";
import { useCatalogProducts, catalogName } from "./catalog/products.ts";
import { partnerLabel } from "./catalog/channels.ts";
import { ReviewsAdminApiError } from "../../client.ts";
import { TriangleAlert } from "lucide-react";
import { IMPORT_VENDORS } from "./importing/vendors.ts";
import {
  Badge,
  Button,
  DataTable,
  FilterChips,
  ListControls,
  SelectField,
  SidePanel,
} from "@archwayai/ui";
import { BellRing, FileText, Send, Webhook, type LucideIcon } from "lucide-react";
import { useState } from "react";
import type {
  AdminImportHistoryEntry,
  AdminModerationAlert,
  AdminOutboundWebhookDelivery,
  AdminSyndicationDelivery,
} from "../../client.ts";
import { describeError, type ErrorCopy, useResource, useStudio } from "../runtime.tsx";
import { Empty, Mono, Page, PageHeader, TechnicalDetails, useStoreTime } from "../ui.tsx";
import { syndicationStatusBadge } from "./syndication-status.ts";
import { describeImport, downloadReconciliation } from "./importing/ImportResult.tsx";
import { joinImportParts, type JoinedImportEntry } from "./importing/parts.ts";
import { moderationAlertsKey, useModerationAlerts } from "./reviews/QueueTab.tsx";

export type ActivityKind = "alert" | "import" | "webhook" | "syndication";
export type ActivityFilter = "all" | ActivityKind;
export type ActiveAlertsState = "loading" | "error" | "ready";

export type ActivityEntry =
  | {
      readonly kind: "alert";
      readonly id: string;
      readonly at: Date;
      readonly alert: AdminModerationAlert;
      readonly activeState: ActiveAlertsState;
    }
  | {
      readonly kind: "import";
      readonly id: string;
      readonly at: Date;
      readonly batch: JoinedImportEntry;
    }
  | {
      readonly kind: "webhook";
      readonly id: string;
      readonly at: Date;
      readonly delivery: AdminOutboundWebhookDelivery;
    }
  | {
      readonly kind: "syndication";
      readonly id: string;
      readonly at: Date;
      readonly delivery: AdminSyndicationDelivery;
    };

export const ACTIVITY_RESOURCE_KEYS = {
  alerts: moderationAlertsKey(false),
  imports: "listImports",
  webhooks: "listWebhookDeliveries",
  syndication: "listSyndicationDeliveries",
} as const;

export const ACTIVITY_FILTERS: readonly { readonly id: ActivityFilter; readonly label: string }[] =
  [
    { id: "all", label: "All" },
    { id: "import", label: "Imports" },
    { id: "alert", label: "Review reminders" },
    { id: "webhook", label: "Events sent" },
    { id: "syndication", label: "Shared review deliveries" },
  ];

const EMPTY_COPY: Readonly<Record<ActivityFilter, string>> = {
  all: "No activity yet.",
  import: "No imports yet.",
  alert: "No moderation alerts yet.",
  webhook: "No webhook deliveries yet.",
  syndication: "No syndication deliveries yet.",
};

export function activityEmptyCopy(filter: ActivityFilter): string {
  return EMPTY_COPY[filter];
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function buildActivityEntries(
  alerts: readonly AdminModerationAlert[],
  webhooks: readonly AdminOutboundWebhookDelivery[],
  syndication: readonly AdminSyndicationDelivery[],
  activeState: ActiveAlertsState = "loading",
  imports: readonly AdminImportHistoryEntry[] = [],
): ActivityEntry[] {
  const entries: ActivityEntry[] = [
    ...alerts.map((alert): ActivityEntry => ({
      kind: "alert",
      id: alert.id,
      at: toDate(alert.triggeredAt),
      alert,
      activeState,
    })),
    ...joinImportParts(imports).map((batch): ActivityEntry => ({
      kind: "import",
      id: batch.batchId,
      at: toDate(batch.finishedAt ?? batch.startedAt),
      batch,
    })),
    ...webhooks.map((delivery): ActivityEntry => ({
      kind: "webhook",
      id: delivery.id,
      at: toDate(delivery.deliveredAt ?? delivery.createdAt),
      delivery,
    })),
    ...syndication.map((delivery): ActivityEntry => ({
      kind: "syndication",
      id: delivery.id,
      at: toDate(delivery.deliveredAt ?? delivery.createdAt),
      delivery,
    })),
  ];
  return entries.toSorted(
    (a, b) =>
      b.at.getTime() - a.at.getTime() || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  );
}

export function filterActivityEntries(
  entries: readonly ActivityEntry[],
  filter: ActivityFilter,
): ActivityEntry[] {
  return filter === "all" ? [...entries] : entries.filter((entry) => entry.kind === filter);
}

interface EntryCopy {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly tone: "ok" | "warn" | "err" | "neutral";
  readonly status: string;
  readonly detail?: string;
}

function describeImportEntry(batch: JoinedImportEntry): EntryCopy {
  const vendor = IMPORT_VENDORS[batch.source];
  const rowsIn = batch.part && batch.counts ? batch.part.offset + batch.part.rows : 0;
  const progress = batch.part
    ? `${rowsIn.toLocaleString("en-US")} of ${batch.part.of.toLocaleString("en-US")} rows are in.`
    : "";
  if (batch.status === "running")
    return {
      icon: FileText,
      title: `Import from ${vendor} started`,
      ...(rowsIn > 0 ? { detail: progress } : {}),
      tone: "neutral",
      status: "Not finished",
    };
  if (batch.status === "failed" || batch.counts === null)
    return { icon: FileText, title: `Import from ${vendor} failed`, tone: "err", status: "Failed" };
  const { title, summary } = describeImport(
    { counts: batch.counts, rejectedMediaUrls: [], pictures: null },
    vendor,
    null,
  );
  const { created, merged, total } = batch.counts;
  const entry = {
    icon: FileText,
    title:
      created > 0
        ? `Import from ${vendor}: ${created.toLocaleString("en-US")} ${created === 1 ? "review" : "reviews"}`
        : `${title} from ${vendor}`,
  };
  if (batch.part && rowsIn < batch.part.of)
    return {
      ...entry,
      detail: `${progress} Run the same file again to add the rest.`,
      tone: "warn",
      status: "Not finished",
    };
  // The log lists only the newest imports, so the first parts of a long file can be missing here.
  const firstRow = (batch.part?.offset ?? 0) + 1;
  const lastRow = rowsIn.toLocaleString("en-US");
  const rows =
    firstRow === 1
      ? ""
      : firstRow === rowsIn
        ? `Row ${lastRow} of the file. `
        : `Rows ${firstRow.toLocaleString("en-US")} to ${lastRow} of the file. `;
  if (created + merged === 0)
    return {
      ...entry,
      detail: rows
        ? `${rows}Nothing there could be used.`
        : total === 0
          ? "No reviews were found in the file."
          : "None of the rows in the file could be used.",
      tone: "warn",
      status: "Nothing imported",
    };
  const skipped = batch.counts.unmapped + batch.counts.tombstoneSkipped;
  const leftOut = skipped ? ` ${skipped} ${skipped === 1 ? "row" : "rows"} left out.` : "";
  return { ...entry, detail: `${rows}${summary}${leftOut}`, tone: "ok", status: "Done" };
}

export function describeActivityEntry(entry: ActivityEntry): EntryCopy {
  if (entry.kind === "import") return describeImportEntry(entry.batch);
  if (entry.kind === "alert") {
    const { kind } = entry.alert;
    const title =
      kind === "decision_sla"
        ? "Decision overdue for a review"
        : kind === "flagged_day_3"
          ? "A flagged review has waited 3 days"
          : "A flagged review has waited 10 days";
    if (entry.activeState === "error")
      return { icon: BellRing, title, tone: "neutral", status: "Status unavailable" };
    if (entry.activeState === "loading")
      return { icon: BellRing, title, tone: "neutral", status: "Checking status" };
    if (!entry.alert.active) return { icon: BellRing, title, tone: "neutral", status: "Resolved" };
    return { icon: BellRing, title, tone: "warn", status: "Needs a decision" };
  }
  if (entry.kind === "webhook") {
    const { status, topic } = entry.delivery;
    const event = TOPIC_LABELS[topic] ?? topic.replace(/[._]+/g, " ");
    if (status === "delivered")
      return {
        icon: Webhook,
        title: `${event}, sent to your address`,
        tone: "ok",
        status: "Delivered",
      };
    if (status === "dead_letter")
      return {
        icon: Webhook,
        title: `${event}, could not reach your address`,
        tone: "err",
        status: "Failed",
      };
    return {
      icon: Webhook,
      title: `${event}, queued for your address`,
      tone: "neutral",
      status: "Queued",
    };
  }
  if (entry.delivery.status === "failed")
    return { icon: Send, title: "Retail delivery failed", tone: "warn", status: "Will try again" };
  const badge = syndicationStatusBadge(entry.delivery.status);
  const title =
    entry.delivery.status === "delivered"
      ? "Retail delivery sent"
      : entry.delivery.status === "pending"
        ? "Retail delivery queued"
        : "Retail delivery failed";
  return { icon: Send, title, tone: badge.tone, status: badge.label };
}

function EntryTechnicalDetails(props: { readonly entry: ActivityEntry }) {
  const { entry } = props;
  if (entry.kind === "import")
    return (
      <>
        <p className="text-xs text-ds-muted">Batch ID</p>
        <Mono>{entry.batch.batchId}</Mono>
      </>
    );
  if (entry.kind === "alert")
    return (
      <>
        <p className="text-xs text-ds-muted">Alert ID</p>
        <Mono>{entry.alert.id}</Mono>
        <p className="text-xs text-ds-muted">Review ID</p>
        <Mono>{entry.alert.reviewId}</Mono>
        {entry.alert.productId ? (
          <>
            <p className="text-xs text-ds-muted">Product</p>
            <Mono>{entry.alert.productId}</Mono>
          </>
        ) : null}
      </>
    );
  if (entry.kind === "webhook")
    return (
      <>
        <p className="text-xs text-ds-muted">Delivery ID</p>
        <Mono>{entry.delivery.id}</Mono>
        <p className="text-xs text-ds-muted">Event ID</p>
        <Mono>{entry.delivery.eventId}</Mono>
        <p className="text-xs text-ds-muted">
          Attempts: {entry.delivery.attempts}
          {entry.delivery.lastStatusCode
            ? ` · Last response: ${entry.delivery.lastStatusCode}`
            : ""}
        </p>
      </>
    );
  return (
    <>
      <p className="text-xs text-ds-muted">Delivery ID</p>
      <Mono>{entry.delivery.id}</Mono>
      <p className="text-xs text-ds-muted">Batch key</p>
      <Mono>{entry.delivery.batchKey}</Mono>
      <p className="text-xs text-ds-muted">Payload hash (SHA-256)</p>
      <Mono>{entry.delivery.payloadSha256}</Mono>
      <p className="text-xs text-ds-muted">
        Attempts: {entry.delivery.attempts}
        {entry.delivery.lastHttpStatus ? ` · Last response: ${entry.delivery.lastHttpStatus}` : ""}
      </p>
    </>
  );
}

export interface ActivitySourceError {
  readonly kind: ActivityKind;
  readonly copy: ErrorCopy;
  /** Names what failed when it is narrower than the whole source, like "the status of moderation alerts". */
  readonly label?: string;
  readonly onRetry?: () => void;
}

const SOURCE_LABELS: Readonly<Record<ActivityKind, string>> = {
  import: "Imports",
  alert: "Review reminders",
  webhook: "Events sent",
  syndication: "Shared review deliveries",
};

export function ActivityLog(props: {
  readonly subject?: (entry: ActivityEntry) => string | undefined;
  readonly entries: readonly ActivityEntry[];
  readonly filter: ActivityFilter;
  readonly inspect?: (id: string) => void;
  readonly onFilter: (filter: ActivityFilter) => void;
  readonly errors?: readonly ActivitySourceError[];
  readonly loading?: boolean;
}) {
  const errors = props.errors ?? [];
  const [opened, setOpened] = useState<string | null>(null);
  const [limit, setLimit] = useState(6);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const formatTime = useStoreTime(true);
  const statuses = [...new Set(props.entries.map((entry) => describeActivityEntry(entry).status))];
  const visible = filterActivityEntries(props.entries, props.filter).filter((entry) => {
    const copy = describeActivityEntry(entry);
    return (
      (!status || copy.status === status) &&
      [copy.title, props.subject?.(entry), copy.detail, copy.status, SOURCE_LABELS[entry.kind]]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    );
  });
  const selected = visible.find((entry) => entry.kind + ":" + entry.id === opened);
  const blocked = errors.some((error) => props.filter === "all" || error.kind === props.filter);
  return (
    <div className="min-w-0 space-y-4">
      <ListControls
        label="Search loaded activity"
        placeholder="Search activity"
        query={query}
        onSearch={setQuery}
        filters={
          <label className="grid gap-2">
            Status
            <SelectField
              value={status || "all"}
              onValueChange={(v) => setStatus(v === "all" ? "" : v)}
              options={[
                { value: "all", label: "All statuses" },
                ...[...new Set([...statuses, ...(status ? [status] : [])])].map((value) => ({
                  value,
                  label: value,
                })),
              ]}
            />
          </label>
        }
      >
        <FilterChips<ActivityFilter>
          label="Filter activity"
          options={ACTIVITY_FILTERS.map(({ id, label }) => ({ value: id, label }))}
          value={props.filter}
          onValueChange={props.onFilter}
        />
      </ListControls>
      {status || query ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            setStatus("");
            setQuery("");
          }}
        >
          Clear filters{status ? " · " + status : ""}
        </Button>
      ) : null}
      {errors.map((error) => (
        <div
          key={error.kind}
          role="alert"
          className="min-w-0 flex items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
        >
          <p>
            <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
            <strong>{error.label ?? SOURCE_LABELS[error.kind]} could not load.</strong>{" "}
            {visible.length ? "Other activity is still shown. " : null}
            {error.copy.title}. {error.copy.description}
          </p>
          {error.onRetry ? (
            <Button className="mt-2" size="sm" variant="secondary" onClick={error.onRetry}>
              Try again
            </Button>
          ) : null}
        </div>
      ))}
      {props.loading ? (
        <DataTable label="activity…" state="loading" columns={[]} rows={[]} rowId={() => ""} />
      ) : null}
      {visible.length > 0 ? (
        <>
          <DataTable
            label={
              (visible.length === 1 ? "Event" : "Events") +
              (errors.length ? " from available sources" : "")
            }
            rows={visible.slice(0, limit)}
            total={visible.length}
            onShowMore={() => setLimit(limit + 25)}
            rowId={(entry) => entry.kind + ":" + entry.id}
            columns={[
              {
                id: "time",
                label: "When",
                phone: "secondary",
                width: "9rem",
                cell: (entry) => <span className="whitespace-nowrap">{formatTime(entry.at)}</span>,
              },
              {
                id: "event",
                label: "What happened",
                phone: "primary",
                cell: (entry) => {
                  const subject = props.subject?.(entry);
                  const { title, detail } = describeActivityEntry(entry);
                  return (
                    <div className="whitespace-normal [overflow-wrap:anywhere]">
                      <span className="font-medium">{title}</span>
                      <p className="text-[0.8125rem] leading-[1.125rem] font-normal text-ds-muted">
                        {[subject, detail].filter(Boolean).join(" · ")}
                        {entry.kind === "webhook" || entry.kind === "syndication" ? (
                          <>
                            {subject ? " · " : ""}
                            {entry.delivery.attempts}{" "}
                            {entry.delivery.attempts === 1 ? "attempt" : "attempts"}
                            {entry.delivery.lastError ? (
                              <span className="text-ds-danger"> · {entry.delivery.lastError}</span>
                            ) : null}
                          </>
                        ) : null}
                      </p>
                    </div>
                  );
                },
              },
              {
                id: "status",
                label: "Status",
                phone: "state",
                width: "22%",
                cell: (entry) => {
                  const copy = describeActivityEntry(entry);
                  return (
                    <span data-activity-kind={entry.kind}>
                      <Badge tone={copy.tone}>{copy.status}</Badge>
                    </span>
                  );
                },
              },
              {
                id: "open",
                phone: "extra",
                width: "6rem",
                label: "",
                cell: (entry) =>
                  entry.kind === "alert" && props.inspect ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => props.inspect?.(entry.alert.reviewId)}
                    >
                      Open
                    </Button>
                  ) : entry.kind === "import" ||
                    (entry.kind === "syndication" &&
                      (entry.delivery.status === "failed" ||
                        entry.delivery.status === "dead_letter")) ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setOpened(entry.kind + ":" + entry.id)}
                    >
                      Open
                    </Button>
                  ) : null,
              },
            ]}
          />
          {selected ? (
            <SidePanel
              title={describeActivityEntry(selected).title}
              subtitle={formatTime(selected.at)}
              onClose={() => setOpened(null)}
            >
              <div className="grid gap-2 text-sm">
                <p>{props.subject?.(selected)}</p>
                <Badge tone={describeActivityEntry(selected).tone}>
                  {describeActivityEntry(selected).status}
                </Badge>
                {selected.kind === "syndication" && selected.delivery.lastError ? (
                  <p className="text-ds-danger">{selected.delivery.lastError}</p>
                ) : null}
                {describeActivityEntry(selected).detail}
                <EntryTechnicalDetails entry={selected} />
                {selected.kind === "import" && selected.batch.reconciliationReport ? (
                  <Button
                    variant="secondary"
                    onClick={() =>
                      downloadReconciliation(
                        selected.batch.batchId,
                        selected.batch.reconciliationReport,
                      )
                    }
                  >
                    Download reconciliation report (JSON)
                  </Button>
                ) : null}
              </div>
            </SidePanel>
          ) : null}
          <TechnicalDetails label="For developers">
            {visible.slice(0, limit).map((entry) => (
              <div className="grid gap-1 py-2" key={entry.kind + ":" + entry.id}>
                <p>
                  {formatTime(entry.at)} · {describeActivityEntry(entry).title}
                </p>
                <EntryTechnicalDetails entry={entry} />
              </div>
            ))}
          </TechnicalDetails>
        </>
      ) : props.loading || blocked ? null : (
        <Empty
          title={
            query || status ? "No matches in loaded activity" : activityEmptyCopy(props.filter)
          }
        />
      )}
    </div>
  );
}

/**
 * Whether each alert's `active` flag can be trusted. A refresh in flight or a failed refresh keeps
 * older data on screen, but that data can't prove an alert resolved, so it reads "loading" or "error".
 */
export function activeAlertState(
  resource:
    | { readonly status: "loading" }
    | { readonly status: "error"; readonly refreshing?: boolean }
    | { readonly status: "ready"; readonly refreshing: boolean; readonly refreshError: unknown },
): ActiveAlertsState {
  if (resource.status === "loading" || resource.refreshing) return "loading";
  if (resource.status === "error" || resource.refreshError !== null) return "error";
  return "ready";
}

const activityFailure = (error: unknown, reload: () => void) => ({
  copy: describeError(error),
  ...(error instanceof ReviewsAdminApiError &&
  (error.status === 403 || error.code === "actor_not_allowed")
    ? {}
    : { onRetry: reload }),
});

export function ActivityView() {
  const { client, navigate } = useStudio();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const alerts = useModerationAlerts(false);
  const products = useCatalogProducts();
  const targets = useResource("listSyndicationTargets", () => client.listSyndicationTargets());
  const subject = (entry: ActivityEntry) => {
    if (entry.kind === "alert")
      return entry.alert.productId
        ? (catalogName(products, entry.alert.productId) ?? "Not known")
        : "Whole store";
    if (entry.kind === "syndication") {
      const target =
        targets.status === "ready"
          ? targets.data.find((t) => t.id === entry.delivery.targetId)
          : undefined;
      return [
        target ? partnerLabel(target.partner) : "Not known",
        entry.delivery.reviewCount === 1 ? "1 review" : entry.delivery.reviewCount + " reviews",
      ].join(", ");
    }
    if (entry.kind === "webhook") return undefined;
    return entry.batch.counts ? entry.batch.counts.total + " rows" : undefined;
  };
  const imports = useResource(ACTIVITY_RESOURCE_KEYS.imports, () => client.listImports());
  const webhooks = useResource(ACTIVITY_RESOURCE_KEYS.webhooks, () =>
    client.listWebhookDeliveries(),
  );
  const syndication = useResource(ACTIVITY_RESOURCE_KEYS.syndication, () =>
    client.listSyndicationDeliveries(),
  );

  const entries = buildActivityEntries(
    alerts.status === "ready" ? alerts.data : [],
    webhooks.status === "ready" ? webhooks.data : [],
    syndication.status === "ready" ? syndication.data : [],
    activeAlertState(alerts),
    imports.status === "ready" ? imports.data : [],
  );
  const errors: ActivitySourceError[] = [];
  if (alerts.status === "error")
    errors.push({ kind: "alert", ...activityFailure(alerts.error, alerts.reload) });
  else if (alerts.status === "ready" && alerts.refreshError !== null)
    errors.push({
      kind: "alert",
      label: "The status of moderation alerts",
      ...activityFailure(alerts.refreshError, alerts.reload),
    });
  if (imports.status === "error")
    errors.push({ kind: "import", ...activityFailure(imports.error, imports.reload) });
  if (webhooks.status === "error")
    errors.push({ kind: "webhook", ...activityFailure(webhooks.error, webhooks.reload) });
  if (syndication.status === "error")
    errors.push({
      kind: "syndication",
      ...activityFailure(syndication.error, syndication.reload),
    });
  const loading = [alerts, imports, webhooks, syndication].some(
    (source) => source.status === "loading",
  );

  return (
    <Page wide>
      <PageHeader title="Activity log" />
      <ActivityLog
        subject={subject}
        inspect={(id) =>
          navigate("reviews", { tab: "queue", target: { kind: "review", id, query: "" } })
        }
        entries={entries}
        filter={filter}
        onFilter={setFilter}
        errors={errors}
        loading={loading}
      />
    </Page>
  );
}
