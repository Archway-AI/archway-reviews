import { Badge, Button, SelectField } from "@archwayai/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type AdminDecidedReview,
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  type AdminDecidedState,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { canonicalId, isUuid, sameId } from "../../../../../../src/domain/uuid.ts";
import {
  canMutate,
  tenantBlock,
  useTenant,
  useMetaWrites,
  useResource,
  useSetupCounts,
  useStudio,
} from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import {
  Empty,
  Field,
  inputClass,
  Kpi,
  RatingStars,
  ResourceView,
  SectionCard,
  useStoreTime,
} from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";
import { OffsetRecovery } from "./OffsetRecovery.tsx";
import {
  REVIEW_STATE_LABELS,
  REVIEW_STATE_TONES,
  ReviewFeed,
  FollowUpBadges,
} from "./ReviewCard.tsx";
import { productLabel, visibleTitle } from "./product.ts";
import { ProductPicker } from "./ProductPicker.tsx";
import { BulkFollowUp } from "./BulkFollowUp.tsx";
import { FollowUpPanel } from "./FollowUpPanel.tsx";
import { RatingsExport } from "./RatingsExport.tsx";
import { SavedViews } from "./SavedViews.tsx";
import { type DrawerHold, ReviewDrawer } from "./ReviewDrawer.tsx";

export const DECIDED_PAGE_SIZE = 25;
/** Mirrors DECIDED_REVIEW_LIMITS.maxOffset (kept local so the browser bundle skips server code). */
export const DECIDED_MAX_OFFSET = 10_000;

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

const STATUS_CHIPS: readonly { readonly value: DecidedFilters["state"]; readonly label: string }[] =
  [
    { value: "all", label: "All" },
    { value: "published", label: "Published" },
    { value: "unpublished", label: REVIEW_STATE_LABELS.unpublished },
    { value: "rejected", label: "Rejected" },
  ];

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

const excerpt = (text: string): string => (text.length > 160 ? `${text.slice(0, 157)}…` : text);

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

export function DecidedList(props: {
  readonly items: readonly DecidedItem[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: (item: DecidedItem) => void;
  readonly onReply?: (item: DecidedItem) => void;
  readonly view?: DecidedView;
}) {
  if (props.items.length === 0)
    return <Empty title="No reviews match" description="Try a different filter or search." />;
  if ((props.view ?? "cards") === "cards") return <ReviewFeed {...props} />;
  return (
    <>
      <div className="hidden min-w-0 overflow-x-auto md:block">
        <table className="w-full min-w-[40rem] text-left text-sm">
          <thead className="text-xs text-ds-muted">
            <tr>
              <th className="py-2 pr-3 font-medium">Rating</th>
              <th className="py-2 pr-3 font-medium">Review</th>
              <th className="py-2 pr-3 font-medium">Author</th>
              <th className="py-2 pr-3 font-medium">Product</th>
              <th className="py-2 pr-3 font-medium">Status</th>
              <th className="py-2 font-medium">Reviewed</th>
            </tr>
          </thead>
          <tbody>
            {props.items.map((item) => {
              const title = visibleTitle(item.title, item.rating);
              return (
                <tr
                  key={canonicalId(item.id)}
                  data-decided-row={item.id}
                  className="cursor-pointer border-t border-ds-line align-top hover:bg-ds-subtle"
                  onClick={() => props.onOpen?.(item)}
                >
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5">
                      <RatingStars rating={item.rating} />
                      <span aria-hidden="true" className="text-xs font-semibold tabular-nums">
                        {item.rating.toFixed(1)}
                      </span>
                    </span>
                  </td>
                  <td className="min-w-0 py-2 pr-3 [overflow-wrap:anywhere]">
                    <button
                      type="button"
                      className="text-left font-medium text-ds-foreground hover:underline"
                      onClick={(event) => {
                        event.stopPropagation();
                        props.onOpen?.(item);
                      }}
                    >
                      {title ?? (excerpt(item.body) || "Rating only")}
                    </button>
                    {title ? <p className="text-xs text-ds-muted">{excerpt(item.body)}</p> : null}
                    <FollowUpBadges item={item} />
                  </td>
                  <td className="min-w-[7rem] py-2 pr-3 [overflow-wrap:normal]">
                    {item.authorDisplayName ?? "Anonymous"}
                  </td>
                  <td
                    title={item.productId ?? undefined}
                    className="max-w-[13rem] py-2 pr-3 text-xs text-ds-muted [overflow-wrap:anywhere]"
                  >
                    {productLabel(item.productId, item.productName)}
                  </td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <Badge className="whitespace-nowrap" tone={REVIEW_STATE_TONES[item.state]}>
                      {REVIEW_STATE_LABELS[item.state]}
                    </Badge>
                  </td>
                  <td className="py-2 whitespace-nowrap text-xs text-ds-muted tabular-nums">
                    {props.formatTime(item.submittedAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ul className="min-w-0 space-y-3 md:hidden">
        {props.items.map((item) => {
          const title = visibleTitle(item.title, item.rating);
          return (
            <li key={canonicalId(item.id)} data-decided-card={item.id} className="min-w-0">
              <button
                type="button"
                className="block w-full min-w-0 space-y-1.5 rounded-ds-md border border-ds-line bg-ds-card p-3 text-left"
                onClick={() => props.onOpen?.(item)}
              >
                <span className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <RatingStars rating={item.rating} />
                  <Badge tone={REVIEW_STATE_TONES[item.state]}>
                    {REVIEW_STATE_LABELS[item.state]}
                  </Badge>
                </span>
                <span className="block text-sm font-medium text-ds-foreground [overflow-wrap:anywhere]">
                  {title ?? (excerpt(item.body) || "Rating only")}
                </span>
                <span className="block text-xs text-ds-muted [overflow-wrap:anywhere]">
                  {item.authorDisplayName ?? "Anonymous"} ·{" "}
                  {productLabel(item.productId, item.productName)}
                </span>
                <span className="block text-xs text-ds-muted tabular-nums">
                  {props.formatTime(item.submittedAt)}
                </span>
                <FollowUpBadges item={item} />
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function PaginationBar(props: {
  readonly page: Pick<AdminDecidedReviewPage, "total" | "offset" | "limit"> & {
    readonly count: number;
  };
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  const { total, offset, limit, count } = props.page;
  const from = count === 0 ? 0 : offset + 1;
  const to = offset + count;
  const hasMore = offset + limit < total;
  const capped = hasMore && offset + limit > DECIDED_MAX_OFFSET;
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-sm">
      <span className="tabular-nums text-ds-muted">
        Showing {formatCount(from)} to {formatCount(to)} of {formatCount(total)}
      </span>
      <div className="flex gap-2">
        <Button size="sm" variant="secondary" disabled={offset <= 0} onClick={props.onPrevious}>
          Previous
        </Button>
        <Button size="sm" variant="secondary" disabled={!hasMore || capped} onClick={props.onNext}>
          Next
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
    <div data-reviews-summary="" className="grid min-w-0 grid-cols-2 gap-3 lg:grid-cols-4">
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

export function DecidedTab() {
  const tenant = useTenant();
  const { location, revision } = useStudio();
  const store = tenant.state === "verified" ? tenant.tenantId : tenant.state;
  const id = location.reviewId;
  if (location.route === "reviews" && location.tab === "published" && id && isUuid(id)) {
    const blocked = tenantBlock(tenant);
    if (blocked) return <Empty {...blocked} />;
    return <LinkedReview key={`${store}:${id}:${revision}`} reviewId={id} />;
  }
  return <StoreDecidedTab key={store} />;
}

/** Fetch one decided revision, independent of saved filters, pagination and cached list rows. */
function LinkedReview({ reviewId }: { reviewId: string }) {
  const { client, setTab, invalidate } = useStudio();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    client: typeof client;
    attempt: number;
    review: StillDecided | null;
  }>();
  useEffect(() => {
    let live = true;
    async function load() {
      // Let a discarded Strict Mode mount clean up before sending a request.
      await Promise.resolve();
      if (!live) return;
      let review: StillDecided | null = null;
      try {
        const item = await client.getDecidedReview(reviewId);
        if (
          isStillDecided(item) &&
          sameId(item.id, reviewId) &&
          sameId(item.decision.reviewId, reviewId)
        )
          review = item;
      } catch {
        // Keep private response details and the reason a target is unavailable out of the page.
      }
      if (live) setResult({ client, attempt, review });
    }
    void load();
    return () => {
      live = false;
    };
  }, [client, reviewId, attempt]);
  const review =
    result?.client === client && result.attempt === attempt ? result.review : undefined;
  return (
    <section aria-label="Linked review" data-linked-review="" className="min-w-0 space-y-4">
      <SectionCard
        title="Linked review"
        description={review?.productName}
        actions={
          <Button size="sm" variant="secondary" onClick={() => setTab("published")}>
            Back to all reviews
          </Button>
        }
      >
        {review === undefined ? (
          <p role="status">Loading review…</p>
        ) : review === null ? (
          <div className="space-y-2">
            <p role="alert">This review is unavailable.</p>
            <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={REVIEW_STATE_TONES[review.state]}>
                {REVIEW_STATE_LABELS[review.state]}
              </Badge>
              <RatingStars rating={review.revision.rating} />
            </div>
            {review.revision.title && <h3 className="font-semibold">{review.revision.title}</h3>}
            <p className="whitespace-pre-wrap">{review.revision.body}</p>
          </>
        )}
      </SectionCard>
      {review && typeof client.getReviewFollowUp === "function" && (
        <FollowUpPanel reviewId={reviewId} reloadList={invalidate} />
      )}
    </section>
  );
}

function StoreDecidedTab() {
  const verified = canMutate(useTenant());
  const { client, notify } = useStudio();
  const formatTime = useStoreTime();
  const [filters, setFilters] = useState<DecidedFilters>(INITIAL_DECIDED_FILTERS);
  const [searchDraft, setSearchDraft] = useState("");
  const [view, setView] = useState<DecidedView>("cards");
  const [history, setHistory] = useState<readonly number[]>([]);
  const [selected, setSelected] = useState<DrawerSession | null>(null);
  const metaWrites = useMetaWrites();
  // Never replace a selection or draft after the operator starts working.
  const interacted = useRef(false);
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
  const open = (item: DecidedItem, toReply = false) =>
    setSelected({ item, session: ++drawerSessionRef.current, toReply });
  const listPage = resource.status === "ready" ? resource.data : null;
  const listed = selected && listPage?.items.find((item) => sameId(item.id, selected.item.id));
  const unlisted = selected !== null && listPage !== null && listed === undefined ? selected : null;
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

  return (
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
      <ReviewsSummary
        matching={listPage?.total ?? null}
        filtered={activeFilters > 0}
        matchingFailed={resource.status === "error"}
      />
      <SectionCard
        title="All reviews"
        description="Browse published, hidden, and rejected reviews and reply to shoppers."
      >
        {verified &&
          listPage &&
          listPage.total > 0 &&
          typeof client.exportReviewRatings === "function" && (
            <RatingsExport
              client={client}
              options={decidedOptions(filters)}
              total={listPage.total}
            />
          )}
        <BulkFollowUp options={decidedOptions(filters)} page={listPage} />
        <SavedViews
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
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label="Status" className="flex min-w-0 flex-wrap gap-1.5">
            {STATUS_CHIPS.map((chip) => (
              <Button
                key={chip.value}
                size="sm"
                variant={filters.state === chip.value ? "primary" : "secondary"}
                aria-pressed={filters.state === chip.value}
                data-status-chip={chip.value}
                onClick={() => change({ state: chip.value })}
              >
                {chip.label}
              </Button>
            ))}
          </div>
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
                variant={view === option.value ? "primary" : "ghost"}
                aria-pressed={view === option.value}
                data-view-toggle={option.value}
                onClick={() => setView(option.value)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </div>
        <form
          className="@container min-w-0"
          onSubmit={(event) => {
            event.preventDefault();
            change({ search: searchDraft });
          }}
        >
          <div className="grid min-w-0 grid-cols-2 gap-3 @lg:grid-cols-3 @4xl:grid-cols-[8rem_8rem_9rem_minmax(0,1fr)_minmax(0,1.25fr)] @7xl:grid-cols-[8rem_8rem_9rem_minmax(0,28rem)_minmax(0,32rem)]">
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
            <div className="col-span-2 min-w-0 @lg:col-span-3 @4xl:col-span-1">
              <Field label="Search">
                {(id) => (
                  <div className="flex min-w-0 gap-2">
                    <input
                      id={id}
                      className={inputClass}
                      maxLength={120}
                      placeholder="Search reviews, titles, or authors..."
                      value={searchDraft}
                      onChange={(event) => setSearchDraft(event.target.value)}
                    />
                    <Button type="submit" size="md" variant="secondary">
                      Search
                    </Button>
                  </div>
                )}
              </Field>
            </div>
          </div>
          <details className="mt-2 text-sm">
            <summary className="cursor-pointer">More filters</summary>
            <div className="mt-2 grid grid-cols-1 gap-3 @lg:grid-cols-2 @4xl:grid-cols-4">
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
              <Field label="Escalation">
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
                onClick={() =>
                  change({ products: filters.productId, productId: "", productName: null })
                }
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
          </details>
        </form>
        {activeFilters > 0 ? (
          <div
            data-active-filters={activeFilters}
            className="flex min-w-0 flex-wrap items-center gap-2"
          >
            <span className="text-sm text-ds-muted tabular-nums">
              {activeFilters} {activeFilters === 1 ? "filter" : "filters"} on
            </span>
            {filters.reply === "private" ? (
              <span className="text-sm text-ds-muted">
                No replies are marked for site display. Check email delivery separately.
              </span>
            ) : filters.reply === "site" ? (
              <span className="text-sm text-ds-muted">
                At least one reply is marked for display when the review is published.
              </span>
            ) : null}
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}

        <ResourceView resource={resource} label="reviews">
          {(page) => (
            <div className="min-w-0 space-y-3">
              <DecidedList
                items={page.items}
                formatTime={formatTime}
                view={view}
                onOpen={(item) => open(item)}
                onReply={(item) => open(item, true)}
              />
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
            </div>
          )}
        </ResourceView>
        {resource.status === "error" ? (
          <OffsetRecovery
            offset={filters.offset}
            onPrevious={previousPage}
            onFirstPage={() => goTo(0, [])}
          />
        ) : null}
        <ReviewDrawer
          item={current}
          hold={hold}
          listUnavailable={listUnavailable || resource.refreshing}
          metadataHold={
            unlisted !== null || listUnavailable
              ? "unavailable"
              : resource.refreshing || metaBusy
                ? "refreshing"
                : null
          }
          listFetchGen={listFetchGen}
          onMetaWriteStart={metaWrites.start}
          onMetaWriteEnd={metaWrites.end}
          reloadList={resource.reload}
          startInReply={selected?.toReply === true}
          onClose={() => setSelected((cur) => (cur?.session === session ? null : cur))}
        />
      </SectionCard>
    </div>
  );
}
