import { useState } from "react";
import { Badge, Button, Checkbox } from "@archwayai/ui";
import { TriangleAlert } from "lucide-react";
import {
  type RemoderationAffiliation,
  type RemoderationConflictKind,
  type RemoderationItem,
  type RemoderationResolution,
  type RemoderationResolveResult,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { useAction, useLeadOnly, useResource, useStudio } from "../../runtime.tsx";
import { Mono, ResourceView, SectionCard, useStoreTime } from "../../ui.tsx";
import { LeadOnlyNotice } from "../LeadOnlyNotice.tsx";

/** The element id the import result links to. */
export const REMODERATION_ANCHOR = "overlap-conflicts";
export const REMODERATION_PAGE_SIZE = 50;

const number = new Intl.NumberFormat("en-US");

const KIND_LABELS: Readonly<Record<RemoderationConflictKind, string>> = {
  status: "Visibility",
  content: "Text",
  rating: "Star rating",
  reply: "Reply",
  multiple: "Several changes",
};

const ACTIONS: readonly { readonly id: RemoderationResolution; readonly label: string }[] = [
  { id: "keep_existing", label: "Keep existing" },
  { id: "accept_incoming", label: "Accept incoming" },
  { id: "hold_offline", label: "Hold offline" },
];

/** The exact line shown when a newer import replaced the conflict being resolved. */
export const SUPERSEDED_NOTICE =
  "This conflict was updated by a newer import or review edit — refreshed to the latest version";

/** The exact line shown when the review changed after the import opened the conflict. */
export const STALE_NOTICE =
  "This review changed after the import opened this conflict — refreshed to the latest version. Keep existing and Hold offline still work. Accept incoming stays blocked so the newer change is not overwritten.";

/** The exact line shown when a pending buyer edit must be decided before accepting incoming changes. */
export const PENDING_EDIT_NOTICE =
  "This review has a pending buyer edit waiting in the moderation queue. Decide that edit first before accepting incoming text or rating changes. Keep existing and Hold offline still work.";

type ConflictNotice = "stale" | "superseded" | "pending_edit";

const NOTICE_COPY: Readonly<Record<ConflictNotice, string>> = {
  stale: STALE_NOTICE,
  superseded: SUPERSEDED_NOTICE,
  pending_edit: PENDING_EDIT_NOTICE,
};

const NOTICE_BY_REASON: Readonly<Record<string, ConflictNotice>> = {
  remoderation_superseded: "superseded",
  stale_revision: "stale",
  pending_edit_requires_decision: "pending_edit",
};

/**
 * A 409 that means "the review moved on since you looked", not a failure to retry. The API answers
 * a stale revision with `stale_revision`, and a replaced item with `command_conflict` and a reason.
 */
function conflictNotice(error: unknown): ConflictNotice | null {
  if (!(error instanceof ReviewsAdminApiError) || error.status !== 409) return null;
  if (error.code === "stale_revision") return "stale";
  if (error.code !== "command_conflict") return null;
  const detail: unknown = error.detail;
  if (typeof detail !== "object" || detail === null) return null;
  const reason = (detail as { readonly reason?: unknown }).reason;
  return typeof reason === "string" ? (NOTICE_BY_REASON[reason] ?? null) : null;
}

const isSupersededConflict = (error: unknown): boolean => conflictNotice(error) !== null;

/**
 * The revision a resolution is pinned to. Accepting the export would overwrite the review, so it
 * is pinned to the revision the import saw. A legacy conflict opened before imports recorded that
 * revision has none, so accepting it is pinned to the live revision the lead just saw. Keeping or
 * holding offline is safe against any revision, so it is pinned to the live revision, and a
 * reloaded stale conflict can still be closed.
 */
function revisionFor(item: RemoderationItem, resolution: RemoderationResolution): number | null {
  const revision =
    resolution === "accept_incoming"
      ? (item.expectedReviewRevision ?? item.currentReviewRevision)
      : (item.currentReviewRevision ?? item.expectedReviewRevision);
  return typeof revision === "number" ? revision : null;
}

/**
 * Success copy for one resolved conflict, keyed on what actually happened to the review. Accepting
 * the export can leave a review live, offline, or back in the moderation queue, so the resolution
 * alone never decides the wording.
 */
const SUCCESS_COPY: ReadonlyMap<string, string> = new Map([
  ["keep_existing", "Kept the existing review."],
  ["state:pending", "Moved review to the moderation queue from the export."],
  ["state:unpublished", "Held review offline."],
  ["state:published", "Updated the live review from the export."],
]);

export function resolutionSuccessCopy(result: RemoderationResolveResult): string {
  const key =
    result.resolution === "keep_existing" ? result.resolution : `state:${result.reviewState}`;
  return SUCCESS_COPY.get(key) ?? `Review is now: ${stateLabel(result.reviewState)}.`;
}

const STATE_LABELS: Readonly<Record<string, string>> = {
  published: "Published",
  unpublished: "Hidden",
  hidden: "Hidden",
  pending: "Waiting for a decision",
  rejected: "Rejected",
  held: "Held offline",
  held_back: "Held offline",
  deleted: "Deleted",
};

export const stateLabel = (state: string): string =>
  STATE_LABELS[state] ?? state.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());

const REPLY_PUBLIC = "Public reply";
const REPLY_PRIVATE = "Private reply";
const REPLY_UNSPECIFIED = "Visibility unspecified — will stay private";
const REPLY_PUBLIC_KEPT_PRIVATE = "Public at source — will stay private on storefront";

const REPLY_PERMISSION_COPY: Readonly<Record<string, string>> = {
  public: REPLY_PUBLIC,
  private: REPLY_PRIVATE,
  email_only: REPLY_PRIVATE,
  unspecified: REPLY_UNSPECIFIED,
};

/** Prefers the permission the API states; an older API only sends the public flag. */
function replyVisibility(item: RemoderationItem): string {
  if (item.incomingReplyPermission === "public" && item.incomingReplyPublic === false)
    return REPLY_PUBLIC_KEPT_PRIVATE;
  if (item.incomingReplyPermission !== undefined)
    return (
      REPLY_PERMISSION_COPY[item.incomingReplyPermission ?? "unspecified"] ?? REPLY_UNSPECIFIED
    );
  if (item.incomingReplyPublic === null) return REPLY_UNSPECIFIED;
  return item.incomingReplyPublic ? REPLY_PUBLIC : REPLY_PRIVATE;
}

const humanize = (value: string): string => value.replaceAll("_", " ").trim();

/** Badge text for each disclosure part the export changed. Parts that did not change are absent. */
export function disclosureChanges(item: RemoderationItem): readonly string[] {
  if (item.incomingDisclosureChanged !== true) return [];
  const changes: string[] = [];
  const wasDisclosed = item.currentIncentiveDisclosed === true;
  const incentive = item.incomingIncentiveDisclosed;
  if (incentive === true && !wasDisclosed) {
    const kind = item.incomingIncentiveKind ? humanize(item.incomingIncentiveKind) : "";
    changes.push(`Incentive: ${kind || "disclosed"}`);
  } else if (incentive === true && wasDisclosed && item.incomingIncentiveKind) {
    changes.push(`Incentive changed to ${humanize(item.incomingIncentiveKind)}`);
  } else if (incentive === false && wasDisclosed) {
    changes.push("Incentive: removed");
  }
  const was: RemoderationAffiliation = item.currentAffiliation ?? "none";
  const affiliation = item.incomingAffiliation;
  if (affiliation != null && affiliation !== was) changes.push(`Affiliation: ${affiliation}`);
  if (changes.length > 0) return changes;
  return ["Disclosure changed"];
}

/** One line of the side-by-side comparison. Marked when the two sides differ. */
function Compare(props: {
  readonly label: string;
  readonly current: string | null;
  readonly incoming: string | null;
  readonly incomingNote?: string | undefined;
}) {
  const differs = (props.current ?? "") !== (props.incoming ?? "");
  const cell = "min-w-0 whitespace-pre-wrap text-[0.8125rem] leading-[1.125rem]";
  return (
    <div
      className="grid min-w-0 grid-cols-1 gap-1 py-2 sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)] sm:gap-3"
      data-compare={props.label}
      data-differs={differs ? "" : undefined}
    >
      <dt className="text-[0.8125rem] leading-[1.125rem] text-ds-muted">{props.label}</dt>
      <dd className={`${cell} text-ds-foreground`} data-side="current">
        {props.current ?? <span className="text-ds-dim">None</span>}
      </dd>
      <dd
        className={`${cell} ${differs ? "rounded-ds-sm bg-ds-hover px-1 text-ds-foreground" : "text-ds-muted"}`}
        data-side="incoming"
      >
        {props.incoming ?? <span className="text-ds-dim">None</span>}
        {props.incomingNote ? (
          <span className="block text-xs text-ds-muted">{props.incomingNote}</span>
        ) : null}
      </dd>
    </div>
  );
}

function ConflictCard(props: {
  readonly item: RemoderationItem;
  readonly selected: boolean;
  readonly locked: boolean;
  readonly busy: boolean;
  readonly onSelect: (selected: boolean) => void;
  readonly onResolve: (resolution: RemoderationResolution) => void;
}) {
  const time = useStoreTime();
  const { item } = props;
  const changes = disclosureChanges(item);
  return (
    <article
      data-remoderation-item={item.id}
      aria-label={`Conflict for ${item.authorName ?? "an anonymous review"} on ${item.productId}`}
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3"
    >
      <header className="flex min-w-0 flex-wrap items-center gap-2">
        <Checkbox
          checked={props.selected}
          disabled={props.locked || props.busy}
          aria-label="Select this conflict"
          onCheckedChange={(checked) => props.onSelect(checked === true)}
        />
        <span className="text-sm font-medium text-ds-foreground">
          {item.authorName ?? "Anonymous"}
        </span>
        <Badge tone="warn" data-conflict-kind={item.conflictKind}>
          {KIND_LABELS[item.conflictKind]}
        </Badge>
        <span className="text-xs text-ds-muted">
          Product <Mono>{item.productId}</Mono> · {time(item.createdAt)}
        </span>
      </header>
      <dl className="min-w-0 divide-y divide-ds-line">
        <div className="hidden gap-3 pb-1 text-xs font-medium text-ds-muted sm:grid sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]">
          <span />
          <span>In Archway now</span>
          <span>In the new export</span>
        </div>
        <Compare label="Title" current={item.currentTitle} incoming={item.incomingTitle} />
        <Compare label="Text" current={item.currentBody} incoming={item.incomingBody} />
        <Compare
          label="Visibility"
          current={stateLabel(item.currentState)}
          incoming={stateLabel(item.sourceStatusAfter)}
          incomingNote={
            item.sourceStatusBefore === item.sourceStatusAfter
              ? undefined
              : `Was ${stateLabel(item.sourceStatusBefore).toLowerCase()} in the earlier export`
          }
        />
        <Compare
          label="Reply"
          current={item.currentReplyBody}
          incoming={item.incomingReplyBody}
          incomingNote={item.incomingReplyBody === null ? undefined : replyVisibility(item)}
        />
      </dl>
      {changes.length > 0 ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-2"
          data-disclosure-changes=""
          aria-label="Disclosure changes in the export"
        >
          {changes.map((change) => (
            <Badge key={change} tone="warn" data-disclosure-badge="">
              {change}
            </Badge>
          ))}
        </div>
      ) : null}
      {item.incomingRatingChanged ? (
        <p
          data-rating-changed=""
          className="text-[0.8125rem] leading-[1.125rem] text-ds-foreground"
        >
          Star rating changed in vendor export
        </p>
      ) : null}
      {item.pendingEditAwaitingModeration &&
      (item.incomingRatingChanged ||
        item.incomingBody !== null ||
        item.sourceStatusAfter !== item.currentState) ? (
        <p
          data-pending-edit-warning=""
          className="text-[0.8125rem] leading-[1.125rem] text-ds-muted"
        >
          A buyer edit is waiting in the moderation queue. Decide that edit before accepting
          incoming text or rating changes.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {ACTIONS.map((action) => (
          <Button
            key={action.id}
            size="sm"
            variant={action.id === "keep_existing" ? "secondary" : "ghost"}
            disabled={props.locked || props.busy}
            onClick={() => props.onResolve(action.id)}
          >
            {action.label}
          </Button>
        ))}
      </div>
    </article>
  );
}

/**
 * Reviews a later import disagrees with. Archway keeps its own version until a lead decides.
 * Rating-blind (FTC 16 CFR 465): it says only whether the star rating changed, never the rating.
 */
export function RemoderationPanel() {
  const { client } = useStudio();
  const { locked } = useLeadOnly();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const page = useResource(`listRemoderation:${offset}`, () =>
    client.listRemoderation({ limit: REMODERATION_PAGE_SIZE, offset }),
  );
  const [notice, setNotice] = useState<ConflictNotice | null>(null);
  /** A moved-on conflict is shown inline, then the open list is reloaded and the selection dropped. */
  const refreshSuperseded = async <T,>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (caught) {
      const kind = conflictNotice(caught);
      if (kind) {
        setNotice(kind);
        setSelected(new Set());
        page.reload();
      }
      throw caught;
    }
  };
  const resolve = useAction(
    (item: RemoderationItem, resolution: RemoderationResolution) => {
      const revision = revisionFor(item, resolution);
      return refreshSuperseded(() =>
        revision === null
          ? client.resolveRemoderation(item.id, resolution)
          : client.resolveRemoderation(item.id, resolution, { expectedReviewRevision: revision }),
      );
    },
    {
      success: resolutionSuccessCopy,
      errorShownInline: isSupersededConflict,
      onSuccess: (result) => {
        setNotice(null);
        setSelected((prev) => new Set([...prev].filter((id) => id !== result.id)));
      },
    },
  );
  const bulk = useAction(
    (items: readonly RemoderationItem[], resolution: RemoderationResolution) => {
      const ids = items.map((item) => item.id);
      const revisions: Record<string, number> = {};
      for (const item of items) {
        const revision = revisionFor(item, resolution);
        if (revision !== null) revisions[item.id] = revision;
      }
      return refreshSuperseded(() =>
        Object.keys(revisions).length > 0
          ? client.bulkResolveRemoderation(ids, resolution, { expectedReviewRevisions: revisions })
          : client.bulkResolveRemoderation(ids, resolution),
      );
    },
    {
      success: (result) =>
        `${number.format(result.resolved)} ${result.resolved === 1 ? "conflict" : "conflicts"} resolved`,
      errorShownInline: isSupersededConflict,
      onSuccess: () => {
        setNotice(null);
        setSelected(new Set());
      },
    },
  );
  const busy = resolve.disabled || bulk.disabled;

  return (
    <section id={REMODERATION_ANCHOR} tabIndex={-1} aria-label="Overlap conflicts">
      <ResourceView resource={page} label="overlap conflicts">
        {({ items, totalOpen }) => {
          const onPage = items.map((item) => item.id);
          const chosen = items.filter((item) => selected.has(item.id));
          const allChosen = onPage.length > 0 && chosen.length === onPage.length;
          return (
            <SectionCard
              title="Overlap conflicts"
              badge={
                <Badge tone={totalOpen > 0 ? "warn" : "ok"} data-remoderation-open={totalOpen}>
                  {number.format(totalOpen)} open
                </Badge>
              }
              description="A later import disagrees with reviews already in Archway. Archway keeps its version on the storefront until you decide."
            >
              {locked ? (
                <LeadOnlyNotice>
                  Store lead permission is required to resolve overlap conflicts. Ask a store lead,
                  or sign in as the store owner.
                </LeadOnlyNotice>
              ) : null}
              {notice ? (
                <div
                  role="status"
                  data-remoderation-superseded={notice}
                  className="flex min-w-0 flex-wrap items-start gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-foreground"
                >
                  <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-ds-warning" />
                  <span className="min-w-0 flex-1">{NOTICE_COPY[notice]}</span>
                  <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>
                    Dismiss
                  </Button>
                </div>
              ) : null}
              {items.length === 0 ? (
                <p className="text-sm text-ds-muted">
                  No open conflicts. Every imported review matches what Archway holds.
                </p>
              ) : (
                <>
                  <div
                    className="flex min-w-0 flex-wrap items-center gap-2"
                    data-remoderation-bulk=""
                  >
                    <label className="flex items-center gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
                      <Checkbox
                        checked={allChosen}
                        disabled={locked || busy}
                        aria-label="Select every conflict on this page"
                        onCheckedChange={(checked) =>
                          setSelected(checked === true ? new Set(onPage) : new Set())
                        }
                      />
                      <span>
                        {chosen.length > 0
                          ? `${number.format(chosen.length)} selected`
                          : "Select all on this page"}
                      </span>
                    </label>
                    {ACTIONS.map((action) => (
                      <Button
                        key={action.id}
                        size="sm"
                        variant="secondary"
                        disabled={locked || busy || chosen.length === 0}
                        onClick={() => void bulk.run(chosen, action.id)}
                      >
                        {action.label} for selected
                      </Button>
                    ))}
                  </div>
                  <div className="min-w-0 space-y-3">
                    {items.map((item) => (
                      <ConflictCard
                        key={item.id}
                        item={item}
                        selected={selected.has(item.id)}
                        locked={locked}
                        busy={busy}
                        onSelect={(on) =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (on) next.add(item.id);
                            else next.delete(item.id);
                            return next;
                          })
                        }
                        onResolve={(resolution) => void resolve.run(item, resolution)}
                      />
                    ))}
                  </div>
                </>
              )}
              {offset > 0 || offset + items.length < totalOpen ? (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - REMODERATION_PAGE_SIZE))}
                  >
                    Previous
                  </Button>
                  <span className="text-xs text-ds-muted tabular-nums">
                    {number.format(offset + 1)}–{number.format(offset + items.length)} of{" "}
                    {number.format(totalOpen)}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={offset + items.length >= totalOpen}
                    onClick={() => setOffset(offset + REMODERATION_PAGE_SIZE)}
                  >
                    Next
                  </Button>
                </div>
              ) : null}
            </SectionCard>
          );
        }}
      </ResourceView>
    </section>
  );
}
