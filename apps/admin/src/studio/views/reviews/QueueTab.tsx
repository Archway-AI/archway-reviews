import { TriangleAlert } from "lucide-react";
import type { RejectionReason } from "../../../../../../src/domain/reasons.ts";
import { deadlineAt } from "../../../../../../src/domain/deadline.ts";
import { catalogName, useCatalogProducts } from "../catalog/products.ts";
import { initialsOf } from "../../session.ts";
function flagReason(flag: FlagView) {
  const span = flag.span ?? "";
  if (flag.check === "personal_info") {
    if (span.includes("@")) return "Has an email address";
    if (span.replace(/\D/g, "").length >= 7) return "Has a phone number";
  }
  if (flag.check === "spam_links" && /https?:|www\.|\.\w+/i.test(span)) return "Has a link";
  return FLAG_CHECK_LABELS[flag.check];
}
import { ReviewAccessGate } from "./ReviewAccessGate.tsx";
import { ReviewTools, ReviewFilters } from "./ReviewFilters.tsx";
import { ListControls, Switch } from "@archwayai/ui";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  EmptyState,
} from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import type { ModerationAlertKind } from "../../../../../../src/domain/moderation-alerts.ts";
import { canonicalId, sameId } from "../../../../../../src/domain/uuid.ts";
import type {
  FlagView,
  ModerationItem,
  ModerationMediaView,
} from "../../../../../../src/domain/views.ts";
import type { HeldBackAs } from "../../../../../../src/domain/publication.ts";
import type { ScreeningState } from "../../../../../../src/domain/screening.ts";
import {
  type AdminModerationAlert,
  type ReviewsAdminClient,
  ReviewsAdminApiError,
} from "../../../client.ts";
import {
  type TenantBinding,
  useAction,
  useReadAction,
  useResource,
  useStudio,
  useTenant,
} from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import { ResourceView, useStoreTime } from "../../ui.tsx";
import {
  BulkBar,
  type BulkIntent,
  type BulkOutcome,
  type BulkTarget,
  submitBulk,
  unconfirmed,
  BulkOutcomeNotice,
  BulkRejectDialog,
  MAX_BULK_SELECTION,
  reviewLabel,
} from "./BulkModeration.tsx";
import { EvidenceDialog } from "./EvidenceDialog.tsx";
import { FLAG_CHECK_LABELS, REASON_LABELS } from "./evidence.ts";

// Omit tenantId only for sample preloads. A live session without a verified binding reads no rows.
const moderationScope = (tenant: TenantBinding) =>
  tenant.state === "verified" ? tenant.tenantId : tenant.state === "sample" ? undefined : null;

export const moderationQueueKey = (tenantId?: string | null): string =>
  `getModerationQueue:${JSON.stringify({ tenantId })}`;
export const moderationAlertsKey = (activeOnly: boolean, tenantId?: string | null): string =>
  `getModerationAlerts:${JSON.stringify({ activeOnly, tenantId })}`;

export function useModerationAlerts(activeOnly: boolean) {
  const tenantId = moderationScope(useTenant());
  const { client } = useStudio();
  return useResource(moderationAlertsKey(activeOnly, tenantId), async () =>
    tenantId === null ? [] : client.getModerationAlerts({ activeOnly }),
  );
}

const SCREENING_LABELS: Readonly<Record<ScreeningState, string>> = {
  not_run: "Checking",
  clean: "Clean",
  flagged: "Flagged",
  not_applicable: "No check needed",
};

const HELD_BACK_LABELS: Readonly<Record<HeldBackAs, string>> = {
  rejected: "Rejected in the old app",
  hidden: "Hidden, deleted or spam in the old app",
  archived: "Archived in the old app",
};

const FLAG_STATUS_LABELS: Readonly<Record<FlagView["status"], string>> = {
  open: "Open",
  cleared: "Cleared",
  upheld: "Confirmed",
};

const ALERT_KIND_LABELS: Readonly<Record<ModerationAlertKind, string>> = {
  decision_sla: "Overdue decision",
  flagged_day_3: "Flagged 3 days",
  flagged_day_10: "Flagged 10 days",
};

export interface MediaPreview {
  readonly url: string;
  readonly kind: "image" | "video";
}

export const QUEUE_EMPTY_COPY = "No reviews waiting";
/** The review text is live and the item waits only for a decision on its media. */
export function awaitsOnlyMedia(item: ModerationItem): boolean {
  return item.published !== null && item.review.pending.n === item.published.n;
}

/** Presentational and strictly rating-blind: `ModerationItem` has no rating, so none can render. */
export function BlindQueueList(props: {
  readonly productName?: (id: string | null) => string;
  readonly deadlineDays?: number | undefined;
  readonly inspect?: (id: string) => void;
  readonly alerts?: readonly AdminModerationAlert[];
  readonly filtered?: boolean;
  readonly formatDate?: (at: Date) => string;
  readonly onEscalate?:
    ((item: ModerationItem, version: number, escalated: boolean) => void) | undefined;
  readonly items: readonly ModerationItem[];
  readonly highlightId?: string | null;
  readonly busyIds?: ReadonlySet<string>;
  readonly previewFailures?: ReadonlySet<string>;
  readonly previews?: Readonly<Record<string, MediaPreview>>;
  readonly onPublish?: ((item: ModerationItem) => void) | undefined;
  readonly onReject?: ((item: ModerationItem) => void) | undefined;
  readonly onPreviewMedia?: (reviewId: string, media: ModerationMediaView) => void;
  readonly onMediaDecision?:
    ((reviewId: string, mediaId: string, action: "reject" | "restore") => void) | undefined;
  /** Canonical ids of the rows picked for a bulk decision. Rows get a checkbox only with `onToggleSelected`. */
  readonly selected?: ReadonlySet<string>;
  readonly onToggleSelected?: ((item: ModerationItem) => void) | undefined;
}) {
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (props.items.length === 0)
    return (
      <EmptyState
        className="min-w-0"
        title={props.filtered ? "No matching reviews" : QUEUE_EMPTY_COPY}
        description={
          props.filtered
            ? "Try a different search or filter."
            : "New reviews that need a decision will appear here."
        }
      />
    );
  const primaryEdit = props.selected?.size
    ? undefined
    : props.items.find((item) => item.published && !awaitsOnlyMedia(item));
  return (
    <ul className="min-w-0 space-y-1 sm:space-y-4">
      {props.items.map((item) => {
        const { review, published } = item;
        const { pending } = review;
        const author = review.authorDisplayName ?? "Anonymous";
        const reviewKey = canonicalId(review.id);
        const highlighted = props.highlightId != null && sameId(props.highlightId, review.id);
        const mediaOnly = awaitsOnlyMedia(item);
        const alert = props.alerts?.find(
          (a) => a.active && sameId(a.reviewId, review.id) && a.revisionN === pending.n,
        );
        const publication =
          alert?.deadlineAt ??
          (props.deadlineDays ? deadlineAt(pending.submittedAt, props.deadlineDays) : null);
        return (
          <li
            key={reviewKey}
            id={`queue-item-${reviewKey}`}
            data-queue-item={reviewKey}
            data-highlighted={highlighted ? "true" : undefined}
            className={`min-w-0 space-y-1 border-b py-2 sm:space-y-3 sm:rounded-ds-md sm:border sm:p-4 ${props.selected?.has(reviewKey) ? "bg-(--ds-selected)" : "bg-ds-card"} ${highlighted ? "border-ds-accent ring-2 ring-ds-accent" : "border-ds-line"}`}
          >
            {!highlighted ? (
              <button
                type="button"
                aria-expanded={expanded === reviewKey}
                data-expand-review=""
                onClick={() => setExpanded(expanded === reviewKey ? null : reviewKey)}
                className="flex w-full justify-between gap-2 text-left text-sm sm:hidden"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {author}
                  <span className="block text-xs text-ds-muted">
                    {pending.title || pending.body}
                  </span>
                </span>
                <span className="flex max-w-1/2 flex-col items-end text-right text-xs text-ds-muted">
                  {props.alerts?.some(
                    (a) => a.active && a.kind === "decision_sla" && sameId(a.reviewId, review.id),
                  ) ? (
                    <Badge tone="err" data-alert-kind="decision_sla">
                      Decision overdue
                    </Badge>
                  ) : null}
                  {props.alerts
                    ?.filter(
                      (a) => a.active && a.kind !== "decision_sla" && sameId(a.reviewId, review.id),
                    )
                    .map((a) => (
                      <Badge key={a.id} data-alert-kind={a.kind} tone="warn">
                        {ALERT_KIND_LABELS[a.kind]}
                      </Badge>
                    ))}
                  {pending.flags.map((flag) => (
                    <Badge key={flag.id} tone={flag.status === "cleared" ? "idle" : "warn"}>
                      {flagReason(flag)}
                      {flag.status === "cleared" ? " · Cleared" : ""}
                    </Badge>
                  ))}
                  {review.heldBackAs ? (
                    <Badge tone="warn">{HELD_BACK_LABELS[review.heldBackAs]}</Badge>
                  ) : published ? (
                    <Badge tone="warn">{mediaOnly ? "Media waiting" : "Edit waiting"}</Badge>
                  ) : !pending.flags.length && !alert ? (
                    <Badge tone="warn">Waiting</Badge>
                  ) : null}
                  {!mediaOnly && !review.heldBackAs && publication && props.formatDate ? (
                    <span className="block">Publishes {props.formatDate(publication)}</span>
                  ) : null}
                </span>
              </button>
            ) : null}
            <div
              className={
                highlighted || expanded === reviewKey ? "space-y-3" : "hidden space-y-3 sm:block"
              }
            >
              {published ? (
                <div
                  className={`${highlighted ? "flex" : "hidden sm:flex"} justify-between gap-2 border-b border-ds-line pb-3 text-sm font-medium`}
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {pending.title || "Review"}
                  </span>
                  <Badge tone="warn">{mediaOnly ? "Media waiting" : "Edit waiting"}</Badge>
                </div>
              ) : null}
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2 font-medium text-ds-foreground [overflow-wrap:anywhere]">
                  {props.onToggleSelected && !mediaOnly ? (
                    <Checkbox
                      checked={props.selected?.has(reviewKey) === true}
                      disabled={props.busyIds?.has(reviewKey) === true}
                      onCheckedChange={() => props.onToggleSelected?.(item)}
                      aria-label={`Select review by ${review.authorDisplayName ?? "Anonymous"}`}
                    />
                  ) : null}
                  <span
                    aria-hidden="true"
                    className="grid size-8 shrink-0 place-items-center rounded-full bg-ds-subtle text-[0.6875rem] font-semibold text-ds-muted"
                  >
                    {initialsOf(author)}
                  </span>
                  {published ? (
                    <span className="text-[0.8125rem] leading-[1.125rem] font-normal text-ds-muted">
                      {author} ·{" "}
                      {props.productName?.(review.productId) ??
                        (review.productId ? "Product" : "Whole store")}{" "}
                      · {props.formatDate?.(pending.submittedAt) ?? "Not known"}
                    </span>
                  ) : (
                    <span className="text-sm">
                      {author}
                      <span className="block text-[0.8125rem] leading-[1.125rem] font-normal text-ds-muted">
                        {props.productName?.(review.productId) ??
                          (review.productId ? "Product" : "Whole store")}
                      </span>
                    </span>
                  )}
                </span>
                <div className="ml-auto flex flex-wrap items-center justify-end gap-3 text-[0.8125rem] text-ds-muted">
                  {alert && props.inspect ? (
                    <Button size="sm" variant="ghost" onClick={() => props.inspect?.(review.id)}>
                      Inspect review
                    </Button>
                  ) : null}
                  {props.alerts?.some(
                    (a) => a.active && a.kind === "decision_sla" && sameId(a.reviewId, review.id),
                  ) ? (
                    <Badge tone="err">Overdue</Badge>
                  ) : null}
                  {props.alerts
                    ?.filter(
                      (a) => a.active && a.kind !== "decision_sla" && sameId(a.reviewId, review.id),
                    )
                    .map((a) => (
                      <Badge key={a.id} data-alert-kind={a.kind} tone="warn">
                        {ALERT_KIND_LABELS[a.kind]}
                      </Badge>
                    ))}
                  {review.heldBackAs ? (
                    <Badge tone="neutral">{HELD_BACK_LABELS[review.heldBackAs]}</Badge>
                  ) : null}
                  {pending.flags.map((flag) => (
                    <Badge key={flag.id} tone={flag.status === "cleared" ? "neutral" : "warn"}>
                      {flagReason(flag)} · {FLAG_STATUS_LABELS[flag.status]}
                    </Badge>
                  ))}
                  <Badge tone={pending.screening === "flagged" ? "warn" : "neutral"}>
                    {SCREENING_LABELS[pending.screening]}
                  </Badge>
                  {!mediaOnly && !review.heldBackAs && publication && props.formatDate ? (
                    <time dateTime={publication.toISOString()}>
                      Publishes {props.formatDate(publication)}
                    </time>
                  ) : null}
                  {!published && props.formatDate?.(pending.submittedAt)}
                </div>
              </div>
              {item.escalation?.escalated ? (
                <p className="text-sm text-ds-muted">
                  <Badge tone="warn">Escalated</Badge>{" "}
                  {review.heldBackAs
                    ? "This review stays on hold."
                    : "The moderation deadline stays the same."}
                </p>
              ) : null}
              {review.heldBackAs ? (
                <p className="text-sm text-ds-muted">
                  {published
                    ? "This edit stays off your store until someone publishes it."
                    : "This review stays off your store until someone publishes it."}
                </p>
              ) : null}

              {published && mediaOnly ? null : published ? (
                <>
                  <div data-compare="" className="grid min-w-0 gap-3 sm:grid-cols-2">
                    <ReviewText
                      label="Currently published"
                      title={published.title === pending.title ? null : published.title}
                      body={published.body}
                    />
                    <ReviewText
                      label="Pending edit"
                      title={published.title === pending.title ? null : pending.title}
                      body={pending.body}
                      emphasis
                    />
                  </div>
                  <p className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                    The original stays on the store until this edit is approved.
                  </p>
                </>
              ) : (
                <ReviewText title={pending.title} body={pending.body} />
              )}

              {(review.media ?? []).length > 0 ? (
                <div className="grid min-w-0 gap-2">
                  {(review.media ?? []).map((media, index) => {
                    const preview = props.previews?.[media.id];
                    const failed = props.previewFailures?.has(media.id);
                    const canPublish = media.status === "pending" && review.state === "published";
                    const canRestore = media.status === "rejected";
                    const name = (media.kind === "image" ? "Photo " : "Video ") + (index + 1);
                    const inspect = () => {
                      setInspecting(media.id);
                      if (!preview) props.onPreviewMedia?.(review.id, media);
                    };
                    const retry = (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!props.onPreviewMedia}
                        onClick={inspect}
                      >
                        Try again
                      </Button>
                    );
                    const restoreButton = (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!props.onMediaDecision}
                        onClick={() => {
                          setInspecting(null);
                          props.onMediaDecision?.(review.id, media.id, "restore");
                        }}
                      >
                        {canRestore ? "Restore media" : "Publish media"}
                      </Button>
                    );
                    const rejectButton = (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!props.onMediaDecision}
                        onClick={() => {
                          setInspecting(null);
                          props.onMediaDecision?.(review.id, media.id, "reject");
                        }}
                      >
                        Reject media
                      </Button>
                    );
                    return (
                      <div
                        key={media.id}
                        data-media-id={media.id}
                        className="min-w-0 flex flex-wrap items-center justify-between gap-2 border-b border-ds-line py-2"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                          <span
                            aria-hidden
                            className="grid size-8 place-items-center rounded-ds-sm bg-ds-subtle"
                          >
                            {media.kind === "image" ? "IMG" : "VID"}
                          </span>
                          <button
                            type="button"
                            className="text-left hover:underline"
                            aria-label={"Preview media · " + name}
                            onClick={inspect}
                          >
                            {name}
                          </button>
                          {inspecting === media.id ? (
                            <Dialog
                              open
                              onOpenChange={(open) => {
                                if (!open) setInspecting(null);
                              }}
                            >
                              <DialogContent>
                                <DialogHeader>
                                  <DialogTitle>{name}</DialogTitle>
                                  <DialogDescription>
                                    {failed
                                      ? "Preview unavailable"
                                      : media.status === "rejected"
                                        ? "Rejected"
                                        : media.status === "published"
                                          ? "Published"
                                          : "Pending"}
                                  </DialogDescription>
                                </DialogHeader>
                                {preview?.kind === "image" ? (
                                  <img
                                    src={preview.url}
                                    alt={`Attachment ${index + 1}`}
                                    className="max-h-48 max-w-full rounded-ds-sm object-contain"
                                  />
                                ) : null}
                                {preview?.kind === "video" ? (
                                  <video
                                    src={preview.url}
                                    controls
                                    playsInline
                                    aria-label={`Attachment ${index + 1}`}
                                    className="max-h-48 max-w-full rounded-ds-sm"
                                  />
                                ) : null}

                                {!preview && !failed && props.onPreviewMedia ? (
                                  <p role="status">Loading preview…</p>
                                ) : null}
                                <DialogFooter>
                                  {failed ? retry : null}
                                  {canRestore || canPublish ? restoreButton : null}
                                  {!canRestore ? rejectButton : null}
                                </DialogFooter>
                              </DialogContent>
                            </Dialog>
                          ) : null}
                        </div>
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {failed ? (
                            <Badge tone="err">Preview unavailable</Badge>
                          ) : (
                            <Badge
                              tone={
                                media.status === "pending"
                                  ? "warn"
                                  : media.status === "published"
                                    ? "ok"
                                    : "idle"
                              }
                            >
                              {media.status === "pending"
                                ? "Pending"
                                : media.status === "published"
                                  ? "Published"
                                  : "Rejected"}
                            </Badge>
                          )}
                          {failed ? retry : canPublish || canRestore ? restoreButton : rejectButton}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {mediaOnly ? null : (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant={item === primaryEdit ? "primary" : "secondary"}
                    disabled={!props.onPublish || props.busyIds?.has(reviewKey) === true}
                    onClick={() => props.onPublish?.(item)}
                  >
                    {published ? "Publish edit" : "Publish"}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!props.onReject || props.busyIds?.has(reviewKey) === true}
                    onClick={() => props.onReject?.(item)}
                  >
                    {published ? "Reject edit" : "Reject"}
                  </Button>
                  {item.escalation && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!props.onEscalate || props.busyIds?.has(reviewKey) === true}
                      onClick={() => {
                        const team = item.escalation;
                        if (team) props.onEscalate?.(item, team.version, !team.escalated);
                      }}
                    >
                      {item.escalation.escalated ? "Clear escalation" : "Escalate"}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function ReviewText(props: {
  readonly label?: string;
  readonly title: string | null;
  readonly body: string;
  readonly emphasis?: boolean;
}) {
  return (
    <div className={`min-w-0 space-y-1 ${props.emphasis ? "border-l border-ds-line pl-3" : ""}`}>
      {props.label ? <p className="text-sm font-medium text-ds-foreground">{props.label}</p> : null}
      {props.title ? (
        <h4 className="max-w-[70ch] text-sm font-semibold text-ds-foreground [overflow-wrap:anywhere]">
          {props.title}
        </h4>
      ) : null}
      <p className="max-w-[70ch] text-sm whitespace-pre-wrap text-ds-foreground [overflow-wrap:anywhere]">
        {props.body}
      </p>
    </div>
  );
}
/**
 * Owns the object URLs behind media previews. A URL is only created while the registry is open and
 * the media is still wanted, and every URL is revoked when its media leaves the queue or the
 * registry closes, so a slow preview fetch can never leak one.
 */
export class ObjectUrlRegistry {
  private readonly urls = new Map<string, string>();
  private wanted: ReadonlySet<string> | null = null;
  private open = true;

  /** Returns the new URL, or null when the media is no longer wanted. */
  add(mediaId: string, blob: Blob): string | null {
    if (!this.open || (this.wanted !== null && !this.wanted.has(mediaId))) return null;
    const url = URL.createObjectURL(blob);
    const previous = this.urls.get(mediaId);
    if (previous !== undefined) URL.revokeObjectURL(previous);
    this.urls.set(mediaId, url);
    return url;
  }

  /** Revokes the URL of every media not in `mediaIds` and returns the ids it dropped. */
  keepOnly(mediaIds: ReadonlySet<string>): readonly string[] {
    this.wanted = mediaIds;
    const dropped = [...this.urls.keys()].filter((id) => !mediaIds.has(id));
    for (const id of dropped) {
      URL.revokeObjectURL(this.urls.get(id) as string);
      this.urls.delete(id);
    }
    return dropped;
  }

  reopen(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}

/**
 * One abortable download per media. A newer download for the same media replaces the older one,
 * and media that leaves the queue (or an unmounted queue) aborts whatever is still in flight.
 */
export class MediaFetchRegistry {
  private readonly controllers = new Map<string, AbortController>();

  begin(mediaId: string): AbortSignal {
    this.controllers.get(mediaId)?.abort();
    const controller = new AbortController();
    this.controllers.set(mediaId, controller);
    return controller.signal;
  }

  finish(mediaId: string, signal: AbortSignal): void {
    if (this.controllers.get(mediaId)?.signal === signal) this.controllers.delete(mediaId);
  }

  keepOnly(mediaIds: ReadonlySet<string>): void {
    for (const [id, controller] of this.controllers) {
      if (mediaIds.has(id)) continue;
      controller.abort();
      this.controllers.delete(id);
    }
  }

  abortAll(): void {
    this.keepOnly(new Set());
  }
}

function useMediaPreviews() {
  const [previews, setPreviews] = useState<Readonly<Record<string, MediaPreview>>>({});
  const registry = useRef<ObjectUrlRegistry | null>(null);
  registry.current ??= new ObjectUrlRegistry();
  const fetches = useRef<MediaFetchRegistry | null>(null);
  fetches.current ??= new MediaFetchRegistry();
  useEffect(() => {
    const current = registry.current;
    const pending = fetches.current;
    current?.reopen();
    return () => {
      pending?.abortAll();
      current?.close();
    };
  }, []);
  const keepOnly = (mediaIds: ReadonlySet<string>) => {
    fetches.current?.keepOnly(mediaIds);
    const dropped = registry.current?.keepOnly(mediaIds) ?? [];
    if (dropped.length > 0)
      setPreviews((all) =>
        Object.fromEntries(Object.entries(all).filter(([id]) => !dropped.includes(id))),
      );
  };
  const show = (mediaId: string, bytes: Uint8Array, contentType: string) => {
    const kind = contentType.startsWith("image/")
      ? "image"
      : contentType.startsWith("video/")
        ? "video"
        : null;
    if (kind === null) return false;
    const url = registry.current?.add(
      mediaId,
      new Blob([bytes as BlobPart], { type: contentType }),
    );
    if (url) setPreviews((all) => ({ ...all, [mediaId]: { url, kind } }));
    return true;
  };
  return { previews, show, keepOnly, fetches: fetches.current };
}

/** The review left the pending queue: it was decided, or its pending revision was replaced. */
export function isReviewGone(error: unknown): boolean {
  return error instanceof ReviewsAdminApiError && (error.status === 404 || error.status === 409);
}

/** Reads the pinned review fresh from the server. "gone" means it is no longer pending. */
export async function loadPinned(
  client: Pick<ReviewsAdminClient, "getModerationItem">,
  reviewId: string,
  signal?: AbortSignal,
): Promise<ModerationItem | "gone" | "error"> {
  try {
    return signal
      ? await client.getModerationItem(reviewId, { signal })
      : await client.getModerationItem(reviewId);
  } catch (error) {
    return isReviewGone(error) ? "gone" : "error";
  }
}

type ReviewCheck = {
  target: BulkTarget;
  trigger: HTMLButtonElement;
  fetchId: number;
};

function CheckBulkReview({
  check: { target, trigger },
  onAttachments,
  intent,
  onCancel,
  onRetry,
}: {
  check: ReviewCheck;
  onAttachments: (reviewId: string) => void;
  intent: BulkIntent;
  onCancel: () => void;
  onRetry: () => void;
}) {
  const { client } = useStudio();
  const [read, setRead] = useState<Awaited<ReturnType<typeof loadPinned>>>();
  useEffect(() => {
    const controller = new AbortController();
    void loadPinned(client, target.reviewId, controller.signal).then((item) => {
      if (!controller.signal.aborted) setRead(item);
    });
    return () => controller.abort();
  }, [client, target.reviewId]);
  const current =
    read &&
    typeof read !== "string" &&
    sameId(read.review.id, target.reviewId) &&
    read.review.pending.n === target.expectedRevision &&
    !awaitsOnlyMedia(read)
      ? read
      : null;
  const needsMediaReview =
    intent.action === "publish" &&
    current?.review.media?.some((media) => media.status === "pending");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (trigger.disabled) trigger.closest<HTMLElement>("[data-bulk-outcome]")?.focus();
          else trigger.focus();
        }}
        className="max-h-[90dvh] w-[calc(100%-1.5rem)] space-y-4 overflow-y-auto [overflow-wrap:anywhere]"
      >
        <DialogHeader>
          <DialogTitle className="pr-7">Check unconfirmed decision</DialogTitle>
          <DialogDescription>
            {target.label} · {target.reviewId}
          </DialogDescription>
        </DialogHeader>
        {!read ? (
          <p role="status">Checking the queue…</p>
        ) : read === "error" ? (
          <p role="alert">We couldn’t check this review. Close this window and try again.</p>
        ) : !current ? (
          <p role="status">
            You cannot retry this decision. Check the current revision in All reviews.
          </p>
        ) : needsMediaReview ? (
          <p role="status">
            This review has pending attachments. Check them in the queue before publishing.
          </p>
        ) : (
          <>
            <ScreeningStatus review={current.review} />
            <ReviewText
              title={current.review.pending.title}
              body={current.review.pending.body}
              label={current.published ? "Pending edit" : "Pending review"}
            />
            <ScreeningFlags pending={current.review.pending} />
            <p className="text-sm text-ds-muted">
              {intent.action === "publish"
                ? "This review will appear on your store."
                : `Reject for ${REASON_LABELS[intent.reason]}.`}{" "}
              The retry applies only to this review.
            </p>
          </>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            {current ? "Cancel" : "Close"}
          </Button>
          {needsMediaReview ? (
            <Button variant="secondary" onClick={() => onAttachments(target.reviewId)}>
              Review attachments in queue
            </Button>
          ) : current ? (
            <Button variant={intent.action === "publish" ? "primary" : "danger"} onClick={onRetry}>
              {intent.action === "publish"
                ? "Retry publishing this review"
                : "Retry rejecting this review"}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type InspectOutcome = "in_queue" | "pending" | "decided" | "error";

/** Where an alert's review lives. Asks the server when the loaded queue does not list it. */
export async function resolveInspect(
  client: Pick<ReviewsAdminClient, "getModerationItem">,
  queueReviewIds: ReadonlySet<string>,
  reviewId: string,
  onPending?: (item: ModerationItem) => void,
): Promise<InspectOutcome> {
  if (queueReviewIds.has(canonicalId(reviewId))) return "in_queue";
  try {
    const item = await client.getModerationItem(reviewId);
    onPending?.(item);
    return "pending";
  } catch (error) {
    return isReviewGone(error) ? "decided" : "error";
  }
}

/** The loaded queue page, with an inspected pending review pinned on top when the page omits it. */
export function withPinned(
  items: readonly ModerationItem[],
  pinned: ModerationItem | null,
): readonly ModerationItem[] {
  if (pinned === null || items.some((item) => sameId(item.review.id, pinned.review.id)))
    return items;
  return [pinned, ...items];
}

/**
 * After a decision lost a race, whether the open evidence dialog may stay: only while the revision
 * it was opened for is still the pending one. "error" means the review could not be reloaded.
 */
export async function dialogAfterConflict(
  client: Pick<ReviewsAdminClient, "getModerationItem">,
  open: ModerationItem,
): Promise<"keep" | "close" | "error"> {
  return reconcileConflict(client, {
    reviewId: open.review.id,
    expectedRevision: open.review.pending.n,
  });
}

/** The review and revision a lost decision race left unreconciled, independent of any pin. */
export interface ConflictedReview {
  readonly reviewId: string;
  readonly expectedRevision: number;
}

export async function reconcileConflict(
  client: Pick<ReviewsAdminClient, "getModerationItem">,
  conflict: ConflictedReview,
): Promise<"keep" | "close" | "error"> {
  try {
    const result = await loadPinned(client, conflict.reviewId);
    if (result === "error") return "error";
    return result !== "gone" && result.review.pending.n === conflict.expectedRevision
      ? "keep"
      : "close";
  } catch {
    return "error";
  }
}

interface EvidenceSession {
  readonly item: ModerationItem;
  readonly session: number;
}

/** A lost decision race, tied to the evidence session that was open when it happened. */
interface ConflictState extends ConflictedReview {
  readonly evidenceSession: number;
}

/** A decision in flight. `evidenceSession` is null for decisions made without the dialog. */
interface PendingDecision {
  readonly reviewId: string;
  readonly evidenceSession: number | null;
}

/** The API sends at most this many, those that fall due first. */
const QUEUE_LIMIT = 200;

type QueueProps = {
  header?: React.ReactNode;
  onFilter?: (state: import("./DecidedTab.tsx").DecidedFilters["state"]) => void;
};
export function QueueTab(props: QueueProps = {}) {
  const tenant = useTenant();
  const { setup } = useStudio();
  const tenantId = moderationScope(tenant);
  // Preserve a receipt through same-store setup revalidation without reading under the old binding.
  const owner = tenantId === null && setup.status === "ready" ? setup.data.tenantId : tenantId;
  return (
    <StoreQueue
      {...props}
      key={owner === undefined ? "sample" : `live:${owner}`}
      tenantId={tenantId}
    />
  );
}

function StoreQueue({
  tenantId,
  header,
  onFilter,
}: QueueProps & { tenantId: string | null | undefined }) {
  const { client, notify, setTab, revision, setup } = useStudio();
  const queue = useResource(moderationQueueKey(tenantId), async () =>
    tenantId === null ? [] : client.getModerationQueue(),
  );
  const alerts = useModerationAlerts(true);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [pinnedReviewId, setPinnedReviewId] = useState<string | null>(null);
  const [fetchedPin, setFetchedPin] = useState<ModerationItem | null>(null);
  const pinned =
    fetchedPin && pinnedReviewId !== null && sameId(fetchedPin.review.id, pinnedReviewId)
      ? fetchedPin
      : null;
  const [pinReload, setPinReload] = useState(0);
  const [pinError, setPinError] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [conflictError, setConflictError] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;
  useEffect(() => {
    if (pinnedReviewId === null || tenantId === null) {
      setFetchedPin(null);
      setPinError(false);
      return;
    }
    let live = true;
    void loadPinned(client, pinnedReviewId).then((result) => {
      if (!live) return;
      setPinError(result === "error");
      if (result === "error") return;
      if (result === "gone") {
        setPinnedReviewId((current) => (current === pinnedReviewId ? null : current));
        setFetchedPin(null);
      } else {
        setFetchedPin(result);
      }
    });
    return () => {
      live = false;
    };
  }, [client, pinnedReviewId, revision, pinReload, tenantId]);
  const unpinAfter =
    (item: ModerationItem) =>
    <R,>(result: R): R => {
      setPinnedReviewId((current) =>
        current !== null && sameId(current, item.review.id) ? null : current,
      );
      return result;
    };
  const [pendingDecisions, setPendingDecisions] = useState<ReadonlyMap<number, PendingDecision>>(
    new Map(),
  );
  const decisionTokenRef = useRef(0);
  const deciding = async <R,>(decision: PendingDecision, work: () => Promise<R>): Promise<R> => {
    const token = ++decisionTokenRef.current;
    setPendingDecisions((all) => new Map(all).set(token, decision));
    try {
      return await work();
    } finally {
      setPendingDecisions((all) => {
        const next = new Map(all);
        next.delete(token);
        return next;
      });
    }
  };
  const [rejecting, setRejecting] = useState<EvidenceSession | null>(null);
  const rejectingRef = useRef(rejecting);
  rejectingRef.current = rejecting;
  const evidenceSessionRef = useRef(0);
  const openRejecting = (item: ModerationItem) =>
    setRejecting({ item, session: ++evidenceSessionRef.current });
  const closeRejecting = (target: EvidenceSession) =>
    setRejecting((current) => (current?.session === target.session ? null : current));
  /**
   * A decision lost a race (409) or the review vanished (404). Reload the queue and the pinned
   * review. `origin` is the evidence session that sent the decision, captured at dispatch, or null
   * when no dialog sent it; only that session's dialog may be reconciled and closed.
   */
  const revalidateAfterConflict =
    (reviewId: string, origin: EvidenceSession | null) =>
    (error: unknown): never => {
      if (isReviewGone(error)) revalidate(reviewId, origin);
      throw error;
    };
  const reconcile = (target: ConflictState) => {
    queue.reload();
    setPinReload((n) => n + 1);
    setReconciling(true);
    void reconcileConflict(client, target).then((next) => {
      if (conflictRef.current !== target) return;
      setReconciling(false);
      setConflictError(next === "error");
      if (next === "error") return;
      setConflict(null);
      if (next === "close")
        setRejecting((current) => (current?.session === target.evidenceSession ? null : current));
    });
  };
  const revalidate = (reviewId: string, origin: EvidenceSession | null) => {
    if (origin === null || rejectingRef.current?.session !== origin.session) {
      queue.reload();
      setPinReload((n) => n + 1);
      return;
    }
    const target = {
      reviewId,
      expectedRevision: origin.item.review.pending.n,
      evidenceSession: origin.session,
    };
    conflictRef.current = target;
    setConflict(target);
    reconcile(target);
  };

  const { previews, show, keepOnly, fetches } = useMediaPreviews();
  useEffect(() => {
    if (queue.status !== "ready") return;
    const shown = withPinned(queue.data, pinned);
    keepOnly(new Set(shown.flatMap((item) => (item.review.media ?? []).map((m) => m.id))));
    // keepOnly only touches refs and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue.status === "ready" ? queue.data : null, pinned]);

  const escalation = useAction(
    (item: ModerationItem, version: number, escalated: boolean) =>
      deciding({ reviewId: item.review.id, evidenceSession: null }, () =>
        client
          .setPendingEscalation(item.review.id, {
            revision: item.review.pending.n,
            version,
            escalated,
          })
          .catch(revalidateAfterConflict(item.review.id, null)),
      ),
    {
      success: (result) =>
        result.escalated ? "Escalated for the review team" : "Escalation cleared",
    },
  );
  const publish = useAction(
    (item: ModerationItem) =>
      deciding({ reviewId: item.review.id, evidenceSession: null }, () =>
        client
          .decideReview(item.review.id, {
            decision: { action: "publish", revision: item.review.pending.n },
            commandId: crypto.randomUUID(),
          })
          .then(unpinAfter(item), revalidateAfterConflict(item.review.id, null)),
      ),
    { success: "Review published" },
  );
  const reject = useAction(
    (target: EvidenceSession, input: { reason: string; evidence: unknown }) => {
      const { item } = target;
      return deciding({ reviewId: item.review.id, evidenceSession: target.session }, () =>
        client
          .decideReview(item.review.id, {
            decision: {
              action: "reject",
              revision: item.review.pending.n,
              reason: input.reason,
              evidence: input.evidence,
            },
            commandId: crypto.randomUUID(),
          })
          .then(unpinAfter(item), revalidateAfterConflict(item.review.id, target))
          .then((result) => {
            closeRejecting(target);
            return result;
          }),
      );
    },
    { success: "Review rejected" },
  );
  const preview = useReadAction(async (reviewId: string, mediaId: string, signal: AbortSignal) => {
    try {
      return await client.fetchModerationMediaPreview(reviewId, mediaId, { signal });
    } catch (error) {
      if (signal.aborted) return undefined;
      throw error;
    }
  });
  const mediaDecision = useAction(
    (reviewId: string, mediaId: string, action: "reject" | "restore") =>
      client
        .moderateReviewMedia(reviewId, mediaId, action)
        .catch(revalidateAfterConflict(reviewId, null)),
    {
      success: (media) =>
        media.status === "rejected"
          ? "Media rejected"
          : media.status === "published"
            ? "Media published"
            : "Media restored",
    },
  );

  const queueData = tenantId !== null && queue.status === "ready" ? queue.data : null;
  useEffect(() => {
    if (highlightId === null) return;
    document
      .getElementById(`queue-item-${canonicalId(highlightId)}`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightId, queueData, pinned]);

  const inspectSeqRef = useRef(0);
  useEffect(
    () => () => {
      inspectSeqRef.current += 1;
    },
    [],
  );

  const inspect = (reviewId: string) => {
    const seq = ++inspectSeqRef.current;
    const ids = new Set((queueData ?? []).map((item) => canonicalId(item.review.id)));
    void resolveInspect(client, ids, reviewId, (item) => {
      if (inspectSeqRef.current !== seq) return;
      setFetchedPin(item);
      setPinnedReviewId(canonicalId(item.review.id));
    }).then((outcome) => {
      if (inspectSeqRef.current !== seq) return;
      if (outcome === "in_queue") {
        setHighlightId(canonicalId(reviewId));
      } else if (outcome === "pending") {
        queue.reload();
        setHighlightId(canonicalId(reviewId));
      } else if (outcome === "decided") {
        notify({
          tone: "warn",
          title: "That review is no longer in the queue",
          description: "That review was already reviewed. Find it under All reviews.",
        });
        setTab("published");
      } else {
        notify({ tone: "err", title: "Couldn't open that review" });
      }
    });
  };

  const [selection, setSelection] = useState<ReadonlyMap<string, number>>(new Map());
  const [capped, setCapped] = useState(false);
  const [bulkReason, setBulkReason] = useState<RejectionReason | "" | null>(null);
  const [bulkOutcome, setBulkOutcome] = useState<(BulkOutcome & { receivedAfter: number }) | null>(
    null,
  );
  useEffect(() => {
    // A replay can report an earlier rejection even after another moderator has undone it.
    // Never infer that from the pre-submit queue, a stale pin or an unsuccessful refresh.
    if (
      !bulkOutcome ||
      bulkOutcome.intent.action !== "reject" ||
      !queueData ||
      queue.refreshing ||
      queue.stale ||
      queue.settledFetchId <= bulkOutcome.receivedAfter
    )
      return;
    const pending = new Map(
      queueData.map(({ review }) => [canonicalId(review.id), review.pending.n]),
    );
    const succeeded = bulkOutcome.succeeded.map((row) =>
      row.canUndo &&
      !row.returned &&
      pending.get(canonicalId(row.reviewId)) === row.expectedRevision
        ? { ...row, returned: "queued" as const }
        : row,
    );
    if (succeeded.some((row, index) => row !== bulkOutcome.succeeded[index])) {
      setBulkOutcome({ ...bulkOutcome, succeeded });
    }
  }, [bulkOutcome, queueData, queue.refreshing, queue.stale, queue.settledFetchId]);
  const formatDate = useStoreTime();
  const products = useCatalogProducts();
  const productName = (id: string | null) =>
    id ? catalogName(products, id)?.trim() || "Product" : "Whole store";
  const [previewFailures, setPreviewFailures] = useState<ReadonlySet<string>>(new Set());
  const { location } = useStudio();
  const [query, setQuery] = useState("");
  const [flagged, setFlagged] = useState(false);
  const inspected = useRef<typeof location.target>(undefined);
  useEffect(() => {
    const target = location.target;
    if (queueData && target?.kind === "review" && inspected.current !== target) {
      inspected.current = target;
      setOverdueOnly(false);
      inspect(target.id);
    }
  }, [location.target, queueData]);
  const loadedReviews = queueData === null ? [] : withPinned(queueData, pinned);
  const [overdueOnly, setOverdueOnly] = useState(false);
  const overdue = new Set(
    (alerts.status === "ready" ? alerts.data : [])
      .filter((a) => a.active && a.kind === "decision_sla")
      .map((a) => canonicalId(a.reviewId)),
  );
  const overdueNames = loadedReviews
    .filter(({ review }) => overdue.has(canonicalId(review.id)))
    .map(({ review }) => review.authorDisplayName ?? "Anonymous");
  const filtering = overdueOnly && overdue.size > 0;
  useEffect(() => {
    if (alerts.status === "ready" && !overdue.size) setOverdueOnly(false);
  }, [alerts.status, overdue.size]);
  const shown = loadedReviews.filter(
    ({ review }) =>
      (!filtering || overdue.has(canonicalId(review.id))) &&
      (!flagged || review.pending.screening === "flagged") &&
      [review.pending.title, review.pending.body, review.authorDisplayName].some((v) =>
        v?.toLowerCase().includes(query.trim().toLowerCase()),
      ),
  );

  const decidable = shown.filter((item) => !awaitsOnlyMedia(item));
  const selectedItems = decidable.filter(
    ({ review }) => selection.get(canonicalId(review.id)) === review.pending.n,
  );
  const selected = new Set(selectedItems.map(({ review }) => canonicalId(review.id)));
  useEffect(() => {
    if (queueData === null || selected.size === selection.size) return;
    setSelection(new Map([...selection].filter(([id]) => selected.has(id))));
    setCapped(false);
    setBulkReason(null);
  }, [queueData, selected, selection]);
  const select = (items: readonly ModerationItem[]) => {
    setSelection(
      new Map(
        items
          .slice(0, MAX_BULK_SELECTION)
          .map(({ review }) => [canonicalId(review.id), review.pending.n]),
      ),
    );
    setCapped(items.length > MAX_BULK_SELECTION);
  };
  const toggleSelected = (item: ModerationItem) => {
    const id = canonicalId(item.review.id);
    select(
      selected.has(id)
        ? selectedItems.filter((other) => !sameId(other.review.id, id))
        : [...selectedItems, item],
    );
  };
  const selectAll = (all: boolean) => select(all ? decidable : []);
  const retry =
    bulkOutcome?.failed.filter(
      (row) =>
        unconfirmed(row.code) &&
        selected.has(canonicalId(row.reviewId)) &&
        selection.get(canonicalId(row.reviewId)) === row.expectedRevision,
    ) ?? [];
  const shownIds = new Set(shown.map((item) => canonicalId(item.review.id)));
  const offPage = new Set(
    bulkOutcome?.failed
      .filter((row) => unconfirmed(row.code) && !shownIds.has(canonicalId(row.reviewId)))
      .map((row) => row.reviewId),
  );
  const [checking, setChecking] = useState<ReviewCheck | null>(null);
  const openAttachments = (reviewId: string) => {
    setChecking(null);
    setPinnedReviewId(canonicalId(reviewId));
    setHighlightId(canonicalId(reviewId));
  };
  const bulk = useAction(
    (intent: BulkIntent, previous?: BulkOutcome, single?: BulkTarget) => {
      if (previous && single) return submitBulk(client, intent, [single], previous, "off_page");
      const targets = previous
        ? retry
        : selectedItems.map((item) => ({
            reviewId: item.review.id,
            expectedRevision: item.review.pending.n,
            title: item.review.pending.title || item.review.pending.body,
            label: reviewLabel(item),
          }));
      return submitBulk(client, intent, targets, previous);
    },
    {
      onSuccess: ({ outcome, decided }) => {
        setBulkOutcome({ ...outcome, receivedAfter: queue.currentFetchId() });
        setSelection((current) => new Map([...current].filter(([id]) => !decided.has(id))));
        setCapped(false);
        setBulkReason(null);
        setPinnedReviewId((current) =>
          current && decided.has(canonicalId(current)) ? null : current,
        );
      },
    },
  );
  const bulkBlocked =
    bulk.blocked || queue.refreshing || queue.stale || pinError || pendingDecisions.size > 0;

  const loadedCount = queueData === null ? 0 : queueData.length;
  const cut = loadedCount >= QUEUE_LIMIT;
  const counted = setup.status === "ready" ? setup.data.counts.pendingModeration : null;
  const waiting = cut && counted !== null ? Math.max(loadedCount, counted) : loadedCount;
  const hasMore = waiting > loadedCount || (cut && counted === null);
  const conflictInDialog = conflict !== null && rejecting?.session === conflict.evidenceSession;
  const pending = [...pendingDecisions.values()];
  const busyIds = new Set([
    ...pending.map((decision) => canonicalId(decision.reviewId)),
    ...(bulk.pending ? decidable.map((item) => canonicalId(item.review.id)) : []),
  ]);
  const rejectPending =
    rejecting !== null &&
    pending.some((decision) => decision.evidenceSession === rejecting.session);

  if (
    queue.status === "error" &&
    queue.error instanceof ReviewsAdminApiError &&
    queue.error.status === 403 &&
    queue.error.code !== "store_selection_required"
  )
    return <ReviewAccessGate reload={queue.reload} />;
  if (tenantId === null) return <p role="status">Waiting for store verification.</p>;
  return (
    <>
      {header}
      <ReviewTools>
        <ListControls
          label="Search loaded reviews"
          placeholder="Search reviews, titles or authors"
          query={query}
          onSearch={(q) => {
            setQuery(q);
            selectAll(false);
          }}
          filters={
            <label className="flex items-center justify-between">
              Only reviews with a concern
              <Switch
                checked={flagged}
                onCheckedChange={(v) => {
                  setFlagged(v);
                  selectAll(false);
                }}
              />
            </label>
          }
        >
          <ReviewFilters
            value="queue"
            onChange={(state) => (onFilter ? onFilter(state) : setTab("published"))}
          />
        </ListControls>
      </ReviewTools>
      <p className="text-[13px] leading-[18px] text-ds-dim">
        <span className="hidden sm:inline">Star ratings stay hidden until you decide.</span>
        <span className="sm:hidden">Stars stay hidden in Waiting to keep decisions fair.</span>
        {queueData !== null ? (
          <span className={hasMore ? "" : "sr-only"}>
            {" "}
            {formatCount(waiting)}
            {cut && counted === null ? "+" : ""} waiting
          </span>
        ) : null}
        {hasMore
          ? " · These are the first " +
            formatCount(loadedCount) +
            ". The rest follow as you decide."
          : null}
      </p>
      {overdue.size ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-ds-md border border-ds-line p-3 text-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <TriangleAlert aria-hidden className="size-4 text-ds-warning" />
            <span className="font-medium">
              {overdue.size === 1
                ? "1 decision is overdue"
                : overdue.size + " decisions are overdue"}
            </span>
            {overdueNames.map((name, i) => (
              <span
                key={i}
                className="text-[13px] leading-[18px] text-ds-muted [overflow-wrap:anywhere]"
              >
                {name}’s deadline passed.
              </span>
            ))}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setQuery("");
              setFlagged(false);
              selectAll(false);
              setOverdueOnly(!filtering);
            }}
          >
            {filtering ? "Show all" : "Show overdue"}
          </Button>
        </div>
      ) : null}
      <ResourceView resource={alerts} label="moderation alerts">
        {(all) => {
          const rows = all.filter(
            (a) =>
              !loadedReviews.some((item) => sameId(item.review.id, a.reviewId)) &&
              (!filtering || a.kind === "decision_sla"),
          );
          return rows.length ? (
            <div className="grid">
              {rows.map((a) => (
                <span
                  key={a.id}
                  data-alert-kind={a.kind}
                  className="inline-flex items-center gap-1 text-xs text-ds-muted"
                >
                  {ALERT_KIND_LABELS[a.kind]} · {productName(a.productId)} · Due{" "}
                  {formatDate(a.dueAt)} · Publication deadline {formatDate(a.deadlineAt)}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setQuery("");
                      setFlagged(false);
                      setOverdueOnly(false);
                      inspect(a.reviewId);
                    }}
                  >
                    Inspect review
                  </Button>
                </span>
              ))}
            </div>
          ) : null;
        }}
      </ResourceView>
      <div>
        {pinError || (conflictError && !conflictInDialog) ? (
          <div
            role="alert"
            data-pin-error=""
            className="mb-4 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm"
          >
            <p className="min-w-0 text-ds-foreground">
              We couldn't reload the review you opened. It may have been reviewed or changed.
            </p>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => (conflict ? reconcile(conflict) : setPinReload((n) => n + 1))}
            >
              Try again
            </Button>
          </div>
        ) : null}
        {bulkOutcome ? (
          <BulkOutcomeNotice
            key={bulkOutcome.commandId}
            selected={selected}
            outcome={bulkOutcome}
            retry={retry}
            offPage={offPage}
            onCheck={(target, trigger) => setChecking({ target, trigger, fetchId: queue.fetchId })}
            onAttachments={openAttachments}
            disabled={bulkBlocked || bulk.pending}
            onRetry={() => void bulk.run(bulkOutcome.intent, bulkOutcome)}
            onConfirm={(receipt) => {
              setBulkOutcome({
                ...bulkOutcome,
                succeeded: [...bulkOutcome.succeeded, receipt],
                failed: bulkOutcome.failed.filter((row) => !sameId(row.reviewId, receipt.reviewId)),
              });
              const id = canonicalId(receipt.reviewId);
              if (selection.get(id) === receipt.expectedRevision) {
                const remaining = new Map(selection);
                remaining.delete(id);
                setSelection(remaining);
                setCapped(false);
              }
            }}
            onUndo={(decisionId) =>
              setBulkOutcome(
                (current) =>
                  current && {
                    ...current,
                    succeeded: current.succeeded.map((row) =>
                      row.decisionId === decisionId ? { ...row, returned: "undone" } : row,
                    ),
                  },
              )
            }
            onRefresh={queue.reload}
            onDismiss={() => setBulkOutcome(null)}
          />
        ) : null}
        {checking &&
        checking.fetchId === queue.fetchId &&
        bulkOutcome?.failed.some((row) => row === checking.target) &&
        offPage.has(checking.target.reviewId) &&
        !bulkBlocked &&
        !bulk.pending ? (
          <CheckBulkReview
            intent={bulkOutcome.intent}
            check={checking}
            onAttachments={openAttachments}
            onCancel={() => setChecking(null)}
            onRetry={() => {
              setChecking(null);
              void bulk.run(bulkOutcome.intent, bulkOutcome, checking.target);
            }}
          />
        ) : null}
        <ResourceView resource={queue} label="the review queue">
          {() => (
            <>
              {decidable.length > 0 ? (
                <BulkBar
                  key={selectedItems.length ? "selected" : "empty"}
                  selected={selectedItems.length}
                  onPage={decidable.length}
                  capped={capped}
                  pending={bulk.pending}
                  disabled={bulkBlocked || retry.length > 0}
                  onSelectAll={selectAll}
                  onPublish={() => void bulk.run({ action: "publish" })}
                  onReject={setBulkReason}
                  onClear={() => selectAll(false)}
                />
              ) : null}
              <BlindQueueList
                filtered={Boolean(query.trim()) || flagged || filtering}
                alerts={alerts.status === "ready" ? alerts.data : []}
                formatDate={formatDate}
                productName={productName}
                deadlineDays={
                  setup.status === "ready" ? setup.data.publishPolicy.deadlineDays : undefined
                }
                previewFailures={previewFailures}
                inspect={inspect}
                items={shown}
                highlightId={highlightId}
                busyIds={busyIds}
                selected={selected}
                onToggleSelected={toggleSelected}
                previews={previews}
                onEscalate={
                  escalation.disabled
                    ? undefined
                    : (item, version, escalated) => void escalation.run(item, version, escalated)
                }
                onPublish={publish.blocked ? undefined : (item) => void publish.run(item)}
                onReject={reject.blocked ? undefined : openRejecting}
                onPreviewMedia={(reviewId, media) => {
                  const signal = fetches.begin(media.id);
                  void preview.run(reviewId, media.id, signal).then((result) => {
                    fetches.finish(media.id, signal);
                    if (signal.aborted) return;
                    const ok =
                      result !== undefined && show(media.id, result.bytes, result.contentType);
                    setPreviewFailures((prev) => {
                      const next = new Set(prev);
                      if (ok) next.delete(media.id);
                      else next.add(media.id);
                      return next;
                    });
                    if (!ok && result !== undefined)
                      notify({ tone: "warn", title: "This file type can't be previewed" });
                  });
                }}
                onMediaDecision={
                  mediaDecision.blocked
                    ? undefined
                    : (reviewId, mediaId, action) =>
                        void mediaDecision.run(reviewId, mediaId, action)
                }
              />
            </>
          )}
        </ResourceView>
      </div>

      <EvidenceDialog
        open={rejecting !== null}
        onOpenChange={(open) => {
          if (!open) setRejecting(null);
        }}
        title="Reject this review"
        description={
          rejecting?.item.published
            ? "Say what breaks your rules, and show where. The edit stays hidden, the original stays published and the buyer is not emailed."
            : "Say what breaks your rules, and show where. The review stays hidden and the buyer is not emailed."
        }
        quoteDescription={
          rejecting?.item.published
            ? "Choose a reason and show what supports it. Ratings are hidden in Waiting. The edit stays hidden, the original stays published and the buyer is not emailed."
            : "Choose a reason and show what supports it. Ratings are hidden in Waiting. The review stays hidden and the buyer is not emailed."
        }
        submitLabel="Reject review"
        reviewTitle={rejecting?.item.review.pending.title ?? null}
        reviewBody={rejecting?.item.review.pending.body ?? ""}
        flags={rejecting?.item.review.pending.flags ?? []}
        pending={rejectPending}
        disabled={reject.blocked}
        conflict={
          conflict && conflictInDialog && conflictError
            ? { reconciling, onRetry: () => reconcile(conflict) }
            : null
        }
        onSubmit={({ reason, evidence }) => {
          if (rejecting) void reject.run(rejecting, { reason, evidence });
        }}
      />

      {bulkReason !== null && selectedItems.length > 0 ? (
        <BulkRejectDialog
          initialReason={bulkReason}
          onOpenChange={(open) => {
            if (!open) setBulkReason(null);
          }}
          items={selectedItems}
          pending={bulk.pending}
          disabled={bulkBlocked || retry.length > 0}
          onSubmit={(reason) => void bulk.run({ action: "reject", reason })}
        />
      ) : null}
    </>
  );
}
function ScreeningStatus({ review }: { review: ModerationItem["review"] }) {
  const { pending } = review;
  return (
    <div className="flex flex-wrap gap-1.5">
      {review.heldBackAs ? <Badge tone="warn">{HELD_BACK_LABELS[review.heldBackAs]}</Badge> : null}
      <Badge tone={pending.screening === "flagged" ? "warn" : "neutral"}>
        {SCREENING_LABELS[pending.screening]}
      </Badge>
    </div>
  );
}

function ScreeningFlags({ pending }: { pending: ModerationItem["review"]["pending"] }) {
  return pending.flags.length > 0 ? (
    <div className="flex min-w-0 flex-wrap gap-1.5" aria-label="Screening flags">
      {pending.flags.map((flag) => (
        <Badge key={flag.id} tone={flag.status === "cleared" ? "neutral" : "warn"}>
          {FLAG_CHECK_LABELS[flag.check]}: {FLAG_STATUS_LABELS[flag.status]}
        </Badge>
      ))}
    </div>
  ) : null;
}
