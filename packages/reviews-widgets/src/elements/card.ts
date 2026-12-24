// The one review card every layout uses (list, carousel, floating tab, all-reviews, lightbox).
// FTC 16 CFR 465: the insider and incentive badges render on every card and no option hides them.
// `showVerified` (the merchant's verified-badge toggle) is the only badge switch.

import { formatDate, h, icon, ICONS, safeUrl, stars } from "./dom.ts";
import type { Review, ReviewMedia, StarShape, VoteCounts, VoteDirection } from "./types.ts";

export const REPORT_REASONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "spam", label: "Spam or advertising" },
  { value: "offensive", label: "Offensive or abusive" },
  { value: "off_topic", label: "Not about this product" },
  { value: "private_info", label: "Shares private information" },
  { value: "other", label: "Something else" },
];

export interface CardActions {
  readonly vote?: (review: Review, direction: VoteDirection) => Promise<VoteCounts | null>;
  readonly report?: (review: Review, reason: string) => Promise<void>;
  readonly openMedia?: (review: Review, mediaIndex: number) => void;
}

export interface CardOptions {
  readonly showVerified: boolean;
  readonly showMedia: boolean;
  readonly shape: StarShape;
  /** Clamp the body to a few lines (carousel, drawer). */
  readonly compact?: boolean;
  /** Show the product title link (all-reviews, store carousel). */
  readonly showProduct?: boolean;
  readonly actions?: CardActions;
}

export const CARD_CSS = `
.ar-card{display:grid;gap:.55rem;padding:1.1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg);min-width:0}
.ar-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem .6rem}
.ar-card-author{font-weight:600}
.ar-card-date{margin-left:auto;font-size:.8rem;color:var(--_muted)}
.ar-card-profile{font-size:.8rem;color:var(--_muted);margin:0}
.ar-card-title{margin:0;font-size:1rem;font-weight:650}
.ar-card-body{margin:0;white-space:pre-line;overflow-wrap:anywhere}
.ar-card.ar-compact .ar-card-body{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.ar-card-product{font-size:.8rem;color:var(--_muted)}
.ar-card-product a{color:inherit}
.ar-thumbs{display:flex;flex-wrap:wrap;gap:.4rem}
.ar-thumb{position:relative;width:72px;height:72px;padding:0;border:1px solid var(--_border);border-radius:calc(var(--_radius) - 4px);overflow:hidden;background:var(--_surface)}
.ar-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.ar-thumb-play{position:absolute;inset:0;display:grid;place-items:center;color:#fff;background:rgba(0,0,0,.28)}
.ar-reply{margin:0;padding:.6rem .8rem;border-left:3px solid var(--_accent);background:var(--_surface);border-radius:0 calc(var(--_radius) - 4px) calc(var(--_radius) - 4px) 0;font-size:.92rem}
.ar-reply strong{display:block;font-size:.8rem}
.ar-card-foot{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;font-size:.82rem;color:var(--_muted)}
.ar-vote{display:inline-flex;align-items:center;gap:.3rem;min-height:32px;padding:.15rem .6rem;border:1px solid var(--_border);border-radius:999px;background:var(--_bg);color:var(--_muted)}
.ar-vote[aria-pressed=true]{color:var(--_accent);border-color:var(--_accent)}
.ar-vote[aria-disabled=true]{opacity:.55;cursor:default}
.ar-link{border:0;background:none;padding:.25rem;color:var(--_muted);text-decoration:underline;font-size:.8rem}
.ar-report{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;width:100%}
.ar-report select{min-height:32px;border:1px solid var(--_border);border-radius:6px;background:var(--_bg)}
`;

const votedReviews = new Map<string, VoteDirection>();

/** The disclosure badges, shared with gallery tiles and the lightbox. */
export function disclosureBadges(review: Review, showVerified: boolean): HTMLSpanElement {
  return h(
    "span",
    { class: "ar-badges", part: "badges" },
    review.verifiedBuyer && showVerified
      ? h(
          "span",
          { class: "ar-badge ar-badge-verified", part: "badge badge-verified" },
          icon(ICONS.check, 12),
          "Verified Buyer",
        )
      : null,
    review.insiderLabel
      ? h(
          "span",
          { class: "ar-badge ar-badge-insider", part: "badge badge-insider" },
          review.insiderLabel,
        )
      : null,
    review.incentiveDisclosed
      ? h(
          "span",
          { class: "ar-badge ar-badge-incentive", part: "badge badge-incentive" },
          "Incentivized Review",
        )
      : null,
  );
}

export function authorName(review: Review): string {
  return review.authorName?.trim() || "Anonymous";
}

export function thumbnailUrl(media: Review["media"][number]): string | null {
  return safeUrl(media.kind === "video" ? (media.posterUrl ?? null) : media.url, "image");
}

/** The reviewer's profile answers on one line, or null when there are none. */
export function profileLine(review: Review): HTMLElement | null {
  return review.reviewerAttributes.length
    ? h(
        "p",
        { class: "ar-card-profile", part: "review-profile" },
        review.reviewerAttributes.map((a) => `${a.label}: ${a.value}`).join(" · "),
      )
    : null;
}

/** A photo or video thumbnail button. `label` finishes "Open photo …" / "Open video …". */
export function mediaThumb(media: ReviewMedia, label: string, onClick: () => void): HTMLElement {
  const src = thumbnailUrl(media);
  return h(
    "button",
    {
      type: "button",
      class: "ar-thumb",
      part: "media-thumb",
      "aria-label": `Open ${media.kind === "video" ? "video" : "photo"} ${label}`,
      onClick,
    },
    src ? h("img", { src, alt: "", loading: "lazy", decoding: "async" }) : null,
    media.kind === "video" ? h("span", { class: "ar-thumb-play" }, icon(ICONS.play, 22)) : null,
  );
}

/** The "Show more" button every list ends with. */
export function moreButton(label: string, hidden: boolean, onClick: () => void): HTMLButtonElement {
  return h(
    "button",
    { type: "button", class: "ar-btn", part: "load-more", hidden, onClick },
    label,
  );
}

/** An inline failure message with a retry button, shared by every list. */
export function retryNotice(message: string, retry: () => void): HTMLElement {
  return h(
    "div",
    { class: "ar-error", role: "alert" },
    h("p", null, message),
    h("button", { type: "button", class: "ar-btn", onClick: retry }, "Try again"),
  );
}

function voteButtons(review: Review, vote: NonNullable<CardActions["vote"]>): HTMLElement {
  let counts: VoteCounts = {
    helpfulCount: review.helpfulCount,
    unhelpfulCount: review.unhelpfulCount,
  };
  const up = h("button", { type: "button", class: "ar-vote", part: "vote-up" });
  const down = h("button", { type: "button", class: "ar-vote", part: "vote-down" });
  const paint = () => {
    const voted = votedReviews.get(review.id);
    up.replaceChildren(
      icon(ICONS.thumbUp, 14),
      h("span", { class: "ar-num" }, counts.helpfulCount),
    );
    down.replaceChildren(
      icon(ICONS.thumbUp, 14, "ar-turn"),
      h("span", { class: "ar-num" }, counts.unhelpfulCount),
    );
    up.setAttribute("aria-label", `Helpful (${counts.helpfulCount})`);
    down.setAttribute("aria-label", `Not helpful (${counts.unhelpfulCount})`);
    up.setAttribute("aria-pressed", String(voted === "up"));
    down.setAttribute("aria-pressed", String(voted === "down"));
    // `aria-disabled`, not `disabled`: a disabled button drops keyboard focus to <body>.
    // `cast` still refuses a second vote.
    up.setAttribute("aria-disabled", String(voted !== undefined));
    down.setAttribute("aria-disabled", String(voted !== undefined));
  };
  const cast = async (direction: VoteDirection) => {
    if (votedReviews.has(review.id)) return;
    votedReviews.set(review.id, direction);
    const key = direction === "up" ? "helpfulCount" : "unhelpfulCount";
    counts = { ...counts, [key]: counts[key] + 1 };
    paint();
    try {
      counts = (await vote(review, direction)) ?? counts;
    } catch {
      votedReviews.delete(review.id);
      counts = { ...counts, [key]: counts[key] - 1 };
    }
    paint();
  };
  up.addEventListener("click", () => void cast("up"));
  down.addEventListener("click", () => void cast("down"));
  paint();
  return h(
    "span",
    { role: "group", "aria-label": "Was this review helpful?" },
    "Helpful?",
    " ",
    up,
    " ",
    down,
  );
}

function reportControl(review: Review, report: NonNullable<CardActions["report"]>): HTMLElement {
  const wrap = h("span");
  const open = () => {
    const select = h(
      "select",
      { "aria-label": "Why are you reporting this review?" },
      REPORT_REASONS.map((r) => h("option", { value: r.value }, r.label)),
    );
    const send = h(
      "button",
      { type: "button", class: "ar-link", part: "report-submit" },
      "Send report",
    );
    const form = h(
      "span",
      { class: "ar-report", role: "group", "aria-label": "Report review" },
      select,
      send,
    );
    send.addEventListener("click", async () => {
      send.disabled = true;
      try {
        await report(review, select.value);
        wrap.replaceChildren(h("span", { role: "status" }, "Thanks. We will look at this review."));
      } catch {
        send.disabled = false;
        wrap.replaceChildren(form, h("span", { role: "alert" }, "Could not send. Try again."));
      }
    });
    wrap.replaceChildren(form);
    select.focus();
  };
  wrap.append(
    h("button", { type: "button", class: "ar-link", part: "report", onClick: open }, "Report"),
  );
  return wrap;
}

export function reviewCard(review: Review, options: CardOptions): HTMLElement {
  const { actions } = options;
  const media = options.showMedia ? review.media : [];
  const productUrl = options.showProduct ? safeUrl(review.productUrl, "link") : null;
  return h(
    "article",
    {
      class: `ar-card${options.compact ? " ar-compact" : ""}`,
      part: "review-card",
      id: `review-${review.id}`,
      "data-rating": review.rating,
    },
    h(
      "header",
      { class: "ar-card-head" },
      stars(review.rating, { shape: options.shape }),
      h("span", { class: "ar-card-author", part: "review-author" }, authorName(review)),
      disclosureBadges(review, options.showVerified),
      h(
        "time",
        { class: "ar-card-date", datetime: review.submittedAt },
        formatDate(review.submittedAt),
      ),
    ),
    profileLine(review),
    options.showProduct && review.productTitle
      ? h(
          "span",
          { class: "ar-card-product" },
          "Reviewed ",
          productUrl ? h("a", { href: productUrl }, review.productTitle) : review.productTitle,
        )
      : null,
    review.title ? h("h3", { class: "ar-card-title", part: "review-title" }, review.title) : null,
    h("p", { class: "ar-card-body", part: "review-body" }, review.body),
    media.length
      ? h(
          "div",
          { class: "ar-thumbs", part: "review-media" },
          media.map((item, index) =>
            mediaThumb(item, `${index + 1} of ${media.length} from ${authorName(review)}`, () =>
              actions?.openMedia?.(review, index),
            ),
          ),
        )
      : null,
    review.replies.map((reply) =>
      h(
        "blockquote",
        { class: "ar-reply", part: "merchant-reply" },
        h("strong", null, "Response from the store"),
        reply.body,
      ),
    ),
    actions?.vote || actions?.report
      ? h(
          "footer",
          { class: "ar-card-foot" },
          actions.vote ? voteButtons(review, actions.vote) : null,
          actions.report ? reportControl(review, actions.report) : null,
        )
      : null,
  );
}

/** Test hook: forget session votes. */
export function resetVotes(): void {
  votedReviews.clear();
}
