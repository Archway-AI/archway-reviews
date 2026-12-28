import { Badge, Button, DataTable } from "@archwayai/ui";
import { canonicalId } from "../../../../../../src/domain/uuid.ts";
import { Empty, RatingStars } from "../../ui.tsx";
import type { DecidedView } from "./DecidedTab.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";
import {
  REVIEW_STATE_LABELS,
  REVIEW_STATE_TONES,
  ReviewCard,
  FollowUpBadges,
} from "./ReviewCard.tsx";
import { productLabel, visibleTitle } from "./product.ts";
const excerpt = (text: string): string => (text.length > 160 ? `${text.slice(0, 157)}…` : text);

export function DecidedList(props: {
  readonly items: readonly DecidedItem[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: (item: DecidedItem) => void;
  readonly onReply?: (item: DecidedItem) => void;
  readonly loading?: boolean;
  readonly latest?: boolean;
  readonly publishedOnly?: boolean;
  readonly view?: DecidedView;
  readonly currentId?: string | undefined;
}) {
  if (props.loading)
    return (
      <div role="status" className="divide-y divide-ds-line rounded-ds-lg border border-ds-line">
        <span className="sr-only">Loading reviews…</span>
        {Array.from({ length: 9 }, (_, index) => (
          <div
            key={index}
            aria-hidden
            className="flex h-14 items-center gap-6 px-4 motion-safe:animate-pulse"
          >
            <div className="size-8 rounded-ds-sm bg-ds-line" />
            <div className="min-w-0 flex-1 space-y-2">
              <div
                className="h-3 rounded bg-ds-line"
                style={{ width: ["34%", "45%", "51%"][index % 3] }}
              />
              <div className="h-2.5 w-1/4 rounded bg-ds-line" />
            </div>
            <div className="h-3 w-[8%] rounded bg-ds-line" />
            <div className="h-3 w-[6%] rounded bg-ds-line" />
          </div>
        ))}
      </div>
    );
  if (props.items.length === 0 && props.view !== "table")
    return <Empty title="No reviews match" description="Try a different filter or search." />;
  if ((props.view ?? "cards") === "cards")
    return (
      <ul className="min-w-0 space-y-3" data-review-feed="">
        {props.items.map((item) => (
          <li key={canonicalId(item.id)} className="min-w-0">
            <ReviewCard
              item={item}
              formatTime={props.formatTime}
              onOpen={props.onOpen}
              onReply={props.onReply}
              interactive={Boolean(props.onOpen || props.onReply)}
            />
          </li>
        ))}
      </ul>
    );
  const customerColumn = {
    id: "author",
    label: "Customer",
    phone: "secondary" as const,
    cell: (item: DecidedItem) => <TableName name={item.authorDisplayName ?? "Anonymous"} />,
  };
  const productColumn = {
    id: "product",
    label: "Product",

    cell: (item: DecidedItem) => (
      <TableName name={productLabel(item.productId, item.productName)} />
    ),
  };
  return (
    <DataTable<DecidedItem>
      label={props.latest ? "Latest reviews" : "Reviews"}
      {...(props.currentId ? { currentId: canonicalId(props.currentId) } : {})}
      {...(props.onOpen && !props.latest && !props.publishedOnly
        ? {
            pageKey: JSON.stringify(props.items.map((item) => item.id)),
            selectionActions: (rows: readonly DecidedItem[]) => (
              <Button size="sm" variant="secondary" onClick={() => props.onOpen?.(rows[0]!)}>
                {rows.length === 1 ? "Open review" : "Open first review"}
              </Button>
            ),
          }
        : {})}
      rows={props.items}
      rowId={(item) => canonicalId(item.id)}
      rowLabel={(item) => visibleTitle(item.title, item.rating) ?? excerpt(item.body)}
      {...(props.onOpen ? { onOpen: props.onOpen } : {})}
      state={props.items.length ? "ready" : "nothing"}
      message="No reviews match. Try a different filter or search."
      keyboardNavigation
      columns={[
        {
          id: "rating",
          label: "Rating",
          phone: "value",
          cell: (item) => <RatingStars rating={item.rating} />,
        },
        {
          id: "review",
          label: props.latest ? "Latest reviews" : "Review",
          phone: "primary",
          width: props.currentId ? "25%" : "34%",
          cell: (item) => (
            <span
              data-decided-row={item.id}
              title={visibleTitle(item.title, item.rating) ?? item.body}
              className="block min-w-0 max-w-full whitespace-normal"
            >
              <span className="line-clamp-2 [overflow-wrap:anywhere]">
                {visibleTitle(item.title, item.rating) ?? excerpt(item.body)}
              </span>
              <FollowUpBadges item={item} />
            </span>
          ),
          detail: (item) =>
            !props.latest &&
            !props.currentId &&
            !props.publishedOnly &&
            visibleTitle(item.title, item.rating) ? (
              <span className="line-clamp-1">{excerpt(item.body)}</span>
            ) : null,
        },
        ...(props.latest ? [productColumn, customerColumn] : [customerColumn, productColumn]),
        ...(props.latest || props.publishedOnly
          ? []
          : [
              {
                id: "status",
                label: "Status",
                phone: "state" as const,
                cell: (item: DecidedItem) => (
                  <Badge tone={REVIEW_STATE_TONES[item.state]}>
                    {REVIEW_STATE_LABELS[item.state]}
                  </Badge>
                ),
              },
            ]),
        {
          id: "date",
          label: "Date",
          cell: (item) => (
            <span className={props.publishedOnly ? "text-ds-muted" : undefined}>
              {props.formatTime(item.submittedAt)}
            </span>
          ),
        },
      ]}
    />
  );
}

function TableName({ name }: { name: string }) {
  return (
    <span
      tabIndex={0}
      title={name}
      className="block truncate focus:whitespace-normal focus:break-words"
    >
      {name}
    </span>
  );
}
