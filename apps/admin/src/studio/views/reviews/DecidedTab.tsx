import { Badge, Button, SelectField } from "@archwayai/ui";
import { BadgeCheck, CornerDownRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  type AdminDecidedReview,
  type AdminDecidedReviewListOptions,
  type AdminDecidedReviewPage,
  type AdminDecidedState,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { canonicalId, sameId } from "../../../../../../src/domain/uuid.ts";
import { useMetaWrites, useResource, useStudio } from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import {
  Empty,
  Field,
  inputClass,
  RatingStars,
  ResourceView,
  SectionCard,
  useStoreTime,
} from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";
import { OffsetRecovery } from "./OffsetRecovery.tsx";
import { productLabel, visibleTitle } from "./product.ts";
import { ProductPicker } from "./ProductPicker.tsx";
import { type DrawerHold, ReviewDrawer } from "./ReviewDrawer.tsx";

export const DECIDED_PAGE_SIZE = 25;
/** Mirrors DECIDED_REVIEW_LIMITS.maxOffset (kept local so the browser bundle skips server code). */
export const DECIDED_MAX_OFFSET = 10_000;

export interface DecidedFilters {
  readonly state: AdminDecidedState | "all";
  readonly rating: 1 | 2 | 3 | 4 | 5 | "all";
  readonly subject: "product" | "store" | "all";
  readonly reply: "with" | "without" | "all";
  readonly productId: string;
  /** Shown on the product picker; the request sends only the ID. */
  readonly productName: string | null;
  readonly search: string;
  readonly offset: number;
}

export const INITIAL_DECIDED_FILTERS: DecidedFilters = {
  state: "published",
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
    ...(filters.state === "all" ? {} : { state: filters.state }),
    ...(productId === "" ? {} : { productId }),
    ...(filters.rating === "all" ? {} : { rating: filters.rating }),
    ...(filters.subject === "all" ? {} : { subject: filters.subject }),
    ...(filters.reply === "all" ? {} : { replied: filters.reply === "with" }),
    ...(search === "" ? {} : { search }),
    limit: DECIDED_PAGE_SIZE,
    offset: filters.offset,
  };
}

export const decidedReviewsKey = (filters: DecidedFilters): string =>
  `listDecidedReviews:${JSON.stringify(decidedOptions(filters))}`;

const STATE_LABELS: Readonly<Record<AdminDecidedState, string>> = {
  published: "Published",
  rejected: "Rejected",
  unpublished: "Unpublished",
};
const STATE_TONES = { published: "ok", rejected: "err", unpublished: "warn" } as const;

const STATE_FILTERS = [
  { id: "published", label: "Published" },
  { id: "rejected", label: "Rejected" },
  { id: "unpublished", label: "Unpublished" },
  { id: "all", label: "All" },
] as const satisfies readonly { id: DecidedFilters["state"]; label: string }[];

const STATE_TITLES: Readonly<Record<DecidedFilters["state"], string>> = {
  published: "Published reviews",
  rejected: "Rejected reviews",
  unpublished: "Reviews taken offline",
  all: "Every review with a decision",
};

const RATING_OPTIONS = [
  { value: "all", label: "All" },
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
];

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  request_email: "From a review request",
  onsite: "Written on your site",
  api: "Sent by another system",
  shop_app: "From the Shop app",
  import_judgeme: "Imported from Judge.me",
  import_okendo: "Imported from Okendo",
  import_trustpilot: "Imported from Trustpilot",
  import_powerreviews: "Imported from PowerReviews",
  import_yotpo: "Imported from Yotpo",
  import_loox: "Imported from Loox",
  import_junip: "Imported from Junip",
  import_klaviyo: "Imported from Klaviyo",
  import_reviewsio: "Imported from REVIEWS.io",
};

const opensToReply = (item: AdminDecidedReviewPage["items"][number]): boolean =>
  item.state === "published" && item.replyCount === 0;

export function DecidedList(props: {
  readonly items: readonly DecidedItem[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: (item: DecidedItem) => void;
}) {
  if (props.items.length === 0)
    return <Empty title="No reviews match" description="Try a different filter or search." />;
  return (
    <ul className="@container min-w-0 divide-y divide-ds-line border-y border-ds-line">
      {props.items.map((item) => (
        <li
          key={canonicalId(item.id)}
          data-decided-row={item.id}
          className="grid min-w-0 cursor-pointer gap-x-6 gap-y-3 py-4 text-sm hover:bg-ds-subtle @3xl:grid-cols-[14rem_minmax(0,1fr)_auto] @3xl:px-2"
          onClick={() => props.onOpen?.(item)}
        >
          <div className="min-w-0 space-y-0.5 text-xs text-ds-muted [overflow-wrap:anywhere]">
            <p className="flex items-center gap-1 text-sm font-medium text-ds-foreground">
              {item.authorDisplayName ?? "Anonymous"}
              {item.verifiedBuyer ? (
                <BadgeCheck
                  role="img"
                  aria-label="Verified buyer"
                  className="size-4 shrink-0 text-ds-accent"
                />
              ) : null}
            </p>
            <p className="text-ds-foreground">
              {item.productId ? productLabel(item.productId, item.productName) : "Whole store"}
            </p>
            {item.source && SOURCE_LABELS[item.source] ? <p>{SOURCE_LABELS[item.source]}</p> : null}
          </div>
          <div className="max-w-[70ch] min-w-0 space-y-1.5 [overflow-wrap:anywhere]">
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <RatingStars rating={item.rating} />
              <span className="text-xs text-ds-muted tabular-nums">
                {props.formatTime(item.submittedAt)}
              </span>
              {item.mediaCount > 0 ? (
                <span className="text-xs text-ds-muted">
                  {item.mediaCount} {item.mediaCount === 1 ? "picture" : "pictures"}
                </span>
              ) : null}
            </p>
            {visibleTitle(item.title, item.rating) ? (
              <p className="font-medium text-ds-foreground">{item.title}</p>
            ) : null}
            <p className="line-clamp-6 whitespace-pre-line text-ds-foreground">{item.body}</p>
            {item.latestReply ? (
              <div className="flex gap-2 rounded-ds-md bg-ds-accent-soft px-3 py-2">
                <CornerDownRight
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-ds-accent"
                />
                <div className="min-w-0 space-y-0.5">
                  <p className="text-xs font-medium text-ds-foreground">
                    {item.latestReply.shownOnSite ? "Your reply" : "Your reply, not on your site"}
                    <span className="font-normal text-ds-muted">
                      {" · "}
                      {props.formatTime(item.latestReply.createdAt)}
                    </span>
                  </p>
                  <p className="line-clamp-4 whitespace-pre-line text-ds-foreground">
                    {item.latestReply.body}
                  </p>
                </div>
              </div>
            ) : null}
          </div>
          <div className="flex items-start justify-between gap-3 @3xl:justify-end">
            <Badge className="whitespace-nowrap" tone={STATE_TONES[item.state]}>
              {STATE_LABELS[item.state]}
            </Badge>
            <Button
              size="sm"
              variant="secondary"
              aria-label={`${opensToReply(item) ? "Reply to" : "Open"} the review by ${item.authorDisplayName ?? "Anonymous"}`}
              onClick={(event) => {
                event.stopPropagation();
                props.onOpen?.(item);
              }}
            >
              {opensToReply(item) ? "Reply" : "Open"}
            </Button>
          </div>
        </li>
      ))}
    </ul>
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
  Object.hasOwn(STATE_LABELS, review.state);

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
});

export function DecidedTab() {
  const { client, notify } = useStudio();
  const formatTime = useStoreTime();
  const [filters, setFilters] = useState<DecidedFilters>(INITIAL_DECIDED_FILTERS);
  const [searchDraft, setSearchDraft] = useState("");
  const [history, setHistory] = useState<readonly number[]>([]);
  const [selected, setSelected] = useState<DrawerSession | null>(null);
  const metaWrites = useMetaWrites();
  const drawerSessionRef = useRef(0);
  const resource = useResource(decidedReviewsKey(filters), () =>
    client.listDecidedReviews(decidedOptions(filters)),
  );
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
  const previousPage = () => goTo(history.at(-1) ?? 0, history.slice(0, -1));
  const open = (item: DecidedItem) => setSelected({ item, session: ++drawerSessionRef.current });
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
      notify({ tone: "warn", title: "This review is no longer in this list." });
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
  const metaBusy = current !== null && metaWrites.isBusy(current.id, resource.settledFetchId);
  const hold: DrawerHold | null =
    unlisted === null || fresh
      ? null
      : settled
        ? { kind: "unreachable", onRetry: () => setAttempt((n) => n + 1) }
        : { kind: "checking" };
  const session = selected?.session;

  return (
    <SectionCard
      title={STATE_TITLES[filters.state]}
      badge={
        resource.status === "ready" ? (
          <Badge className="whitespace-nowrap tabular-nums">
            {resource.data.total.toLocaleString("en-US")}{" "}
            {resource.data.total === 1 ? "review" : "reviews"}
          </Badge>
        ) : null
      }
      description="Newest first. Open a review to answer it or to change your decision."
    >
      <div role="group" aria-label="Status" className="flex min-w-0 flex-wrap gap-2">
        {STATE_FILTERS.map((option) => (
          <Button
            key={option.id}
            size="sm"
            variant={filters.state === option.id ? "primary" : "secondary"}
            aria-pressed={filters.state === option.id}
            data-decided-state={option.id}
            onClick={() => change({ state: option.id })}
          >
            {option.label}
          </Button>
        ))}
      </div>
      <form
        className="@container min-w-0"
        onSubmit={(event) => {
          event.preventDefault();
          change({ search: searchDraft });
        }}
      >
        <div className="grid min-w-0 grid-cols-2 gap-3 @lg:grid-cols-3 @4xl:grid-cols-[7rem_8rem_9rem_minmax(0,1fr)_minmax(0,1fr)] @7xl:grid-cols-[7rem_8rem_9rem_minmax(0,32rem)_minmax(0,32rem)]">
          <Field label="Rating">
            {(id) => (
              <SelectField
                id={id}
                options={RATING_OPTIONS}
                value={String(filters.rating)}
                onValueChange={(value) =>
                  change({ rating: value === "all" ? "all" : (Number(value) as 1 | 2 | 3 | 4 | 5) })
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
                    change({ productId: product?.id ?? "", productName: product?.name ?? null })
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
                    placeholder="Words in the review"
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
      </form>

      <ResourceView resource={resource} label="reviews">
        {(page) => (
          <div className="min-w-0 space-y-3">
            <DecidedList items={page.items} formatTime={formatTime} onOpen={open} />
            <PaginationBar
              page={{
                total: page.total,
                offset: page.offset,
                limit: page.limit,
                count: page.items.length,
              }}
              onPrevious={previousPage}
              onNext={() => goTo(page.offset + Math.max(1, page.limit), [...history, page.offset])}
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
        onClose={() => setSelected((cur) => (cur?.session === session ? null : cur))}
      />
    </SectionCard>
  );
}
