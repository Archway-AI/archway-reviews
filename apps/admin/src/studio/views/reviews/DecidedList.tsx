import { Badge, DataTable } from "@archwayai/ui";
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
      rows={props.items}
      rowId={(item) => canonicalId(item.id)}
      rowLabel={(item) => visibleTitle(item.title, item.rating) ?? excerpt(item.body)}
      {...(props.onOpen ? { onOpen: props.onOpen } : {})}
      state={props.loading ? "loading" : props.items.length ? "ready" : "nothing"}
      loadingRows={8}
      message={
        props.loading ? "Loading reviews…" : "No reviews match. Try a different filter or search."
      }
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
            !props.latest && !props.currentId && visibleTitle(item.title, item.rating) ? (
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
        { id: "date", label: "Date", cell: (item) => props.formatTime(item.submittedAt) },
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
