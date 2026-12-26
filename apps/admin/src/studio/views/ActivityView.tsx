import { Badge, Button } from "@archwayai/ui";
import { BellRing, FileText, Send, Webhook, type LucideIcon } from "lucide-react";
import { useState } from "react";
import type { ImportHistoryEntry } from "../../../../../src/service/importers.ts";
import type {
  AdminModerationAlert,
  AdminOutboundWebhookDelivery,
  AdminSyndicationDelivery,
} from "../../client.ts";
import { describeError, type ErrorCopy, useResource, useStudio } from "../runtime.tsx";
import { Empty, Mono, Page, PageHeader, TechnicalDetails, useStoreTime } from "../ui.tsx";
import { syndicationStatusBadge } from "./syndication-status.ts";
import { describeImport } from "./importing/ImportResult.tsx";
import { joinImportParts } from "./importing/parts.ts";
import { moderationAlertsKey } from "./reviews/QueueTab.tsx";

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
      readonly batch: ImportHistoryEntry;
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
    { id: "alert", label: "Moderation alerts" },
    { id: "webhook", label: "Webhook deliveries" },
    { id: "syndication", label: "Syndication deliveries" },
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
  imports: readonly ImportHistoryEntry[] = [],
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

function topicLabel(topic: string): string {
  const text = topic.replace(/[._]+/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface EntryCopy {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly tone: "ok" | "warn" | "err" | "neutral";
  readonly status: string;
  readonly detail?: string;
}

const IMPORT_VENDORS: Readonly<Record<ImportHistoryEntry["source"], string>> = {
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

function describeImportEntry(batch: ImportHistoryEntry): EntryCopy {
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
    title: created > 0 ? title : `${title} from ${vendor}`,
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
  return { ...entry, detail: `${rows}${summary}`, tone: "ok", status: "Done" };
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
    if (status === "delivered")
      return {
        icon: Webhook,
        title: `Webhook delivered for ${topicLabel(topic)}`,
        tone: "ok",
        status: "Delivered",
      };
    if (status === "dead_letter")
      return {
        icon: Webhook,
        title: `Webhook failed for ${topicLabel(topic)}`,
        tone: "err",
        status: "Failed",
      };
    return {
      icon: Webhook,
      title: `Webhook queued for ${topicLabel(topic)}`,
      tone: "neutral",
      status: "Queued",
    };
  }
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
      <TechnicalDetails>
        <p className="text-xs text-ds-muted">Batch ID</p>
        <Mono>{entry.batch.batchId}</Mono>
      </TechnicalDetails>
    );
  if (entry.kind === "alert")
    return (
      <TechnicalDetails>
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
      </TechnicalDetails>
    );
  if (entry.kind === "webhook")
    return (
      <TechnicalDetails>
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
        {entry.delivery.lastError ? <Mono>{entry.delivery.lastError}</Mono> : null}
      </TechnicalDetails>
    );
  return (
    <TechnicalDetails>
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
      {entry.delivery.lastError ? <Mono>{entry.delivery.lastError}</Mono> : null}
    </TechnicalDetails>
  );
}

export function ActivityEntryRow(props: { readonly entry: ActivityEntry }) {
  const formatTime = useStoreTime();
  const copy = describeActivityEntry(props.entry);
  const Icon = copy.icon;
  return (
    <li
      className="flex min-w-0 gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3"
      data-activity-kind={props.entry.kind}
    >
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ds-muted" />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{copy.title}</p>
          <Badge tone={copy.tone}>{copy.status}</Badge>
        </div>
        {copy.detail ? <p className="text-sm text-ds-muted">{copy.detail}</p> : null}
        <p className="text-xs text-ds-muted">{formatTime(props.entry.at)}</p>
        <EntryTechnicalDetails entry={props.entry} />
      </div>
    </li>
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
  alert: "Moderation alerts",
  webhook: "Webhook deliveries",
  syndication: "Syndication deliveries",
};

export function ActivityLog(props: {
  readonly entries: readonly ActivityEntry[];
  readonly filter: ActivityFilter;
  readonly onFilter: (filter: ActivityFilter) => void;
  readonly errors?: readonly ActivitySourceError[];
  readonly loading?: boolean;
}) {
  const errors = props.errors ?? [];
  const visible = filterActivityEntries(props.entries, props.filter);
  const blocked = errors.some((error) => props.filter === "all" || error.kind === props.filter);
  return (
    <div className="min-w-0 space-y-4">
      <div role="group" aria-label="Filter activity" className="flex min-w-0 flex-wrap gap-2">
        {ACTIVITY_FILTERS.map((option) => (
          <Button
            key={option.id}
            size="sm"
            variant={props.filter === option.id ? "primary" : "secondary"}
            aria-pressed={props.filter === option.id}
            data-filter={option.id}
            onClick={() => props.onFilter(option.id)}
          >
            {option.label}
          </Button>
        ))}
      </div>
      {errors.map((error) => (
        <div
          key={error.kind}
          role="alert"
          className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
        >
          <p className="font-medium">
            Couldn't load {error.label ?? SOURCE_LABELS[error.kind].toLowerCase()}.
          </p>
          <p className="text-ds-muted">{error.copy.description}</p>
          {error.onRetry ? (
            <Button className="mt-2" size="sm" variant="secondary" onClick={error.onRetry}>
              Try again
            </Button>
          ) : null}
        </div>
      ))}
      {props.loading ? (
        <p role="status" className="text-sm text-ds-muted">
          Loading activity…
        </p>
      ) : null}
      {visible.length > 0 ? (
        <ul className="space-y-2">
          {visible.map((entry) => (
            <ActivityEntryRow key={`${entry.kind}:${entry.id}`} entry={entry} />
          ))}
        </ul>
      ) : props.loading || blocked ? null : (
        <Empty title={activityEmptyCopy(props.filter)} />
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

export function ActivityView() {
  const { client } = useStudio();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const alerts = useResource(ACTIVITY_RESOURCE_KEYS.alerts, () =>
    client.getModerationAlerts({ activeOnly: false }),
  );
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
    errors.push({ kind: "alert", copy: describeError(alerts.error), onRetry: alerts.reload });
  else if (alerts.status === "ready" && alerts.refreshError !== null)
    errors.push({
      kind: "alert",
      label: "the status of moderation alerts",
      copy: describeError(alerts.refreshError),
      onRetry: alerts.reload,
    });
  if (imports.status === "error")
    errors.push({ kind: "import", copy: describeError(imports.error), onRetry: imports.reload });
  if (webhooks.status === "error")
    errors.push({ kind: "webhook", copy: describeError(webhooks.error), onRetry: webhooks.reload });
  if (syndication.status === "error")
    errors.push({
      kind: "syndication",
      copy: describeError(syndication.error),
      onRetry: syndication.reload,
    });
  const loading = [alerts, imports, webhooks, syndication].some(
    (source) => source.status === "loading",
  );

  return (
    <Page>
      <PageHeader
        title="Activity log"
        description="Recent imports, moderation alerts, webhooks, and syndication deliveries."
      />
      <ActivityLog
        entries={entries}
        filter={filter}
        onFilter={setFilter}
        errors={errors}
        loading={loading}
      />
    </Page>
  );
}
