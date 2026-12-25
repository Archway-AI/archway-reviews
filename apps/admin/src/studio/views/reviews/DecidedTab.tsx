import { Badge, Button } from "@archwayai/ui";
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
import { type DrawerHold, ReviewDrawer } from "./ReviewDrawer.tsx";

export const DECIDED_PAGE_SIZE = 10;
/** Mirrors DECIDED_REVIEW_LIMITS.maxOffset (kept local so the browser bundle skips server code). */
export const DECIDED_MAX_OFFSET = 10_000;

export interface DecidedFilters {
  readonly state: AdminDecidedState | "all";
  readonly rating: 1 | 2 | 3 | 4 | 5 | "all";
  readonly productId: string;
  readonly search: string;
  readonly offset: number;
}

export const INITIAL_DECIDED_FILTERS: DecidedFilters = {
  state: "all",
  rating: "all",
  productId: "",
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

const excerpt = (text: string): string => (text.length > 120 ? `${text.slice(0, 117)}…` : text);

export function DecidedList(props: {
  readonly items: readonly DecidedItem[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: (item: DecidedItem) => void;
}) {
  if (props.items.length === 0)
    return <Empty title="No reviews match" description="Try a different filter or search." />;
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
              <th className="py-2 pr-3 font-medium">State</th>
              <th className="py-2 font-medium">Decided</th>
            </tr>
          </thead>
          <tbody>
            {props.items.map((item) => (
              <tr
                key={canonicalId(item.id)}
                data-decided-row={item.id}
                className="cursor-pointer border-t border-ds-line align-top hover:bg-ds-subtle"
                onClick={() => props.onOpen?.(item)}
              >
                <td className="py-2 pr-3 whitespace-nowrap">
                  <RatingStars rating={item.rating} />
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
                    {item.title ?? excerpt(item.body)}
                  </button>
                  {item.title ? (
                    <p className="text-xs text-ds-muted">{excerpt(item.body)}</p>
                  ) : null}
                </td>
                <td className="min-w-[7rem] py-2 pr-3 [overflow-wrap:normal]">
                  {item.authorDisplayName ?? "Anonymous"}
                </td>
                <td className="max-w-[13rem] py-2 pr-3 font-mono text-xs text-ds-muted [overflow-wrap:anywhere]">
                  {item.productId ?? "Whole store"}
                </td>
                <td className="py-2 pr-3 whitespace-nowrap">
                  <Badge className="whitespace-nowrap" tone={STATE_TONES[item.state]}>
                    {STATE_LABELS[item.state]}
                  </Badge>
                </td>
                <td className="py-2 whitespace-nowrap text-xs text-ds-muted tabular-nums">
                  {props.formatTime(item.decision.at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="min-w-0 space-y-3 md:hidden">
        {props.items.map((item) => (
          <li key={canonicalId(item.id)} data-decided-card={item.id} className="min-w-0">
            <button
              type="button"
              className="block w-full min-w-0 space-y-1.5 rounded-ds-md border border-ds-line bg-ds-card p-3 text-left"
              onClick={() => props.onOpen?.(item)}
            >
              <span className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <RatingStars rating={item.rating} />
                <Badge tone={STATE_TONES[item.state]}>{STATE_LABELS[item.state]}</Badge>
              </span>
              <span className="block text-sm font-medium text-ds-foreground [overflow-wrap:anywhere]">
                {item.title ?? excerpt(item.body)}
              </span>
              <span className="block text-xs text-ds-muted [overflow-wrap:anywhere]">
                {item.authorDisplayName ?? "Anonymous"} · {item.productId ?? "Whole store"}
              </span>
              <span className="block text-xs text-ds-muted tabular-nums">
                {props.formatTime(item.decision.at)}
              </span>
            </button>
          </li>
        ))}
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
  const knownProducts =
    resource.status === "ready"
      ? [
          ...new Set(
            resource.data.items.flatMap((item) => (item.productId ? [item.productId] : [])),
          ),
        ]
      : [];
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
      notify({ tone: "warn", title: "This review is no longer in Published & decided." });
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
      title="Published & decided"
      description="Reviews you have already decided on. Ratings are shown here."
    >
      <form
        className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(event) => {
          event.preventDefault();
          change({ search: searchDraft });
        }}
      >
        <Field label="State">
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={filters.state}
              onChange={(event) => change({ state: event.target.value as DecidedFilters["state"] })}
            >
              <option value="all">All</option>
              <option value="published">Published</option>
              <option value="rejected">Rejected</option>
              <option value="unpublished">Unpublished</option>
            </select>
          )}
        </Field>
        <Field label="Rating">
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={String(filters.rating)}
              onChange={(event) =>
                change({
                  rating:
                    event.target.value === "all"
                      ? "all"
                      : (Number(event.target.value) as 1 | 2 | 3 | 4 | 5),
                })
              }
            >
              <option value="all">All</option>
              {[1, 2, 3, 4, 5].map((n) => (
                <option key={n} value={n}>
                  {n} {n === 1 ? "star" : "stars"}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Product">
          {(id) => (
            <>
              <input
                id={id}
                list={`${id}-skus`}
                className={inputClass}
                placeholder="All products"
                value={filters.productId}
                onChange={(event) => change({ productId: event.target.value })}
              />
              <datalist id={`${id}-skus`}>
                {knownProducts.map((sku) => (
                  <option key={sku} value={sku} />
                ))}
              </datalist>
            </>
          )}
        </Field>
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
