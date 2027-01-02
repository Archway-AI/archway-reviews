import { useCallback } from "react";
import { inputClass } from "../../ui.tsx";

import { Search, Star, TriangleAlert } from "lucide-react";
import { ReviewAccessGate } from "./ReviewAccessGate.tsx";
import { useLeaveDraft } from "../../DraftGuard.tsx";
import { ReviewFilters } from "./ReviewFilters.tsx";
import { EmptyState, Button, SelectField, ListControls, Disclosure } from "@archwayai/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type AdminDecidedReview,
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  type AdminDecidedState,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
} from "../../../client.ts";
import { canonicalId, sameId } from "../../../../../../src/domain/uuid.ts";
import {
  canMutate,
  useTenant,
  useMetaWrites,
  useResource,
  useSetupCounts,
  useStudio,
} from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import { Field, Kpi, ResourceView, useStoreTime } from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";
import { OffsetRecovery } from "./OffsetRecovery.tsx";
import { REVIEW_STATE_LABELS, ReviewCard } from "./ReviewCard.tsx";
import { DecidedList } from "./DecidedList.tsx";
export { DecidedList };
import { ProductPicker } from "./ProductPicker.tsx";
import { BulkFollowUp } from "./BulkFollowUp.tsx";
import { RatingsExport } from "./RatingsExport.tsx";
import { SavedViews } from "./SavedViews.tsx";
import { type DrawerHold, ReviewDrawer } from "./ReviewDrawer.tsx";

export const DECIDED_PAGE_SIZE = 25;
/** Mirrors DECIDED_REVIEW_LIMITS.maxOffset (kept local so the browser bundle skips server code). */
export const DECIDED_MAX_OFFSET = 10_000;
/** Mirrors DECIDED_REVIEW_LIMITS.maxSearchChars and maxLimit. */
const DECIDED_MAX_SEARCH_CHARS = 120;
const DECIDED_MAX_LIMIT = 100;

import {
  isReplyScope,
  type ExtraReviewFilters,
  type SavedReviewView,
} from "../../../../../../src/domain/review-views.ts";
import { validTag } from "../../../../../../src/domain/review-follow-up.ts";
import { SOURCE_LABELS } from "./sources.ts";
export interface DecidedFilters extends ExtraReviewFilters {
  readonly state: AdminDecidedState | "all";
  readonly rating: 1 | 2 | 3 | 4 | 5 | "all";
  readonly subject: "product" | "store" | "all";
  readonly reply: SavedReviewView["filters"]["reply"];
  readonly productId: string;
  /** Shown on the product picker; the request sends only the ID. */
  readonly productName: string | null;
  readonly search: string;
  readonly offset: number;
}

export const INITIAL_DECIDED_FILTERS: DecidedFilters = {
  state: "all",
  rating: "all",
  subject: "all",
  reply: "all",
  productId: "",
  productName: null,
  search: "",
  offset: 0,
};

export function decidedOptions(filters: DecidedFilters): AdminDecidedReviewListOptions {
  const productId = filters.productId.trim();
  const search = filters.search.trim();
  return {
    ...(filters.source ? { source: filters.source } : {}),
    ...(filters.tag ? { tag: filters.tag } : {}),
    ...(filters.assignment ? { assignment: filters.assignment } : {}),
    ...(filters.escalation ? { escalation: filters.escalation } : {}),
    ...(filters.buyer ? { buyer: filters.buyer } : {}),
    ...(filters.media ? { media: filters.media } : {}),
    ...(filters.from ? { from: filters.from } : {}),
    ...(filters.through ? { through: filters.through } : {}),
    ...(filters.products ? { products: filters.products } : {}),
    ...(filters.state === "all" ? {} : { state: filters.state }),
    ...(productId === "" ? {} : { productId }),
    ...(filters.rating === "all" ? {} : { rating: filters.rating }),
    ...(filters.subject === "all" ? {} : { subject: filters.subject }),
    ...(filters.reply === "all"
      ? {}
      : {
          replied: isReplyScope(filters.reply) ? filters.reply : filters.reply === "with",
        }),
    ...(search === "" ? {} : { search }),
    limit: DECIDED_PAGE_SIZE,
    offset: filters.offset,
  };
}

export const decidedReviewsKey = (filters: DecidedFilters): string =>
  `listDecidedReviews:${JSON.stringify(decidedOptions(filters))}`;

export type DecidedView = "cards" | "table";

const RATING_OPTIONS = [
  { value: "all", label: "All ratings" },
  ...[5, 4, 3, 2, 1].map((n) => ({ value: String(n), label: n === 1 ? "1 star" : `${n} stars` })),
];
const SUBJECT_OPTIONS = [
  { value: "all", label: "All" },
  { value: "product", label: "Products" },
  { value: "store", label: "Store" },
];
const REPLY_OPTIONS = [
  { value: "all", label: "All" },
  { value: "without", label: "No reply yet" },
  { value: "with", label: "Replied" },
  { value: "site", label: "Site reply" },
  { value: "private", label: "Private only" },
];

/** How many filters narrow the list. An unsubmitted search draft does not count. */
export function activeFilterCount(filters: DecidedFilters): number {
  return [
    filters.source,
    filters.from,
    filters.through,
    filters.media,
    filters.tag,
    filters.assignment,
    filters.escalation,
    filters.buyer,
    filters.products,
    filters.state !== "all",
    filters.rating !== "all",
    filters.subject !== "all",
    filters.reply !== "all",
    filters.productId.trim() !== "",
    filters.search.trim() !== "",
  ].filter(Boolean).length;
}

export function PaginationBar(props: {
  readonly page: Pick<AdminDecidedReviewPage, "total" | "offset" | "limit"> & {
    readonly count: number;
  };
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  const { total, offset, limit, count } = props.page;

  const to = offset + count;
  const hasMore = offset + limit < total;
  const capped = hasMore && offset + limit > DECIDED_MAX_OFFSET;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
      <span className="tabular-nums text-[13px] text-ds-muted">
        {formatCount(to)} of {formatCount(total)}
      </span>
      <div className="flex gap-2">
        {offset > 0 ? (
          <Button size="sm" variant="secondary" onClick={props.onPrevious}>
            Previous
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" disabled={!hasMore || capped} onClick={props.onNext}>
          Show more
        </Button>
      </div>
      {capped ? (
        <p role="note" className="w-full text-xs text-ds-muted">
          Narrow your filters to browse beyond the first 10,000 results.
        </p>
      ) : null}
    </div>
  );
}

interface DrawerSession {
  readonly item: DecidedItem;
  readonly session: number;
  /** Opened from a card's Reply button: the drawer starts in the reply box. */
  readonly toReply: boolean;
}

/** The outcome of reloading a drawer's review after it left the list page, for one refresh cycle. */
interface Revalidation {
  readonly page: AdminDecidedReviewPage;
  readonly session: number;
  readonly attempt: number;
  /** Null when the reload failed for a reason other than the review leaving the list. */
  readonly review: StillDecided | null;
}

type StillDecided = AdminDecidedReview & { readonly state: AdminDecidedState };

const isStillDecided = (review: AdminDecidedReview): review is StillDecided =>
  Object.hasOwn(REVIEW_STATE_LABELS, review.state);

const isGone = (error: unknown): boolean =>
  error instanceof ReviewsAdminApiError &&
  (error.status === 404 || (error.status === 409 && error.code === "review_undecided"));

const fromReview = (item: DecidedItem, review: StillDecided): DecidedItem => ({
  ...item,
  state: review.state,
  revisionN: review.revision.n,
  rating: review.revision.rating,
  title: review.revision.title,
  body: review.revision.body,
  decision: {
    id: review.decision.id,
    kind: review.decision.action,
    reason: review.decision.reason,
    at: review.decision.at,
    actorRole: review.decision.actor.role,
  },
  flags: review.flags,
  replyCount: review.replyCount,
  unconfirmedEmail: review.unconfirmedEmail,
});

/** The longest start of `text` a decided-list search takes, cut between characters. */
function searchPrefix(text: string): string {
  let prefix = "";
  for (const char of text.trim()) {
    if (prefix.length + char.length > DECIDED_MAX_SEARCH_CHARS) break;
    prefix += char;
  }
  return prefix.trim();
}

/**
 * A linked review that is not on the first page. Its detail proves it is still decided; a
 * search on its own words then finds its list row, which carries the buyer and product facts
 * the detail lacks. Null when it is not decided or the row cannot be found.
 */
async function findLinkedReview(
  client: ReviewsAdminClient,
  reviewId: string,
): Promise<DecidedItem | null> {
  const review = await client.getDecidedReview(reviewId);
  if (!sameId(review.id, reviewId) || !isStillDecided(review)) return null;
  const search = searchPrefix(review.revision.body) || searchPrefix(review.revision.title ?? "");
  if (search === "") return null;
  const page = await client.listDecidedReviews({ search, limit: DECIDED_MAX_LIMIT });
  const row = page.items.find((item) => sameId(item.id, reviewId));
  return row ? fromReview(row, review) : null;
}

/** Store-wide numbers above the feed. Each shows "-" until its source loads. */
function ReviewsSummary(props: {
  readonly matching: number | null;
  readonly filtered: boolean;
  readonly matchingFailed: boolean;
}) {
  const { setTab } = useStudio();
  const counts = useSetupCounts();
  const pending = counts?.pendingModeration ?? null;
  const questions = counts?.pendingQuestions ?? null;
  return (
    <div data-reviews-summary="" className="metric-rows">
      <Kpi label="Decided" value={counts?.decidedReviews} />
      <Kpi label="Rejected" value={counts?.rejectedReviews} />
      <Kpi label="Hidden" value={counts?.hiddenReviews} />
      <Kpi
        label="Matching reviews"
        value={props.matching}
        caption={props.filtered ? "With your filters" : "Published, hidden, and rejected"}
        unavailableLabel={props.matchingFailed ? "Couldn't load" : "Loading"}
      />
      <Kpi
        label="Needs review"
        value={pending}
        caption={pending === 0 ? "All caught up" : "Waiting for your decision"}
        action={
          pending !== null && pending > 0 ? (
            <Button size="sm" variant="secondary" onClick={() => setTab("queue")}>
              Review now
            </Button>
          ) : null
        }
      />
      <Kpi
        label="Published"
        value={counts?.publishedReviews ?? null}
        caption="Live on your store"
      />
      <Kpi
        label="Questions waiting"
        value={questions}
        caption="Customer Q&A"
        action={
          questions !== null && questions > 0 ? (
            <Button size="sm" variant="secondary" onClick={() => setTab("qa")}>
              Answer
            </Button>
          ) : null
        }
      />
    </div>
  );
}

function TagFilter({ tag, onApply }: { tag: string; onApply: (value: string) => void }) {
  const [text, setText] = useState(tag);
  const value = text.trim().normalize("NFC").toLowerCase();
  const invalid = !!value && !validTag(value);
  return (
    <Field label="Tag" error={invalid ? "Enter one tag, using hyphens for spaces." : null}>
      {(id) => (
        <div className="flex gap-1">
          <input
            id={id}
            maxLength={32}
            className={inputClass}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (!invalid) onApply(value);
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={invalid}
            onClick={() => {
              if (value === tag && tag) {
                setText("");
                onApply("");
              } else onApply(value);
            }}
          >
            {tag && value === tag ? "Remove tag filter" : "Apply tag"}
          </Button>
        </div>
      )}
    </Field>
  );
}

type TabProps = { header?: React.ReactNode; initialState?: DecidedFilters["state"] };
export function DecidedTab(props: TabProps = {}) {
  const tenant = useTenant();
  return (
    <StoreDecidedTab
      {...props}
      key={tenant.state === "verified" ? tenant.tenantId : tenant.state}
    />
  );
}
function StoreDecidedTab({
  header,
  initialState = "all",
}: { header?: React.ReactNode; initialState?: DecidedFilters["state"] } = {}) {
  const {
    client,
    notify,
    navigate,
    session: { shopifyEmbedded },
    location: { target },
  } = useStudio();
  const formatTime = useStoreTime();
  const [filters, setFilters] = useState<DecidedFilters>({
    ...INITIAL_DECIDED_FILTERS,
    state: initialState,
  });
  const [searchDraft, setSearchDraft] = useState("");
  const [view, setView] = useState<DecidedView>("table");
  const [history, setHistory] = useState<readonly number[]>([]);
  const [selected, setSelected] = useState<DrawerSession | null>(null);
  const metaWrites = useMetaWrites();
  // Never replace a selection or draft after the operator starts working.
  const verified = canMutate(useTenant());
  const [viewsAlert, setViewsAlert] = useState<HTMLDivElement | null>(null);
  const interacted = useRef(!!target || initialState !== "all");
  const applyDefault = useCallback((v: SavedReviewView) => {
    if (interacted.current) return;
    setView(v.layout);
    setFilters({ ...INITIAL_DECIDED_FILTERS, ...v.filters });
  }, []);
  const drawerSessionRef = useRef(0);
  const listKey = decidedReviewsKey(filters);
  const resource = useResource(listKey, () => client.listDecidedReviews(decidedOptions(filters)));
  useEffect(() => {
    if (resource.settledFetchId > 0) {
      metaWrites.settleListFetch(resource.settledFetchId);
    }
  }, [metaWrites, resource.settledFetchId]);
  const listFetchGen = useMemo(
    () => ({ current: resource.currentFetchId, settled: resource.settledFetchId }),
    [resource.currentFetchId, resource.settledFetchId],
  );
  const goTo = (offset: number, nextHistory: readonly number[]) => {
    setHistory(nextHistory);
    setFilters((all) => ({ ...all, offset }));
  };
  const change = (patch: Partial<DecidedFilters>) => {
    setHistory([]);
    setFilters((all) => ({ ...all, ...patch, offset: 0 }));
  };
  const clearFilters = () => {
    setHistory([]);
    setSearchDraft("");
    setFilters(INITIAL_DECIDED_FILTERS);
  };
  const activeFilters = activeFilterCount(filters);
  const previousPage = () => goTo(history.at(-1) ?? 0, history.slice(0, -1));
  const leave = useLeaveDraft();
  const open = (item: DecidedItem, toReply = false) =>
    leave(() => setSelected({ item, session: ++drawerSessionRef.current, toReply }));
  const listPage = resource.status === "ready" ? resource.data : null;
  const [missing, setMissing] = useState(false);
  const pendingOpen = useRef<string | null>(null);
  const linkTarget = useRef(target);
  linkTarget.current = target;
  useEffect(() => {
    setMissing(false);
    if (!target) return;
    interacted.current = true;
    setHistory([]);
    setSelected(null);
    pendingOpen.current = target.kind === "review" ? target.id : null;
    const search = target.kind === "review" ? target.query : "";
    setSearchDraft(search);
    setFilters({
      ...INITIAL_DECIDED_FILTERS,
      search,
      ...(target.kind === "product" ? { productId: target.id, productName: target.name } : {}),
    });
  }, [target]);
  useEffect(() => {
    if (
      !listPage ||
      !pendingOpen.current ||
      target?.kind !== "review" ||
      filters.search !== target.query
    )
      return;
    const item = listPage.items.find((row) => sameId(row.id, target.id));
    pendingOpen.current = null;
    if (item) {
      open(item);
      return;
    }
    const linked = target;
    findLinkedReview(client, linked.id).then(
      (found) => {
        if (linkTarget.current !== linked) return;
        if (found) open(found);
        else setMissing(true);
      },
      () => {
        if (linkTarget.current === linked) setMissing(true);
      },
    );
  }, [listPage, target, filters.search]);
  useEffect(() => {
    if (searchDraft === filters.search) return;
    const timer = setTimeout(() => change({ search: searchDraft }), 300);
    return () => clearTimeout(timer);
  }, [searchDraft, filters.search]);
  const listed = selected && listPage?.items.find((item) => sameId(item.id, selected.item.id));
  const [forceRead, setForceRead] = useState<number | null>(null);
  const unlisted =
    selected && listPage && (!listed || forceRead === selected.session) ? selected : null;
  const [revalidation, setRevalidation] = useState<Revalidation | null>(null);
  const [attempt, setAttempt] = useState(0);
  const unlistedId = unlisted?.item.id;
  const unlistedSession = unlisted?.session;
  useEffect(() => {
    if (unlistedId === undefined || unlistedSession === undefined || listPage === null) return;
    let live = true;
    const record = (review: StillDecided | null) =>
      setRevalidation({ page: listPage, session: unlistedSession, attempt, review });
    const gone = () => {
      setSelected((cur) => (cur?.session === unlistedSession ? null : cur));
      notify({ tone: "warn", title: "This review is no longer in All reviews." });
    };
    client.getDecidedReview(unlistedId).then(
      (review) => {
        if (!live) return;
        if (!sameId(review.id, unlistedId) || !sameId(review.decision.reviewId, unlistedId)) {
          record(null);
        } else if (isStillDecided(review)) record(review);
        else gone();
      },
      (error: unknown) => {
        if (!live) return;
        if (isGone(error)) gone();
        else record(null);
      },
    );
    return () => {
      live = false;
    };
  }, [attempt, client, listPage, notify, unlistedId, unlistedSession]);
  const settled =
    unlisted &&
    revalidation?.page === listPage &&
    revalidation.session === unlisted.session &&
    revalidation.attempt === attempt
      ? revalidation
      : null;
  const fresh = unlisted && settled?.review ? fromReview(unlisted.item, settled.review) : null;
  const latest = fresh ?? listed ?? selected?.item ?? null;
  const current = latest && { ...latest, id: canonicalId(latest.id) };
  const listUnavailable = resource.status !== "ready" || resource.stale;
  const metaBusy = current !== null && metaWrites.isBusy(current.id, resource.settledFetchId);
  const hold: DrawerHold | null =
    unlisted === null || fresh
      ? null
      : settled
        ? { kind: "unreachable", onRetry: () => setAttempt((n) => n + 1) }
        : { kind: "checking" };
  const session = selected?.session;

  if (
    resource.status === "error" &&
    resource.error instanceof ReviewsAdminApiError &&
    resource.error.status === 403 &&
    resource.error.code !== "store_selection_required"
  )
    return <ReviewAccessGate reload={resource.reload} />;
  const savedViews = (
    <Disclosure
      summary={<span className="text-sm">Filters and saved views</span>}
      className="summary-card"
    >
      <SavedViews
        alertTarget={viewsAlert}
        client={client}
        onDefault={applyDefault}
        initial={INITIAL_DECIDED_FILTERS}
        filters={filters}
        draft={searchDraft}
        layout={view}
        apply={(next, layout) => {
          const firstPage = { ...next, offset: 0 };
          setSearchDraft(next.search);
          setView(layout);
          setHistory([]);
          setFilters(firstPage);
          if (decidedReviewsKey(firstPage) === listKey) resource.reload();
        }}
      />
      <div className="mt-2 grid grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-4">
        <div role="group" aria-label="Layout" className="flex gap-1.5">
          {(
            [
              { value: "cards", label: "Cards" },
              { value: "table", label: "Compact table" },
            ] as const
          ).map((option) => (
            <Button
              key={option.value}
              size="sm"
              variant={view === option.value ? "secondary" : "ghost"}
              aria-pressed={view === option.value}
              data-view-toggle={option.value}
              onClick={() => setView(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <Field label="Rating">
          {(id) => (
            <SelectField
              id={id}
              options={RATING_OPTIONS}
              value={String(filters.rating)}
              onValueChange={(value) =>
                change({
                  rating: value === "all" ? "all" : (Number(value) as 1 | 2 | 3 | 4 | 5),
                })
              }
            />
          )}
        </Field>
        <Field label="Status">
          {(id) => (
            <SelectField
              id={id}
              value={filters.state}
              options={[
                { value: "all", label: "All" },
                { value: "published", label: "Published" },
                { value: "rejected", label: "Rejected" },
                { value: "unpublished", label: "Hidden" },
              ]}
              onValueChange={(state) => change({ state: state as DecidedFilters["state"] })}
            />
          )}
        </Field>
        <Field label="About">
          {(id) => (
            <SelectField
              id={id}
              options={SUBJECT_OPTIONS}
              value={filters.subject}
              onValueChange={(value) => change({ subject: value as DecidedFilters["subject"] })}
            />
          )}
        </Field>
        <Field label="Reply">
          {(id) => (
            <SelectField
              id={id}
              options={REPLY_OPTIONS}
              value={filters.reply}
              onValueChange={(value) => change({ reply: value as DecidedFilters["reply"] })}
            />
          )}
        </Field>
        <Field label="Assignment">
          {(id) => (
            <SelectField
              id={id}
              value={filters.assignment ?? "all"}
              options={[
                { value: "all", label: "Any assignment" },
                { value: "mine", label: "Assigned to me" },
                { value: "assigned", label: "Assigned" },
                { value: "unassigned", label: "Unassigned" },
              ]}
              onValueChange={(value) => {
                const { assignment: old, ...rest } = filters;
                void old;
                setHistory([]);
                setFilters({
                  ...rest,
                  offset: 0,
                  ...(value === "mine" || value === "assigned" || value === "unassigned"
                    ? { assignment: value }
                    : {}),
                });
              }}
            />
          )}
        </Field>
        <Field label="Escalation status">
          {(id) => (
            <SelectField
              id={id}
              value={filters.escalation ?? "all"}
              options={[
                { value: "all", label: "Any escalation" },
                { value: "open", label: "Escalated" },
                { value: "none", label: "No escalation" },
              ]}
              onValueChange={(value) => {
                const { escalation: old, ...rest } = filters;
                void old;
                setHistory([]);
                setFilters({
                  ...rest,
                  offset: 0,
                  ...(value === "open" || value === "none" ? { escalation: value } : {}),
                });
              }}
            />
          )}
        </Field>
        <TagFilter
          key={filters.tag ?? ""}
          tag={filters.tag ?? ""}
          onApply={(tag) => change({ tag })}
        />
        <Field label="Source">
          {(id) => (
            <SelectField
              id={id}
              value={filters.source || "all"}
              options={[
                { value: "all", label: "Any source" },
                ...Object.entries(SOURCE_LABELS).map(([value, label]) => ({ value, label })),
              ]}
              onValueChange={(source) => change({ source: source === "all" ? "" : source })}
            />
          )}
        </Field>
        <Field label="Media">
          {(id) => (
            <SelectField
              id={id}
              value={filters.media ?? "all"}
              options={[
                { value: "all", label: "Any media" },
                { value: "with", label: "With media" },
                { value: "without", label: "Without media" },
                { value: "image", label: "With photos" },
                { value: "video", label: "With video" },
              ]}
              onValueChange={(media) => {
                const { media: old, ...rest } = filters;
                void old;
                setHistory([]);
                setFilters({
                  ...rest,
                  offset: 0,
                  ...(media === "image" ||
                  media === "video" ||
                  media === "with" ||
                  media === "without"
                    ? { media }
                    : {}),
                });
              }}
            />
          )}
        </Field>
        <Field label="Buyer verification">
          {(id) => (
            <SelectField
              id={id}
              value={filters.buyer ?? "all"}
              options={[
                { value: "all", label: "All buyers" },
                { value: "verified", label: "Verified purchase" },
                { value: "other", label: "No verified purchase" },
              ]}
              onValueChange={(buyer) => {
                const { buyer: old, ...rest } = filters;
                void old;
                setHistory([]);
                setFilters({
                  ...rest,
                  offset: 0,
                  ...(buyer === "verified" || buyer === "other" ? { buyer } : {}),
                });
              }}
            />
          )}
        </Field>
        <Field label="Submitted from (UTC)">
          {(id) => (
            <input
              type="date"
              id={id}
              className={inputClass}
              max={filters.through || undefined}
              value={filters.from ?? ""}
              onChange={(e) => change({ from: e.target.value })}
            />
          )}
        </Field>
        <Field label="Through (UTC)">
          {(id) => (
            <input
              type="date"
              id={id}
              className={inputClass}
              min={filters.from || undefined}
              value={filters.through ?? ""}
              onChange={(e) => change({ through: e.target.value })}
            />
          )}
        </Field>
      </div>
      {filters.productId && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => change({ products: filters.productId, productId: "", productName: null })}
        >
          Start a product list
        </Button>
      )}
      {filters.products && (
        <div className="flex flex-wrap items-center gap-2 py-2">
          <span>Product IDs</span>
          {filters.products.split(",").map((id) => (
            <Button
              type="button"
              size="sm"
              key={id}
              variant="secondary"
              aria-label={"Remove product " + id}
              onClick={() =>
                change({
                  products:
                    filters.products
                      ?.split(",")
                      .filter((x) => x !== id)
                      .join(",") ?? "",
                })
              }
            >
              {id} ×
            </Button>
          ))}
          {filters.products.split(",").length < 20 && (
            <ProductPicker
              id="more-review-products"
              value={null}
              pageReviews={listPage?.items ?? []}
              onChange={(p) => {
                if (p)
                  change({
                    products: [...new Set([...filters.products!.split(","), p.id])].join(","),
                  });
              }}
            />
          )}
        </div>
      )}
      {verified &&
        listPage &&
        listPage.total > 0 &&
        typeof client.exportReviewRatings === "function" && (
          <RatingsExport client={client} options={decidedOptions(filters)} total={listPage.total} />
        )}
      <BulkFollowUp options={decidedOptions(filters)} page={listPage} />
    </Disclosure>
  );
  return (
    <>
      <div
        className="contents"
        onClickCapture={() => {
          interacted.current = true;
        }}
        onInputCapture={() => {
          interacted.current = true;
        }}
        onKeyDownCapture={() => {
          interacted.current = true;
        }}
      >
        {header}
        <div ref={setViewsAlert} className="empty:hidden" />
        <div className="min-w-0">
          <ListControls
            key={session}
            query={searchDraft}
            label="Search reviews"
            placeholder="Search reviews, titles or authors"
            onSearch={(text) => setSearchDraft(text.slice(0, 120))}
            filters={
              <div className="min-w-0 space-y-4">
                {shopifyEmbedded ? savedViews : null}
                <div className="col-span-2 min-w-0 @lg:col-span-3 @4xl:col-span-1">
                  <Field label="Product">
                    {(id) => (
                      <ProductPicker
                        id={id}
                        value={
                          filters.productId === ""
                            ? null
                            : { id: filters.productId, name: filters.productName }
                        }
                        pageReviews={listPage?.items ?? []}
                        onChange={(product) =>
                          change({
                            products: "",
                            productId: product?.id ?? "",
                            productName: product?.name ?? null,
                          })
                        }
                      />
                    )}
                  </Field>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!activeFilters && !searchDraft}
                  onClick={clearFilters}
                >
                  Clear filters
                </Button>
                {listPage?.items[0] ? (
                  <div data-card-preview="" className="space-y-2">
                    <h3 className="text-sm font-medium">Cards view</h3>
                    <ReviewCard
                      item={listPage.items[0]}
                      formatTime={formatTime}
                      onOpen={(item) => open(item)}
                      onReply={(item) => open(item, true)}
                    />
                  </div>
                ) : null}
              </div>
            }
          >
            <ReviewFilters value={filters.state} onChange={(state) => change({ state })} />
          </ListControls>
          {!shopifyEmbedded ? savedViews : null}
        </div>
        {filters.reply === "private" ? (
          <span className="text-sm text-ds-muted">
            No replies are marked for site display. Check email delivery separately.
          </span>
        ) : filters.reply === "site" ? (
          <span className="text-sm text-ds-muted">
            At least one reply is marked for display when the review is published.
          </span>
        ) : null}
        {activeFilters > 0 &&
        !(shopifyEmbedded && filters.state === "published" && activeFilters === 1) &&
        !(missing && activeFilters === 1 && filters.search) &&
        (listPage?.items.length !== 0 || filters.offset > 0) ? (
          <div
            data-active-filters={activeFilters}
            className="flex min-w-0 flex-wrap items-center gap-2"
          >
            <span className="text-sm text-ds-muted tabular-nums">
              {activeFilters} {activeFilters === 1 ? "filter" : "filters"} on
            </span>
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}
        {missing ? (
          <p
            role="status"
            className="rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-[13px] leading-[18px] text-ds-muted"
          >
            <TriangleAlert aria-hidden className="mr-2 inline size-4 text-ds-danger" />{" "}
            <strong className="font-medium text-ds-foreground">
              The review link could not be opened.
            </strong>{" "}
            Here are your search results.
          </p>
        ) : null}
        {resource.status === "error" ? (
          <div role="alert" className="grid min-h-80 place-items-center text-center">
            <div className="space-y-3">
              <TriangleAlert className="mx-auto size-5" />
              <h2 className="font-medium">Reviews did not load</h2>
              <p>Try again to reconnect to Reviews.</p>
              <Button variant="primary" onClick={resource.reload}>
                Try again
              </Button>
            </div>
          </div>
        ) : resource.status === "loading" && view === "table" ? (
          <DecidedList loading items={[]} view="table" formatTime={formatTime} />
        ) : (
          <ResourceView resource={resource} label="reviews">
            {(page) => (
              <div className="min-w-0 space-y-3">
                {page.items.length === 0 && page.offset > 0 ? (
                  <>
                    <div
                      role="status"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"
                    >
                      <span>
                        <TriangleAlert className="inline size-4 text-ds-danger" />{" "}
                        <strong>That page is no longer available.</strong> Your search and filters
                        will stay in place.
                      </span>
                      <Button size="sm" onClick={() => goTo(0, [])}>
                        Back to first page
                      </Button>
                    </div>
                    <div className="overflow-x-auto rounded-ds-md border border-ds-line">
                      <table className="w-full text-left text-sm text-ds-muted">
                        <thead>
                          <tr>
                            {["Rating", "Review", "Customer", "Product", "Status", "Date"].map(
                              (label) => (
                                <th
                                  scope="col"
                                  className="whitespace-nowrap px-3 py-2 font-medium"
                                  key={label}
                                >
                                  {label}
                                </th>
                              ),
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td colSpan={6} className="p-4 text-center">
                              No reviews on this page
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : page.items.length === 0 && !activeFilters && page.offset === 0 ? (
                  <EmptyState
                    icon={<Star />}
                    title="No reviews yet"
                    description="Ask your recent customers, or bring the reviews you already have from another app."
                    primaryLabel="Request reviews"
                    onPrimary={() => navigate("collect")}
                    secondaryLabel="Import reviews"
                    onSecondary={() => navigate("catalog", { tab: "importers" })}
                  />
                ) : !page.items.length && activeFilters > 0 && page.offset === 0 ? (
                  <EmptyState
                    data-active-filters={activeFilters}
                    icon={<Search />}
                    title="No reviews match"
                    description="Try a different filter or search."
                  >
                    <Button variant="secondary" size="sm" onClick={clearFilters}>
                      Clear search
                    </Button>
                  </EmptyState>
                ) : (
                  <DecidedList
                    items={page.items}
                    formatTime={formatTime}
                    view={view}
                    currentId={current?.id}
                    publishedOnly={shopifyEmbedded && filters.state === "published"}
                    onOpen={(item) => open(item)}
                    onReply={(item) => open(item, true)}
                  />
                )}
                {page.items.length > 0 && page.total > 0 ? (
                  <PaginationBar
                    page={{
                      total: page.total,
                      offset: page.offset,
                      limit: page.limit,
                      count: page.items.length,
                    }}
                    onPrevious={previousPage}
                    onNext={() =>
                      goTo(page.offset + Math.max(1, page.limit), [...history, page.offset])
                    }
                  />
                ) : null}
              </div>
            )}
          </ResourceView>
        )}
        {resource.status === "error" ? (
          <OffsetRecovery
            offset={filters.offset}
            onPrevious={previousPage}
            onFirstPage={() => goTo(0, [])}
          />
        ) : null}
        <ReviewDrawer
          reloadList={resource.reload}
          listHold={
            resource.refreshing || resource.status === "loading"
              ? "checking"
              : listUnavailable
                ? "unavailable"
                : undefined
          }
          onReloadItem={() => {
            if (selected) {
              setForceRead(selected.session);
              setAttempt((n) => n + 1);
            }
          }}
          item={current}
          hold={hold}
          metadataHold={
            unlisted !== null || resource.status !== "ready" || resource.stale
              ? "unavailable"
              : resource.refreshing || metaBusy
                ? "refreshing"
                : null
          }
          listFetchGen={listFetchGen}
          onMetaWriteStart={metaWrites.start}
          onMetaWriteEnd={metaWrites.end}
          startInReply={selected?.toReply === true}
          onClose={() => leave(() => setSelected((cur) => (cur?.session === session ? null : cur)))}
        />
        <Disclosure
          className="summary-card"
          summary={<span className="text-sm">Totals across this store</span>}
        >
          <ReviewsSummary
            matching={listPage?.total ?? null}
            filtered={activeFilters > 0}
            matchingFailed={resource.status === "error"}
          />
        </Disclosure>
      </div>
    </>
  );
}
