import { Badge, type BadgeTone, Button } from "@archwayai/ui";
import { canonicalId } from "../../../../../../src/domain/uuid.ts";
import { CornerDownRight } from "lucide-react";
import { useState } from "react";
import type { AdminDecidedState } from "../../../client.ts";
import { RatingStars } from "../../ui.tsx";
import type { DecidedItem } from "./DrawerSections.tsx";
import { productLabel, visibleTitle } from "./product.ts";
import { SOURCE_LABELS } from "./sources.ts";

export { productLabel } from "./product.ts";

/** Merchant words for the API states. `unpublished` reads as "Hidden": it is off the storefront. */
export const REVIEW_STATE_LABELS: Readonly<Record<AdminDecidedState, string>> = {
  published: "Published",
  unpublished: "Hidden",
  rejected: "Rejected",
};
export const REVIEW_STATE_TONES = {
  published: "ok",
  unpublished: "idle",
  rejected: "idle",
} as const satisfies Record<AdminDecidedState, BadgeTone>;

/** Review bodies longer than this start collapsed behind "Read full review". */
export const CARD_BODY_LIMIT = 320;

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
export function FollowUpBadges({ item }: { item: DecidedItem }) {
  const team = item.followUp;
  if (!team || (!team.escalated && !team.assigned && !team.tags.length)) return null;
  return (
    <span className="flex flex-wrap gap-1 text-xs" aria-label="Team status">
      {team.escalated && <Badge tone="warn">Escalated</Badge>}
      {team.assigned && <Badge tone="neutral">Assigned</Badge>}
      {team.tags.map((tag) => (
        <Badge key={tag} tone="neutral">
          {tag}
        </Badge>
      ))}
    </span>
  );
}

export function ReviewCard(props: {
  readonly item: DecidedItem;
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: ((item: DecidedItem) => void) | undefined;
  readonly onReply?: ((item: DecidedItem) => void) | undefined;
  readonly interactive?: boolean | undefined;
}) {
  const { item } = props;
  const interactive = props.interactive ?? true;
  const [expanded, setExpanded] = useState(false);
  const long = item.body.length > CARD_BODY_LIMIT;
  const author = item.authorDisplayName ?? "Anonymous";
  const product = productLabel(item.productId, item.productName);
  const title = visibleTitle(item.title, item.rating);
  const sourceLabel = item.source ? SOURCE_LABELS[item.source] : undefined;
  return (
    <article
      data-review-card={item.id}
      data-decided-row={item.id}
      aria-label={`Review by ${author}`}
      className={`min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4 transition-colors${interactive ? " cursor-pointer hover:border-ds-line-strong hover:bg-ds-subtle" : ""}`}
      onClick={interactive ? () => props.onOpen?.(item) : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="inline-flex items-center gap-1.5">
          <RatingStars rating={item.rating} />
          <span
            aria-hidden="true"
            className="text-sm font-semibold text-ds-foreground tabular-nums"
          >
            {item.rating.toFixed(1)}
          </span>
        </div>
        <Badge className="whitespace-nowrap" tone={REVIEW_STATE_TONES[item.state]}>
          {REVIEW_STATE_LABELS[item.state]}
        </Badge>
        {item.verifiedBuyer ? <Badge tone="ok">Verified buyer</Badge> : null}
        {item.affiliation !== "none" ? (
          <Badge tone="warn">{item.affiliation === "employee" ? "Employee" : "Affiliated"}</Badge>
        ) : null}
        {item.incentiveDisclosed ? <Badge tone="neutral">Incentive disclosed</Badge> : null}
      </div>

      <div className="min-w-0 space-y-1">
        {title ? (
          <h3 className="text-base font-semibold tracking-tight text-ds-foreground [overflow-wrap:anywhere]">
            {title}
          </h3>
        ) : null}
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
          <span aria-hidden="true">·</span>{" "}
          <span className="text-xs whitespace-nowrap text-ds-muted tabular-nums">
            {props.formatTime(item.submittedAt)}
          </span>
          {sourceLabel ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{sourceLabel}</span>
            </>
          ) : null}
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

        <p
          data-review-body=""
          className="max-w-[72ch] text-sm whitespace-pre-line text-ds-foreground [overflow-wrap:anywhere]"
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

      <FollowUpBadges item={item} />
      {item.latestReply ? (
        <div className="flex gap-2 rounded-ds-md bg-ds-accent-soft px-3 py-2 text-sm">
          <CornerDownRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ds-accent" />
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-ds-foreground">
              {item.latestReply.shownOnSite ? "Your reply" : "Your reply, not on your site"}
              <span className="font-normal text-ds-muted">
                {" · "}
                {props.formatTime(item.latestReply.createdAt)}
              </span>
            </p>
            <p className="line-clamp-4 max-w-[72ch] whitespace-pre-line text-ds-foreground">
              {item.latestReply.body}
            </p>
          </div>
        </div>
      ) : null}

      {interactive || item.replyCount > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-t border-ds-line pt-3">
          {interactive ? (
            <>
              <Button
                size="sm"
                variant="secondary"
                aria-label={`Open the review by ${author}`}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onOpen?.(item);
                }}
              >
                Details
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Reply to the review by ${author}`}
                onClick={(event) => {
                  event.stopPropagation();
                  (props.onReply ?? props.onOpen)?.(item);
                }}
              >
                Reply
              </Button>
            </>
          ) : null}
          {item.replyCount > 0 ? (
            <span className="text-xs text-ds-muted tabular-nums">
              {plural(item.replyCount, "reply", "replies")}
            </span>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

/** Overview shares the read-only feed without loading the editor and moderation controls. */
export function ReviewFeed(props: {
  readonly items: readonly DecidedItem[];
  readonly formatTime: (at: Date | string | null | undefined) => string;
  readonly onOpen?: (item: DecidedItem) => void;
  readonly onReply?: (item: DecidedItem) => void;
}) {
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
}
