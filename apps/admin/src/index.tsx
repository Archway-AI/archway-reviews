import { fromHundredths } from "./hundredths.ts";
import { variantName } from "./studio/views/cro/model.ts";
import { MetricStrip, Disclosure } from "@archwayai/ui";
import {
  ArchwayAppShell,
  ArchwayMark,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  EmptyState,
  CardTitle,
  Checkbox,
  Label,
  Separator,
  type ArchwayShellNavItem,
} from "@archwayai/ui";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { formatMoney } from "./studio/money.ts";
import type { CheckoutLiftReport } from "../../../src/domain/cro-stats.ts";
import type { ModerationAlertKind } from "../../../src/domain/moderation-alerts.ts";
import type { ProductGroupScope } from "../../../src/domain/product-groups.ts";
import { REJECTION_REASONS } from "../../../src/domain/reasons.ts";
import {
  lintMerchantReply,
  type ReplyLintResult,
  type ReplyLintRule,
} from "../../../src/domain/reply-lint.ts";
import type { RequestExitReason, RequestState } from "../../../src/domain/request.ts";
import type { ProfileChange } from "../../../src/domain/reviews-profile.ts";
import {
  SYNDICATION_CHANNELS,
  type SyndicationChannel,
} from "../../../src/domain/syndication-feed.ts";
import type { ModerationItem } from "../../../src/domain/views.ts";
import type { ImportReport } from "../../../src/service/importers.ts";
import type {
  AdminImportFormat,
  AdminQaQuestion,
  AdminAiSummary,
  AdminAiReplyDraft,
  AdminIncentiveProgram,
  AdminIncentiveIssuance,
  AdminOutboundWebhookEndpoint,
  AdminBillingSnapshot,
  AdminModerationAlert,
} from "./client.ts";
import type { AdminSectionId } from "./sections.ts";

export * from "./client.ts";
export { createShopifyEmbeddedAdminClient } from "./shopify-embedded.ts";
export { ADMIN_SECTION_IDS, resolveReviewsAdminSection, type AdminSectionId } from "./sections.ts";

function safeAdminPreviewUrl(url: string | undefined): string | null {
  if (!url || /[\\\p{Cc}]/u.test(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  if (/^(?:https|blob):/i.test(url) && URL.canParse(url)) return url;
  return null;
}

/**
 * FTC 16 CFR 465 Rating-Blind Moderation Queue.
 * Takes `ModerationItem[]` (which structurally omits `rating` by type) so moderators decide
 * strictly on review text, screening flags, and attached media previews against closed
 * 16 CFR 465.7(b) reasons.
 */
export function BlindModerationQueuePanel(props: {
  readonly items: readonly ModerationItem[];
  readonly onPublish?: (reviewId: string, revisionN: number) => void;
  readonly onReject?: (reviewId: string, revisionN: number, reason: string) => void;
  readonly getMediaPreviewUrl?: (reviewId: string, mediaId: string) => string | undefined;
  readonly onPreviewMedia?: (reviewId: string, mediaId: string) => void;
  readonly onRejectMedia?: (reviewId: string, mediaId: string) => void;
  readonly onRestoreMedia?: (reviewId: string, mediaId: string) => void;
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Blind Moderation Queue</CardTitle>
          </div>
          <Badge tone="accent">{props.items.length} pending</Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          FTC 16 CFR 465 rating-blind queue — ratings remain hidden until a decision is recorded.
        </CardDescription>
      </div>
      <CardContent className="space-y-4">
        {props.items.length === 0 ? (
          <p className="text-sm opacity-75">Queue clear — no pending reviews or edits.</p>
        ) : (
          props.items.map((item) => {
            const media = item.review.media ?? [];
            return (
              <div key={item.review.id} className="min-w-0 space-y-2 rounded-md border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 break-words font-medium">
                    {item.review.authorDisplayName ?? "Anonymous"} · rev {item.review.pending.n}
                  </span>
                  <Badge tone={item.review.pending.screening === "flagged" ? "warn" : "ok"}>
                    {item.review.pending.screening}
                  </Badge>
                </div>
                {item.review.pending.title ? (
                  <h4 className="break-words text-sm font-semibold">{item.review.pending.title}</h4>
                ) : null}
                <p className="break-words text-sm">{item.review.pending.body}</p>
                {item.review.pending.flags.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {item.review.pending.flags.map((f) => (
                      <Badge key={f.id} tone="warn">
                        {f.check}: {f.status}
                      </Badge>
                    ))}
                  </div>
                ) : null}
                {media.length > 0 ? (
                  <div className="flex flex-wrap items-start gap-2 pt-1">
                    {media.map((m, idx) => {
                      const previewUrl = safeAdminPreviewUrl(
                        props.getMediaPreviewUrl?.(item.review.id, m.id),
                      );
                      const label = `Attachment #${idx + 1}`;
                      return (
                        <div
                          key={m.id}
                          data-media-id={m.id}
                          className="inline-flex max-w-full flex-wrap items-center gap-2 rounded border p-2"
                        >
                          {previewUrl && m.kind === "image" ? (
                            <img
                              src={previewUrl}
                              alt={`${label} (${m.id})`}
                              loading="lazy"
                              className="h-14 w-14 rounded object-cover"
                            />
                          ) : null}
                          {previewUrl && m.kind === "video" ? (
                            <video
                              src={previewUrl}
                              controls
                              preload="metadata"
                              playsInline
                              aria-label={`${label} (${m.id})`}
                              className="h-16 w-24 rounded"
                            />
                          ) : null}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={m.status === "rejected" ? "warn" : "neutral"}>
                              {label} · {m.kind} · {m.status}
                              {m.width && m.height ? ` (${m.width}×${m.height})` : ""}
                            </Badge>
                            {props.onPreviewMedia ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => props.onPreviewMedia?.(item.review.id, m.id)}
                              >
                                Preview media
                              </Button>
                            ) : null}
                            {m.status !== "rejected" ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!props.onRejectMedia}
                                onClick={() => props.onRejectMedia?.(item.review.id, m.id)}
                              >
                                Reject media
                              </Button>
                            ) : (
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!props.onRestoreMedia}
                                onClick={() => props.onRestoreMedia?.(item.review.id, m.id)}
                              >
                                Restore media
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!props.onPublish}
                    onClick={() => props.onPublish?.(item.review.id, item.review.pending.n)}
                  >
                    Publish
                  </Button>
                  {REJECTION_REASONS.map((reason) => (
                    <Button
                      key={reason}
                      size="sm"
                      variant="secondary"
                      disabled={!props.onReject}
                      onClick={() =>
                        props.onReject?.(item.review.id, item.review.pending.n, reason)
                      }
                    >
                      Reject: {reason}
                    </Button>
                  ))}
                </div>
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

const MODERATION_ALERT_LABELS: Readonly<Record<ModerationAlertKind, string>> = {
  decision_sla: "Decision SLA",
  flagged_day_3: "Flagged · Day 3",
  flagged_day_10: "Flagged · Day 10",
};

function UtcTime({ label, at }: { readonly label: string; readonly at: Date }) {
  const iso = at.toISOString();
  return (
    <span className="whitespace-nowrap">
      {label} <time dateTime={iso}>{`${iso.slice(0, 16).replace("T", " ")} UTC`}</time>
    </span>
  );
}

/**
 * Decision SLA and day-3/day-10 flagged-review alerts (FTC 16 CFR 465.7). Takes
 * `AdminModerationAlert[]`, which carries no rating, review text, flag span or identity.
 */
export function ModerationAlertsPanel(props: {
  readonly alerts: readonly AdminModerationAlert[];
  readonly activeOnly?: boolean;
  readonly onToggleActiveOnly?: (activeOnly: boolean) => void;
  readonly onSelectReview?: (reviewId: string) => void;
}) {
  const activeOnly = props.activeOnly ?? false;
  return (
    <Card className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Moderation Alerts</CardTitle>
          </div>
          <Badge tone="accent">{props.alerts.length} alerts</Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Decision SLA breaches and reviews still flagged at day 3 or day 10 (FTC 16 CFR 465 blind).
        </CardDescription>
        {props.onToggleActiveOnly ? (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Alert history filter">
            {[
              { value: true, label: "Active only" },
              { value: false, label: "All history" },
            ].map((option) => (
              <Button
                key={option.label}
                size="sm"
                variant={activeOnly === option.value ? "primary" : "secondary"}
                aria-pressed={activeOnly === option.value}
                onClick={() => props.onToggleActiveOnly?.(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      <CardContent className="space-y-3">
        {props.alerts.length === 0 ? (
          <p className="text-sm opacity-75">
            {activeOnly
              ? "No active SLA or flagged-review alerts."
              : "No SLA or flagged-review alerts recorded."}
          </p>
        ) : (
          props.alerts.map((alert) => (
            <article
              key={alert.id}
              data-alert-kind={alert.kind}
              className="min-w-0 space-y-2 rounded-md border p-4 text-sm"
            >
              <div className="flex flex-wrap items-center gap-1">
                <Badge tone="warn">{MODERATION_ALERT_LABELS[alert.kind]}</Badge>
                <Badge tone={alert.screening === "flagged" ? "warn" : "neutral"}>
                  {alert.screening}
                </Badge>
                {alert.flagChecks.map((check) => (
                  <Badge key={check} tone="neutral" data-flag-check={check}>
                    {check}
                  </Badge>
                ))}
              </div>
              <p className="min-w-0">
                Review <span className="font-mono break-all">{alert.reviewId}</span> · rev{" "}
                {alert.revisionN}
                {alert.productId ? (
                  <>
                    {" "}
                    · Product <span className="font-mono break-all">{alert.productId}</span>
                  </>
                ) : null}
              </p>
              <p className="tabular-nums">
                SLA {alert.decisionSlaHours}h · deadline {alert.deadlineDays}d
              </p>
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums opacity-75">
                <UtcTime label="Due" at={alert.dueAt} />
                <UtcTime label="Deadline" at={alert.deadlineAt} />
                <UtcTime label="Triggered" at={alert.triggeredAt} />
              </p>
              {props.onSelectReview ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => props.onSelectReview?.(alert.reviewId)}
                >
                  Inspect review
                </Button>
              ) : null}
            </article>
          ))
        )}
      </CardContent>
    </Card>
  );
}

/** Review Request Health Card showing counts by state and exit reason (DESIGN-reviews.md §4.4). */
const REQUEST_STATE_WORDS: Readonly<Record<RequestState, string>> = {
  waiting_for_trigger: "Waiting to be scheduled",
  scheduled: "Scheduled",
  sent: "Sent",
  submitted: "Led to a review",
  bounced: "Not delivered",
  complained: "Marked as spam",
  not_requested: "Not sent",
};

const EXIT_REASON_WORDS: Readonly<Record<RequestExitReason, string>> = {
  no_consent: "No consent",
  suppressed: "Opted out or blocked",
  recent_request: "Asked recently",
  already_reviewed: "Already reviewed",
  no_email: "No email address",
  product_excluded: "Product left out",
  no_engagement: "Review form not opened",
  order_cancelled: "Order canceled",
  test_order: "Test order",
  paused: "Sending on hold",
  send_failed: "Sending failed",
};

/** In the order of `words`. A name that this page does not know yet comes last, as it is. */
function inWords(
  counts: Readonly<Record<string, number>>,
  words: Readonly<Record<string, string>>,
) {
  const known = Object.keys(words).filter((name) => name in counts);
  const unknown = Object.keys(counts).filter((name) => !(name in words));
  return [...known, ...unknown].map((name) => ({
    name,
    label: words[name] ?? name,
    count: counts[name]!,
  }));
}

type RequestHealthCounts = {
  readonly byState: Readonly<Record<string, number>>;
  readonly byExitReason: Readonly<Record<string, number>>;
};
const primary = ["sent", "submitted", "not_requested"] as const;

export function RequestHealthDetails(props: RequestHealthCounts) {
  const others = inWords(props.byState, REQUEST_STATE_WORDS).filter(
    (row) => !primary.some((name) => row.name === name),
  );
  const exits = inWords(props.byExitReason, EXIT_REASON_WORDS);
  return (
    <dl className="mt-3 grid min-w-0 gap-2 text-sm [overflow-wrap:anywhere]">
      {[...others, ...exits].map(({ name, label, count }) => (
        <div className="flex justify-between gap-3" key={name}>
          <dt className="min-w-0">{label}</dt>
          <dd>{count.toLocaleString("en-US")}</dd>
        </div>
      ))}
    </dl>
  );
}

export function RequestHealthCard(props: {
  readonly summaryOnly?: boolean;
  readonly recent?: { sent: number; reviewed: number } | null;
  readonly byState: Readonly<Record<string, number>>;
  readonly byExitReason: Readonly<Record<string, number>>;
}) {
  const states = inWords(props.byState, REQUEST_STATE_WORDS);
  const exits = inWords(props.byExitReason, EXIT_REASON_WORDS);

  const top = exits.toSorted((a, b) => b.count - a.count)[0];

  const others = states.filter((row) => !primary.some((name) => row.name === name));
  if (!states.length && !exits.length && !props.recent?.sent)
    return (
      <p className="text-sm text-ds-muted">
        No requests yet. They show up here once an order is fulfilled or delivered.
      </p>
    );
  return (
    <div className="space-y-2">
      <MetricStrip
        label="Store requests and reminders"
        className="sm:grid-cols-3"
        items={primary.map((name) => {
          const { recent } = props;
          if (recent !== undefined && name !== "not_requested") {
            if (name === "sent")
              return { label: "Sent, 30 days", value: recent?.sent.toLocaleString("en-US") ?? "—" };
            return {
              label: REQUEST_STATE_WORDS[name],
              value: recent?.reviewed.toLocaleString("en-US") ?? "—",
              caption: recent?.sent
                ? ((100 * recent.reviewed) / recent.sent).toFixed(1) + "%"
                : "—",
            };
          }
          return {
            label: REQUEST_STATE_WORDS[name],
            value: (props.byState[name] ?? 0).toLocaleString("en-US"),
            ...(name === "not_requested" && top?.count
              ? { caption: "Most common reason · " + top.label }
              : name === "sent"
                ? { caption: "Current status, including reminders" }
                : {}),
          };
        })}
      />
      {!props.summaryOnly &&
      (others.some((row) => row.count > 0) || exits.some((row) => row.count > 0)) ? (
        <details>
          <summary className="cursor-pointer text-sm text-ds-muted">Request details</summary>
          <RequestHealthDetails {...props} />
        </details>
      ) : null}
    </div>
  );
}

function fmtPct(value: number | null): string {
  if (value === null) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(1)}%`;
}

/** Checkout CRO Experiments & Server-Truthful Lift Dashboard (Unit R3). */
export function CheckoutCroLiftDashboard(props: {
  readonly name?: string;
  readonly report: CheckoutLiftReport;
  readonly onRefreshRollups?: () => void;
}) {
  const { currencyCode } = props.report;
  const money = (value: number | null) =>
    currencyCode && value !== null ? formatMoney(value, currencyCode) : "—";
  const control = props.report.variants.find(
    (v) => v.variantKey === props.report.controlVariantKey,
  );
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle className="break-words">
              Checkout results{" "}
              <span aria-hidden="true" className="mx-1">
                ·
              </span>{" "}
              {props.name ?? variantName(props.report.experimentId)}
            </CardTitle>
            <CardDescription className="[overflow-wrap:anywhere]">
              Completion counts each cart once. Average order value counts each order.
              {currencyCode
                ? ` Amounts in ${currencyCode}.`
                : currencyCode === null
                  ? " Revenue is hidden because the order amounts cannot be compared in a single currency."
                  : props.report.variants.every((v) => v.orders === 0)
                    ? " No orders yet. Waiting for the first order."
                    : " Revenue needs orders with a confirmed currency."}
            </CardDescription>
          </div>
          {props.onRefreshRollups ? (
            <Button size="sm" variant="secondary" onClick={props.onRefreshRollups}>
              Check latest results
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription className="[overflow-wrap:anywhere]">
          Based on recorded orders · Control:{" "}
          {variantName(props.report.controlVariantKey ?? "none")}
        </CardDescription>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full whitespace-nowrap text-left text-sm tabular-nums [overflow-wrap:normal]">
          <thead className="text-xs text-ds-dim [&_th]:font-normal">
            <tr className="border-b">
              <th className="px-2 py-2">Variant</th>
              <th className="px-2 py-2" title="Checkout sessions">
                Sessions
              </th>
              <th className="px-2 py-2">Orders</th>
              <th className="px-2 py-2">Orders per 100 sessions</th>
              <th className="px-2 py-2">Revenue per session</th>
              <th className="px-2 py-2">Average order</th>
              <th className="px-2 py-2">Lift vs Control</th>
              <th className="px-2 py-2">Significance</th>
            </tr>
          </thead>
          <tbody>
            {props.report.variants.map((v) => (
              <tr key={v.variantKey} className="border-b last:border-0">
                <td className="px-2 py-2 font-medium">{variantName(v.variantKey)}</td>
                <td className="px-2 py-2">{v.sessions.toLocaleString("en-US")}</td>
                <td className="px-2 py-2">{v.orders.toLocaleString("en-US")}</td>
                <td className="px-2 py-2">
                  {v.sessions ? `${(v.completionRate * 100).toFixed(1)}%` : "—"}
                </td>
                <td className="px-2 py-2">{v.sessions ? money(v.revenuePerSessionCents) : "—"}</td>
                <td className="px-2 py-2">{v.orders ? money(v.aovCents) : "—"}</td>
                <td className="px-2 py-2">
                  {v === control
                    ? "Baseline"
                    : v.sessions && control?.sessions && v.liftVsControl
                      ? `${fmtPct(v.liftVsControl.completionRateRelative)} order rate` +
                        (currencyCode
                          ? ` · ${fmtPct(v.liftVsControl.rpsRelative)} revenue per session`
                          : "")
                      : "—"}
                </td>
                <td className="px-2 py-2">
                  {v === control ? (
                    <Badge tone="neutral">Control</Badge>
                  ) : v.sessions && control?.sessions && v.liftVsControl ? (
                    <Badge tone={v.liftVsControl.isStatisticallySignificant ? "ok" : "neutral"}>
                      {v.liftVsControl.isStatisticallySignificant
                        ? `Significant (P=${(v.liftVsControl.bayesianProbToBeatControl * 100).toFixed(1)}%)`
                        : `Collecting (P=${(v.liftVsControl.bayesianProbToBeatControl * 100).toFixed(1)}%)`}
                    </Badge>
                  ) : (
                    "—"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Disclosure className="text-xs text-ds-muted" summary="For developers">
        orders/create · {props.report.experimentId} ·{" "}
        {props.report.variants.map((v) => v.variantKey).join(", ")}
      </Disclosure>{" "}
    </Card>
  );
}

/** Operator-facing labels for every supported vendor import format (R4 + R6). */
export const IMPORT_FORMAT_OPTIONS: readonly {
  readonly format: AdminImportFormat;
  readonly vendor: string;
  readonly label: string;
}[] = [
  { format: "judgeme", vendor: "Judge.me", label: "Judge.me CSV" },
  { format: "okendo", vendor: "Okendo", label: "Okendo CSV" },
  { format: "trustpilot", vendor: "Trustpilot", label: "Trustpilot CSV" },
  { format: "powerreviews_csv", vendor: "PowerReviews", label: "PowerReviews CSV" },
  { format: "powerreviews_xml", vendor: "PowerReviews", label: "PowerReviews XML" },
  { format: "yotpo", vendor: "Yotpo", label: "Yotpo CSV" },
  { format: "loox", vendor: "Loox", label: "Loox CSV" },
  { format: "junip", vendor: "Junip", label: "Junip CSV" },
  { format: "klaviyo", vendor: "Klaviyo", label: "Klaviyo CSV" },
  { format: "reviewsio", vendor: "REVIEWS.io", label: "REVIEWS.io CSV" },
];

export function ImportFormatPicker(props: {
  readonly selected?: AdminImportFormat;
  readonly onSelect?: (format: AdminImportFormat) => void;
}) {
  return (
    <div className="space-y-2" role="group" aria-label="Import format">
      <h4 className="text-xs font-semibold uppercase opacity-75">Supported formats</h4>
      <div className="flex flex-wrap gap-2">
        {IMPORT_FORMAT_OPTIONS.map((opt) => (
          <Button
            key={opt.format}
            size="sm"
            variant={props.selected === opt.format ? "primary" : "secondary"}
            aria-pressed={props.selected === opt.format}
            data-format={opt.format}
            onClick={() => props.onSelect?.(opt.format)}
          >
            {opt.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function ImporterReportPanel(props: {
  readonly report: ImportReport;
  readonly selectedFormat?: AdminImportFormat;
  readonly onSelectFormat?: (format: AdminImportFormat) => void;
}) {
  const { counts } = props.report;
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Import Batch · {props.report.source}</CardTitle>
          </div>
          <Badge tone="ok">{counts.created} created</Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Idempotent derived-key import with erasure tombstone &amp; SSRF media guards.
        </CardDescription>
      </div>
      <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-4 text-sm tabular-nums">
        <div>Total rows: {counts.total}</div>
        <div>Published: {counts.publishedOnImport}</div>
        <div>Queued blind: {counts.queuedForModeration}</div>
        <div>Merged: {counts.merged}</div>
        <div>Remoderation: {counts.remoderationOpened}</div>
        <div>Tombstone skipped: {counts.tombstoneSkipped}</div>
        <div>Unmapped: {counts.unmapped}</div>
        <div>Rejected SSRF URLs: {props.report.rejectedMediaUrls.length}</div>
      </CardContent>
      <CardFooter>
        <ImportFormatPicker
          {...(props.selectedFormat ? { selected: props.selectedFormat } : {})}
          {...(props.onSelectFormat ? { onSelect: props.onSelectFormat } : {})}
        />
      </CardFooter>
    </Card>
  );
}

/** Config-as-Code `reviews-profile.json` Diff & Governed Apply Panel (Unit R1/R5). */
export function ProfileConfigDiffPanel(props: {
  readonly baseVersion: number;
  readonly planHash: string;
  readonly changes: readonly ProfileChange[];
  readonly onApply?: () => void;
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Config-as-Code · reviews-profile.json</CardTitle>
          </div>
          <Badge tone={props.changes.length > 0 ? "accent" : "ok"}>
            {props.changes.length} changes
          </Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Base version v{props.baseVersion} · Plan hash{" "}
          <span className="font-mono break-all">{props.planHash.slice(0, 12)}</span>
        </CardDescription>
      </div>
      <CardContent className="space-y-2">
        {props.changes.length === 0 ? (
          <p className="text-sm opacity-75">No drift — live configuration matches profile.</p>
        ) : (
          props.changes.map((c) => (
            <div key={c.path} className="min-w-0 rounded border p-2 text-xs break-all">
              <strong>{c.op.toUpperCase()}</strong> {c.path}: {JSON.stringify(c.before)} -&gt;{" "}
              {JSON.stringify(c.after)}
            </div>
          ))
        )}
      </CardContent>
      <CardFooter>
        <Button
          variant="primary"
          size="sm"
          disabled={props.changes.length === 0 || !props.onApply}
          onClick={props.onApply}
        >
          Approve &amp; Apply Profile
        </Button>
      </CardFooter>
    </Card>
  );
}

const REPLY_LINT_LABELS: Readonly<Record<ReplyLintRule, string>> = {
  legal_threat: "Legal threat",
  public_accusation: "Public accusation",
  conditional_incentive: "Coercion / refund-for-removal",
};

function ReplyLintFindings({ lint }: { readonly lint: ReplyLintResult }) {
  if (!lint.hits.length) return null;
  return (
    <div className="flex flex-wrap gap-1" role="alert" aria-label="FTC reply lint findings">
      {lint.hits.map((hit) => (
        <Badge key={hit.rule} tone="warn" data-lint-rule={hit.rule}>
          FTC 465.7(a) · {REPLY_LINT_LABELS[hit.rule]}: “{hit.match}”
        </Badge>
      ))}
    </div>
  );
}

export interface ReplyDraft {
  readonly body: string;
  readonly shownOnSite: boolean;
  readonly emailed: boolean;
}

/**
 * Merchant reply composer with a live FTC 16 CFR 465.7(a) lint (`lintMerchantReply`).
 * Two independent flags: `shownOnSite` (public reply) and `emailed` (private buyer email,
 * immutable once sent). Submission stays disabled while the lint blocks the draft.
 */
export function ReplyComposerPanel(props: {
  readonly reviewId: string;
  readonly reviewExcerpt?: string;
  readonly initialBody?: string;
  readonly initialShownOnSite?: boolean;
  readonly initialEmailed?: boolean;
  readonly submitting?: boolean;
  readonly onSubmit?: (reviewId: string, draft: ReplyDraft) => void;
}) {
  const [body, setBody] = useState(props.initialBody ?? "");
  const [shownOnSite, setShownOnSite] = useState(props.initialShownOnSite ?? true);
  const [emailed, setEmailed] = useState(props.initialEmailed ?? false);
  const ids = useId();
  const lint = lintMerchantReply(body);
  const empty = body.trim().length === 0;
  const noChannel = !shownOnSite && !emailed;
  const blocked = !lint.clean || empty || noChannel || props.submitting === true;

  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Reply Composer</CardTitle>
          </div>
          <Badge tone={lint.clean ? "ok" : "err"}>
            {lint.clean ? "Lint clean" : `${lint.hits.length} FTC finding(s)`}
          </Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          FTC 16 CFR 465.7(a) lint runs on every draft — no coercion, refund-for-removal offers, or
          legal threats.
        </CardDescription>
      </div>
      <CardContent className="space-y-3">
        {props.reviewExcerpt ? (
          <blockquote className="min-w-0 rounded-md border p-2 text-sm opacity-80 [overflow-wrap:anywhere]">
            {props.reviewExcerpt}
          </blockquote>
        ) : null}
        <Label htmlFor={`${ids}-body`}>Reply</Label>
        <textarea
          id={`${ids}-body`}
          className="w-full rounded-md border p-2 text-sm"
          rows={4}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <ReplyLintFindings lint={lint} />
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${ids}-shown`}
              checked={shownOnSite}
              onCheckedChange={(v) => setShownOnSite(v === true)}
            />
            <Label htmlFor={`${ids}-shown`}>Show publicly on site</Label>
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id={`${ids}-emailed`}
              checked={emailed}
              onCheckedChange={(v) => setEmailed(v === true)}
            />
            <Label htmlFor={`${ids}-emailed`}>Email privately to buyer</Label>
          </div>
        </div>
        {emailed ? (
          <p className="text-xs font-medium" role="note">
            <Badge tone="warn">Immutable once emailed</Badge> The buyer email cannot be edited or
            recalled after sending.
          </p>
        ) : null}
        {noChannel ? (
          <p className="text-xs opacity-75">Choose public, emailed, or both before sending.</p>
        ) : null}
      </CardContent>
      <CardFooter>
        <Button
          size="sm"
          variant="primary"
          disabled={blocked}
          onClick={() => props.onSubmit?.(props.reviewId, { body, shownOnSite, emailed })}
        >
          Send Reply
        </Button>
      </CardFooter>
    </Card>
  );
}

const GROUP_SCOPE_LABELS: Readonly<Record<ProductGroupScope, string>> = {
  sku_family: "SKU family",
  bundle: "Bundle",
  regional_store: "Regional store",
  sister_storefront: "Sister storefront",
};

export interface ProductGroupSummary {
  readonly groupKey: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
  readonly productIds: readonly string[];
  /** Number of cross-store share grants that flow this group into other storefronts. */
  readonly shareCount?: number;
}

/** SKU-family, bundle, regional-store & sister-storefront review sharing groups (R6). */
export function ProductGroupsPanel(props: {
  readonly groups: readonly ProductGroupSummary[];
  readonly onCreateGroup?: () => void;
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Product Review Groups</CardTitle>
          </div>
          {props.onCreateGroup ? (
            <Button size="sm" variant="secondary" onClick={props.onCreateGroup}>
              New Group
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Share published reviews across SKU families, bundles, and sister storefronts. Every rating
          from 1 to 5 flows into the rollup.
        </CardDescription>
      </div>
      <CardContent className="space-y-2">
        {props.groups.length === 0 ? (
          <p className="text-sm opacity-75">No product groups yet.</p>
        ) : (
          props.groups.map((g) => (
            <div
              key={g.groupKey}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            >
              <div className="min-w-0">
                <div className="break-words font-medium">{g.title}</div>
                <div className="text-xs font-mono break-all opacity-75">{g.groupKey}</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="accent" data-scope={g.scope}>
                  {GROUP_SCOPE_LABELS[g.scope]}
                </Badge>
                <Badge tone="neutral">{g.productIds.length} products</Badge>
                <Badge tone={(g.shareCount ?? 0) > 0 ? "ok" : "neutral"}>
                  {g.shareCount ?? "—"} cross-store shares
                </Badge>
              </div>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}

const SYNDICATION_CHANNEL_LABELS: Readonly<Record<SyndicationChannel, string>> = {
  google_v2_4: "Google Product Reviews v2.4",
  meta_commerce: "Meta Commerce",
  tiktok_shop: "TikTok Shop",
  retail_syndication: "Retail Syndication",
};

export interface SyndicationFeedStatus {
  readonly lastExportCount?: number;
  readonly lastExportedAt?: string;
}

/**
 * Multi-channel syndication feeds (R6). Shows export status and token rotation only; stored
 * token hashes are never accepted as props, so they can never render.
 */
export function SyndicationFeedsPanel(props: {
  readonly status?: Readonly<Partial<Record<SyndicationChannel, SyndicationFeedStatus>>>;
  readonly onRotateToken?: (channel: SyndicationChannel) => void;
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <CardTitle>Syndication Feeds</CardTitle>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Low-star reviews are never dropped from any channel (16 CFR 465). After you rotate a
          token, the previous link keeps working for 7 days while you update your channel, then
          expires automatically.
        </CardDescription>
      </div>
      <CardContent className="space-y-2">
        {SYNDICATION_CHANNELS.map((channel) => {
          const s = props.status?.[channel];
          return (
            <div
              key={channel}
              data-channel={channel}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
            >
              <div className="min-w-0">
                <div className="font-medium">{SYNDICATION_CHANNEL_LABELS[channel]}</div>
                <div className="text-xs font-mono break-all opacity-75">{channel}</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {s?.lastExportCount !== undefined ? (
                  <Badge tone="neutral">
                    {s.lastExportCount.toLocaleString("en-US")} reviews exported
                  </Badge>
                ) : (
                  <Badge tone="neutral">— reviews exported</Badge>
                )}
                {s?.lastExportedAt ? (
                  <time className="text-xs opacity-75" dateTime={s.lastExportedAt}>
                    {s.lastExportedAt}
                  </time>
                ) : null}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => props.onRotateToken?.(channel)}
                >
                  Rotate Feed Token
                </Button>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

interface QaModerationProps {
  readonly questions: readonly AdminQaQuestion[];
  readonly initialAnswers?: Readonly<Record<string, string>>;
  readonly onModerate?: (questionId: string, state: "published" | "hidden") => void;
  readonly onAnswer?: (questionId: string, input: { body: string }) => void;
}

function MerchantAnswerComposer(props: {
  readonly questionId: string;
  readonly initialBody: string;
  readonly onAnswer: QaModerationProps["onAnswer"];
}) {
  const id = useId();
  const [body, setBody] = useState(props.initialBody);
  const lint = lintMerchantReply(body);
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Merchant answer</Label>
      <textarea
        id={id}
        className="w-full rounded-md border p-2 text-sm"
        rows={3}
        maxLength={2000}
        value={body}
        onChange={(event) => setBody(event.target.value)}
      />
      <ReplyLintFindings lint={lint} />
      <Button
        size="sm"
        variant="primary"
        disabled={!props.onAnswer || !lint.clean || body.trim().length < 2 || body.length > 2000}
        onClick={() => props.onAnswer?.(props.questionId, { body: body.trim() })}
      >
        Post Answer
      </Button>
    </div>
  );
}

export function QaModerationPanel(props: QaModerationProps) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <CardTitle>Product Q&amp;A</CardTitle>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Moderate questions without ratings. Publish a question before posting a public answer.
        </CardDescription>
      </div>
      <CardContent className="space-y-4">
        {!props.questions.length ? (
          <p className="text-sm opacity-75">No questions in this queue.</p>
        ) : null}
        {props.questions.map((q) => (
          <article key={q.id} className="min-w-0 space-y-3 rounded-md border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words font-medium">
                {q.authorDisplayName ?? "Anonymous"}
              </span>
              <Badge
                tone={q.state === "pending" ? "warn" : q.state === "published" ? "ok" : "neutral"}
              >
                {q.state}
              </Badge>
            </div>
            <p className="text-xs">
              Product <span className="font-mono break-all">{q.productId}</span>
            </p>
            <p className="break-words text-sm">{q.body}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={!props.onModerate || q.state === "published"}
                onClick={() => props.onModerate?.(q.id, "published")}
              >
                Publish
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!props.onModerate || q.state === "hidden"}
                onClick={() => props.onModerate?.(q.id, "hidden")}
              >
                Hide
              </Button>
            </div>
            {q.state === "published" ? (
              <MerchantAnswerComposer
                questionId={q.id}
                initialBody={props.initialAnswers?.[q.id] ?? ""}
                onAnswer={props.onAnswer}
              />
            ) : null}
          </article>
        ))}
      </CardContent>
    </Card>
  );
}

export function AiGovernancePanel({
  summary,
  draft,
  onRegenerate,
  onUseDraft,
}: {
  readonly summary?: AdminAiSummary | null;
  readonly draft?: AdminAiReplyDraft | null;
  readonly onRegenerate?: (productId: string) => void;
  readonly onUseDraft?: (draft: AdminAiReplyDraft) => void;
}) {
  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-2 [overflow-wrap:anywhere]">
      <Card className="min-w-0 [overflow-wrap:anywhere]">
        <CardHeader>
          <CardTitle>AI Review Summary</CardTitle>
        </CardHeader>
        <div className="px-4 pt-3 space-y-2">
          {summary ? (
            <CardDescription className="tabular-nums">
              <span className="font-mono break-all">{summary.productId}</span> ·{" "}
              {summary.sourceReviewCount} reviews · {summary.minRatingSeen}–{summary.maxRatingSeen}★
            </CardDescription>
          ) : null}
        </div>
        {summary ? (
          <>
            <CardContent className="space-y-3 text-sm">
              <p className="[overflow-wrap:anywhere]">{summary.summaryText}</p>
              {(["positiveThemes", "criticalThemes"] as const).map((key) => (
                <div key={key} className="space-y-1">
                  <h4 className="font-semibold">
                    {key === "positiveThemes" ? "Positive themes" : "Critical themes"}
                  </h4>
                  <div className="flex flex-wrap gap-1">
                    {summary[key].length
                      ? summary[key].map((theme, index) => (
                          <Badge
                            key={index}
                            tone={key === "positiveThemes" ? "ok" : "warn"}
                            className="min-w-0 max-w-full [overflow-wrap:anywhere]"
                          >
                            {theme}
                          </Badge>
                        ))
                      : "—"}
                  </div>
                </div>
              ))}
            </CardContent>
            <CardFooter>
              <Button
                size="sm"
                variant="secondary"
                disabled={!onRegenerate}
                onClick={() => onRegenerate?.(summary.productId)}
              >
                Regenerate Summary
              </Button>
            </CardFooter>
          </>
        ) : (
          <CardContent>—</CardContent>
        )}
      </Card>
      <Card className="min-w-0 [overflow-wrap:anywhere]">
        <CardHeader>
          <CardTitle>AI Draft Reply</CardTitle>
        </CardHeader>
        <div className="px-4 pt-3 space-y-2">
          <CardDescription>Human approval required — never auto-posted or emailed</CardDescription>
        </div>
        {draft ? (
          <>
            <CardContent className="space-y-3 text-sm">
              <p className="whitespace-pre-wrap break-words">{draft.draftBody}</p>
              <Badge tone={draft.lint.clean ? "ok" : "err"}>
                {draft.lint.clean ? "Lint clean" : "FTC lint blocked"}
              </Badge>
              <ReplyLintFindings lint={draft.lint} />
            </CardContent>
            <CardFooter>
              <Button
                size="sm"
                variant="primary"
                disabled={!onUseDraft || !draft.lint.clean}
                onClick={() => onUseDraft?.(draft)}
              >
                Use Draft in Composer
              </Button>
            </CardFooter>
          </>
        ) : (
          <CardContent>—</CardContent>
        )}
      </Card>
    </div>
  );
}

function rewardLabel(
  reward: Pick<AdminIncentiveProgram, "rewardType" | "rewardValue" | "currencyCode">,
) {
  switch (reward.rewardType) {
    case "percentage_off":
      return `${reward.rewardValue}% off`;
    case "fixed_amount_off":
      return `${reward.currencyCode} ${fromHundredths(reward.rewardValue).toFixed(2)} off`;
    case "free_shipping":
      return "Free shipping";
    case "loyalty_points":
      return `${reward.rewardValue.toLocaleString("en-US")} ${reward.rewardValue === 1 ? "point" : "points"}`;
  }
}

export function IncentivesPanel({
  program,
  issuances,
}: {
  readonly program: AdminIncentiveProgram;
  readonly issuances: readonly AdminIncentiveIssuance[];
}) {
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Review Incentives</CardTitle>
          <Badge tone={program.enabled ? "ok" : "neutral"}>
            {program.enabled ? "Enabled" : "Disabled"}
          </Badge>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Equal reward for all 1–5 star reviews · FTC 16 CFR 465 auto-disclosed
        </CardDescription>
      </div>
      <CardContent className="space-y-4 text-sm tabular-nums">
        <Badge tone="accent">FTC 16 CFR 465 · Equal reward for all 1–5★ reviews</Badge>
        <dl className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
          <div>
            <dt className="opacity-75">Reward</dt>
            <dd>{rewardLabel(program)}</dd>
          </div>
          <div>
            <dt className="opacity-75">Coupon prefix</dt>
            <dd className="font-mono break-all">{program.codePrefix}</dd>
          </div>
          <div>
            <dt className="opacity-75">Expires after</dt>
            <dd>
              {program.expiresInDays} {program.expiresInDays === 1 ? "day" : "days"}
            </dd>
          </div>
          <div>
            <dt className="opacity-75">Media</dt>
            <dd>{program.requireMedia ? "Required" : "Optional"}</dd>
          </div>
        </dl>
        <div>
          <h4 className="font-semibold">Disclosure</h4>
          <p className="break-words">{program.disclosureText}</p>
        </div>
        <Separator />
        <div className="overflow-x-auto">
          {issuances.length ? (
            <table className="w-full text-left tabular-nums [overflow-wrap:normal]">
              <caption className="mb-2 text-left font-semibold">Recent issuances</caption>
              <thead>
                <tr className="border-b">
                  <th className="py-2">Coupon</th>
                  <th>Reward</th>
                  <th>Status</th>
                  <th>Issued (UTC)</th>
                  <th>Expires (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {issuances.map((row) => (
                  <tr key={row.id} className="border-b last:border-0">
                    <td className="py-2 font-mono">{row.couponCode ?? "—"}</td>
                    <td>{rewardLabel(row)}</td>
                    <td>{row.state}</td>
                    <td>{row.issuedAt.toISOString().slice(0, 10)}</td>
                    <td>{row.expiresAt.toISOString().slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p>No recent issuances.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

const CAPABILITY_LABELS = {
  checkoutCro: "Checkout CRO",
  productGroups: "Product groups",
  qaAndAi: "Q&A and AI",
  outboundWebhooks: "Outbound webhooks",
  mcpAccess: "MCP access",
  videoReviews: "Video reviews",
  incentiveCoupons: "Incentive coupons",
} satisfies Record<
  Exclude<keyof AdminBillingSnapshot["entitlements"]["capabilities"], "syndicationChannels">,
  string
>;

function displayEndpoint(raw: string) {
  try {
    const url = new URL(raw);
    return url.origin + url.pathname;
  } catch {
    return "—";
  }
}

export function IntegrationsAndBillingPanel({
  billing,
  endpoints,
  onUpgrade,
  onRemoveWebhook,
}: {
  readonly billing: AdminBillingSnapshot;
  readonly endpoints: readonly AdminOutboundWebhookEndpoint[];
  readonly onUpgrade?: () => void;
  readonly onRemoveWebhook?: (endpointId: string) => void;
}) {
  const { planTier, status, monthlyOrderLimit, capabilities, active } = billing.entitlements;
  return (
    <Card className="min-w-0 [overflow-wrap:anywhere]">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Integrations &amp; Billing</CardTitle>
          <Button size="sm" variant="primary" disabled={!onUpgrade} onClick={() => onUpgrade?.()}>
            Upgrade
          </Button>
        </div>
      </CardHeader>
      <div className="px-4 pt-3 space-y-2">
        <CardDescription>
          Plan <span className="capitalize">{planTier}</span> ·{" "}
          {billing.subscription.billingInterval} ·{" "}
          <Badge tone={active ? "ok" : "warn"}>{status.replaceAll("_", " ")}</Badge>
        </CardDescription>
      </div>
      <CardContent className="space-y-4 text-sm">
        <p>
          Monthly order limit{" "}
          <strong className="tabular-nums">
            {monthlyOrderLimit === null ? "Unlimited" : monthlyOrderLimit.toLocaleString("en-US")}
          </strong>
        </p>
        <div className="space-y-2">
          <h4 className="font-semibold">Included capabilities</h4>
          <div className="flex flex-wrap gap-1">
            {active ? (
              <>
                {(Object.keys(CAPABILITY_LABELS) as (keyof typeof CAPABILITY_LABELS)[])
                  .filter((key) => capabilities[key])
                  .map((key) => (
                    <Badge key={key} tone="accent">
                      {CAPABILITY_LABELS[key]}
                    </Badge>
                  ))}
                {capabilities.syndicationChannels.map((channel) => (
                  <Badge key={channel} tone="accent">
                    {SYNDICATION_CHANNEL_LABELS[channel]}
                  </Badge>
                ))}
              </>
            ) : (
              "—"
            )}
          </div>
        </div>
        <Separator />
        <h4 className="font-semibold">Outbound Webhooks</h4>
        {!endpoints.length ? <p>No endpoints registered.</p> : null}
        {endpoints.map((endpoint) => (
          <div
            key={endpoint.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
          >
            <div className="min-w-0 space-y-2">
              <p className="break-all font-mono">{displayEndpoint(endpoint.url)}</p>
              <div className="flex flex-wrap gap-1">
                <Badge tone={endpoint.enabled ? "ok" : "neutral"}>
                  {endpoint.enabled ? "Enabled" : "Disabled"}
                </Badge>
                {endpoint.topics.map((topic) => (
                  <Badge key={topic} tone="neutral">
                    {topic}
                  </Badge>
                ))}
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={!onRemoveWebhook}
              onClick={() => onRemoveWebhook?.(endpoint.id)}
            >
              Remove
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

/** Spreads an optional prop only when defined (`exactOptionalPropertyTypes`). */
function pick<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;
}

export interface ReviewsAdminWorkspaceProps {
  readonly qa?: ComponentProps<typeof QaModerationPanel>;
  readonly ai?: ComponentProps<typeof AiGovernancePanel>;
  readonly incentives?: ComponentProps<typeof IncentivesPanel>;
  readonly integrations?: ComponentProps<typeof IntegrationsAndBillingPanel>;
  readonly queueItems: readonly ModerationItem[];
  readonly moderationAlerts?: readonly AdminModerationAlert[];
  readonly moderationAlertsActiveOnly?: boolean;
  readonly onToggleModerationAlertsActiveOnly?: (activeOnly: boolean) => void;
  readonly onSelectAlertReview?: (reviewId: string) => void;
  readonly requestHealth?: {
    readonly byState: Readonly<Record<string, number>>;
    readonly byExitReason: Readonly<Record<string, number>>;
  };
  readonly croReport?: CheckoutLiftReport;
  readonly importReport?: ImportReport;
  readonly profilePlan?: {
    readonly baseVersion: number;
    readonly planHash: string;
    readonly changes: readonly ProfileChange[];
  };
  readonly replyTarget?: { readonly reviewId: string; readonly reviewExcerpt?: string };
  readonly productGroups?: readonly ProductGroupSummary[];
  readonly feedStatus?: Readonly<Partial<Record<SyndicationChannel, SyndicationFeedStatus>>>;
  readonly selectedImportFormat?: AdminImportFormat;
  readonly onPublish?: (reviewId: string, revisionN: number) => void;
  readonly onReject?: (reviewId: string, revisionN: number, reason: string) => void;
  readonly getMediaPreviewUrl?: (reviewId: string, mediaId: string) => string | undefined;
  readonly onPreviewMedia?: (reviewId: string, mediaId: string) => void;
  readonly onRejectMedia?: (reviewId: string, mediaId: string) => void;
  readonly onRestoreMedia?: (reviewId: string, mediaId: string) => void;
  readonly onSubmitReply?: (reviewId: string, draft: ReplyDraft) => void;
  readonly onRefreshRollups?: () => void;
  readonly onSelectImportFormat?: (format: AdminImportFormat) => void;
  readonly onCreateGroup?: () => void;
  readonly onRotateFeedToken?: (channel: SyndicationChannel) => void;
  readonly onApplyProfile?: () => void;
  /** Marks this section `data-active-section` and mounts its empty state when it has no data. */
  readonly activeSection?: AdminSectionId;
}

export type ReviewsAdminAppProps = ReviewsAdminWorkspaceProps & {
  readonly activeSection: AdminSectionId;
  /** Shell color mode. Defaults to "light". */
  readonly mode?: "light" | "dark";
};

export function buildReviewsAdminNavItems(
  props: Pick<
    ReviewsAdminWorkspaceProps,
    "queueItems" | "qa" | "ai" | "incentives" | "integrations"
  >,
  hrefMode: "hash" | "path" = "hash",
): readonly ArchwayShellNavItem[] {
  const href = (id: AdminSectionId) => (hrefMode === "path" ? `/${id}` : `#${id}`);
  return [
    {
      id: "moderation",
      label: "Moderation Queue",
      href: href("moderation"),
      count: props.queueItems.length,
    },
    ...(props.qa ? [{ id: "qa", label: "Product Q&A", href: href("qa") }] : []),
    { id: "replies", label: "Replies", href: href("replies") },
    ...(props.ai ? [{ id: "ai", label: "AI Governance", href: href("ai") }] : []),
    ...(props.incentives
      ? [{ id: "incentives", label: "Incentives", href: href("incentives") }]
      : []),
    { id: "requests", label: "Request Health", href: href("requests") },
    { id: "cro", label: "Checkout CRO", href: href("cro") },
    { id: "importers", label: "Importers", href: href("importers") },
    { id: "groups", label: "Product Groups", href: href("groups") },
    { id: "feeds", label: "Syndication Feeds", href: href("feeds") },
    ...(props.integrations
      ? [{ id: "integrations", label: "Integrations & Billing", href: href("integrations") }]
      : []),
    { id: "profile", label: "reviews-profile.json", href: href("profile") },
  ];
}

const EMPTY_SECTIONS: Partial<
  Record<AdminSectionId, { readonly title: string; readonly description: string }>
> = {
  replies: {
    title: "Replies",
    description: "Choose a review in the moderation queue to draft a public reply.",
  },
  requests: { title: "Request Health", description: "No review request data yet." },
  cro: { title: "Checkout CRO", description: "No checkout experiment report yet." },
  groups: { title: "Product Groups", description: "No product review groups yet." },
  profile: { title: "reviews-profile.json", description: "No pending profile plan to review." },
};

function WorkspaceSection(props: {
  readonly id: AdminSectionId;
  readonly activeSection: AdminSectionId | undefined;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const active = props.activeSection === props.id;
  const empty = active ? EMPTY_SECTIONS[props.id] : undefined;
  if (props.children == null && !empty) return null;
  return (
    <section
      id={props.id}
      {...pick("className", props.className)}
      {...(active ? { "data-active-section": "true" } : {})}
    >
      {props.children ??
        (empty ? (
          <Card className="min-w-0 [overflow-wrap:anywhere]">
            <EmptyState title={empty.title} description={empty.description} />
          </Card>
        ) : null)}
    </section>
  );
}

export function ReviewsAdminWorkspace(props: ReviewsAdminWorkspaceProps) {
  const active = props.activeSection;
  return (
    <div
      className="min-w-0 space-y-6 p-4 sm:p-6 tabular-nums [overflow-wrap:anywhere]"
      data-reviews-workspace="embedded"
    >
      <WorkspaceSection id="moderation" activeSection={active} className="space-y-4">
        <BlindModerationQueuePanel
          items={props.queueItems}
          {...pick("onPublish", props.onPublish)}
          {...pick("onReject", props.onReject)}
          {...pick("getMediaPreviewUrl", props.getMediaPreviewUrl)}
          {...pick("onPreviewMedia", props.onPreviewMedia)}
          {...pick("onRejectMedia", props.onRejectMedia)}
          {...pick("onRestoreMedia", props.onRestoreMedia)}
        />
        {props.moderationAlerts !== undefined ? (
          <ModerationAlertsPanel
            alerts={props.moderationAlerts}
            {...pick("activeOnly", props.moderationAlertsActiveOnly)}
            {...pick("onToggleActiveOnly", props.onToggleModerationAlertsActiveOnly)}
            {...pick("onSelectReview", props.onSelectAlertReview)}
          />
        ) : null}
      </WorkspaceSection>
      <WorkspaceSection id="qa" activeSection={active}>
        {props.qa ? <QaModerationPanel {...props.qa} /> : null}
      </WorkspaceSection>
      <WorkspaceSection id="replies" activeSection={active}>
        {props.replyTarget ? (
          <ReplyComposerPanel
            key={props.replyTarget.reviewId}
            reviewId={props.replyTarget.reviewId}
            {...pick("reviewExcerpt", props.replyTarget.reviewExcerpt)}
            {...pick("onSubmit", props.onSubmitReply)}
          />
        ) : null}
      </WorkspaceSection>
      <WorkspaceSection id="ai" activeSection={active}>
        {props.ai ? <AiGovernancePanel {...props.ai} /> : null}
      </WorkspaceSection>
      <WorkspaceSection id="incentives" activeSection={active}>
        {props.incentives ? <IncentivesPanel {...props.incentives} /> : null}
      </WorkspaceSection>
      <WorkspaceSection id="requests" activeSection={active}>
        {props.requestHealth ? (
          <RequestHealthCard
            byState={props.requestHealth.byState}
            byExitReason={props.requestHealth.byExitReason}
          />
        ) : null}
      </WorkspaceSection>
      <WorkspaceSection id="cro" activeSection={active}>
        {props.croReport ? (
          <CheckoutCroLiftDashboard
            report={props.croReport}
            {...pick("onRefreshRollups", props.onRefreshRollups)}
          />
        ) : null}
      </WorkspaceSection>
      <WorkspaceSection id="importers" activeSection={active}>
        {props.importReport ? (
          <ImporterReportPanel
            report={props.importReport}
            {...pick("selectedFormat", props.selectedImportFormat)}
            {...pick("onSelectFormat", props.onSelectImportFormat)}
          />
        ) : (
          <Card className="min-w-0 [overflow-wrap:anywhere]">
            <CardHeader>
              <CardTitle>Importers</CardTitle>
            </CardHeader>
            <div className="px-4 pt-3 space-y-2">
              <CardDescription>
                Idempotent vendor imports with erasure tombstones &amp; SSRF media guards.
              </CardDescription>
            </div>
            <CardContent>
              <ImportFormatPicker
                {...pick("selected", props.selectedImportFormat)}
                {...pick("onSelect", props.onSelectImportFormat)}
              />
            </CardContent>
          </Card>
        )}
      </WorkspaceSection>
      <WorkspaceSection id="groups" activeSection={active}>
        {props.productGroups ? (
          <ProductGroupsPanel
            groups={props.productGroups}
            {...pick("onCreateGroup", props.onCreateGroup)}
          />
        ) : null}
      </WorkspaceSection>
      <WorkspaceSection id="feeds" activeSection={active}>
        <SyndicationFeedsPanel
          {...pick("status", props.feedStatus)}
          {...pick("onRotateToken", props.onRotateFeedToken)}
        />
      </WorkspaceSection>
      <WorkspaceSection id="integrations" activeSection={active}>
        {props.integrations ? <IntegrationsAndBillingPanel {...props.integrations} /> : null}
      </WorkspaceSection>
      <WorkspaceSection id="profile" activeSection={active}>
        {props.profilePlan ? (
          <ProfileConfigDiffPanel
            baseVersion={props.profilePlan.baseVersion}
            planHash={props.profilePlan.planHash}
            changes={props.profilePlan.changes}
            {...pick("onApply", props.onApplyProfile)}
          />
        ) : null}
      </WorkspaceSection>
    </div>
  );
}

/** Complete Archway Reviews Admin Shell built on `@archwayai/ui` v3 primitives. */
export function ReviewsAdminApp({ activeSection, mode, ...workspace }: ReviewsAdminAppProps) {
  const nav = buildReviewsAdminNavItems(workspace, "path");
  const active = nav.some((item) => item.id === activeSection) ? activeSection : "moderation";
  return (
    <ArchwayAppShell
      surface="app"
      className="tabular-nums max-md:flex-col"
      productName="Archway Reviews"
      productMark={<ArchwayMark />}
      nav={nav}
      activeId={active}
      mode={mode ?? "light"}
    >
      <ReviewsAdminWorkspace {...workspace} activeSection={active} />
    </ArchwayAppShell>
  );
}
