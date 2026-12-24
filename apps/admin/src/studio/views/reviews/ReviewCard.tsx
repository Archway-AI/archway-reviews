import { Badge, type BadgeTone, Button } from "@archwayai/ui";
import { useState } from "react";
import type { AdminDecidedState } from "../../../client.ts";
import { RatingStars } from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";

/** Merchant words for the API states. `unpublished` reads as "Hidden": it is off the storefront. */
export const REVIEW_STATE_LABELS: Readonly<Record<AdminDecidedState, string>> = {
  published: "Published",
  unpublished: "Hidden",
  rejected: "Rejected",
};
export const REVIEW_STATE_TONES = {
  published: "ok",
  unpublished: "warn",
  rejected: "err",
} as const satisfies Record<AdminDecidedState, BadgeTone>;

/** Review bodies longer than this start collapsed behind "Read full review". */
export const CARD_BODY_LIMIT = 320;

const GID = /^gid:\/\/[^/]+\/([^/]+)\/([^/?#]+)/;

/** A short product label: "Whole store", "Product 123" for a platform GID, or the id as stored. */
export function productLabel(productId: string | null): string {
  if (productId === null) return "Whole store";
  const gid = GID.exec(productId);
  return gid ? `${gid[1]} ${gid[2]}` : productId;
}

function collapsed(body: string): string {
  const cut = body.slice(0, CARD_BODY_LIMIT);
  const space = cut.lastIndexOf(" ");
  return `${(space > CARD_BODY_LIMIT * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * One reviewed review in the All reviews feed. Clicking the card opens the drawer; the buttons are
 * the keyboard path. Ratings are allowed here because every item has already been reviewed.
 */
export function ReviewCard(props: {
  readonly item: DecidedItem;
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: ((item: DecidedItem) => void) | undefined;
  readonly onReply?: ((item: DecidedItem) => void) | undefined;
}) {
  const { item } = props;
  const [expanded, setExpanded] = useState(false);
  const long = item.body.length > CARD_BODY_LIMIT;
  const author = item.authorDisplayName ?? "Anonymous";
  const product = productLabel(item.productId);
  return (
    <article
      data-review-card={item.id}
      data-decided-row={item.id}
      aria-label={`Review by ${author}`}
      className="min-w-0 cursor-pointer space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4 transition-colors hover:border-ds-line-strong hover:bg-ds-subtle"
      onClick={() => props.onOpen?.(item)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5">
          <RatingStars rating={item.rating} />
          <span
            aria-hidden="true"
            className="text-sm font-semibold text-ds-foreground tabular-nums"
          >
            {item.rating.toFixed(1)}
          </span>
        </span>
        <Badge className="whitespace-nowrap" tone={REVIEW_STATE_TONES[item.state]}>
          {REVIEW_STATE_LABELS[item.state]}
        </Badge>
        {item.verifiedBuyer ? <Badge tone="ok">Verified buyer</Badge> : null}
        {item.affiliation !== "none" ? (
          <Badge tone="warn">{item.affiliation === "employee" ? "Employee" : "Affiliated"}</Badge>
        ) : null}
        {item.incentiveDisclosed ? <Badge tone="neutral">Incentive disclosed</Badge> : null}
        <span className="ml-auto text-xs whitespace-nowrap text-ds-muted tabular-nums">
          Reviewed {props.formatTime(item.decision.at)}
        </span>
      </div>

      <div className="min-w-0 space-y-1">
        {item.title ? (
          <h3 className="text-base font-semibold tracking-tight text-ds-foreground [overflow-wrap:anywhere]">
            {item.title}
          </h3>
        ) : null}
        <p
          data-review-body=""
          className="text-sm whitespace-pre-line text-ds-foreground [overflow-wrap:anywhere]"
        >
          {long && !expanded ? collapsed(item.body) : item.body}
        </p>
        {long ? (
          <button
            type="button"
            className="cursor-pointer rounded-ds-sm text-xs font-medium text-ds-muted underline-offset-2 hover:text-ds-foreground hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground"
            aria-expanded={expanded}
            onClick={(event) => {
              event.stopPropagation();
              setExpanded((open) => !open);
            }}
          >
            {expanded ? "Show less" : "Read full review"}
          </button>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-ds-muted">
        <span className="font-medium text-ds-foreground [overflow-wrap:anywhere]">{author}</span>
        <span aria-hidden="true">·</span>
        <span
          data-review-product=""
          title={item.productId ?? undefined}
          className="max-w-full min-w-0 truncate"
        >
          {product}
        </span>
        {item.attributes.map((attribute) => (
          <Badge key={attribute.attributeKey} tone="neutral" className="max-w-full">
            <span className="truncate">
              {attribute.attributeLabel}: {attribute.valueText}
            </span>
          </Badge>
        ))}
        {item.mediaCount > 0 ? (
          <Badge tone="neutral" className="tabular-nums">
            {plural(item.mediaCount, "photo or video", "photos or videos")}
          </Badge>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-ds-line pt-3">
        <Button
          size="sm"
          variant="secondary"
          onClick={(event) => {
            event.stopPropagation();
            props.onReply?.(item);
          }}
        >
          Reply
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={(event) => {
            event.stopPropagation();
            props.onOpen?.(item);
          }}
        >
          Details
        </Button>
        {item.replyCount > 0 ? (
          <span className="text-xs text-ds-muted tabular-nums">
            {plural(item.replyCount, "reply", "replies")}
          </span>
        ) : null}
      </div>
    </article>
  );
}
