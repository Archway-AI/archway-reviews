// The one review card every layout uses (list, carousel, floating tab, all-reviews, lightbox).
// FTC 16 CFR 465: the insider and incentive badges render on every card and no option hides them.
// `showVerified` (the merchant's verified-badge toggle) is the only badge switch.

import { withForms } from "./lazy-forms.ts";
import { formatDate, h, icon, ICONS, langDir, languageName, safeUrl, stars } from "./dom.ts";
import { t } from "./i18n.ts";
import type { HelpfulVote, Review, ReviewMedia, StarShape, VoteCounts } from "./types.ts";

export interface CardActions {
  readonly vote?: (review: Review, vote: HelpfulVote) => Promise<VoteCounts | null>;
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
.ar-card-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:.35rem .6rem}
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
summary{cursor:pointer;min-height:32px}
summary .ar-badges{vertical-align:top;max-width:calc(100% - 1.2em)}
details{flex:auto}
details p{margin:.4rem 0;font-size:.875rem}
.ar-card-tl{display:flex;flex-wrap:wrap;align-items:center;gap:0 .4rem;font-size:.8rem;color:var(--_muted);margin:0}
.ar-report select{min-height:32px;border:1px solid var(--_border);border-radius:6px;background:var(--_bg)}
`;

const votedReviews = new Map<string, HelpfulVote>();

/** A gallery tile is already a button. Its lightbox has the interactive explanation. */
export function disclosureBadges(review: Review, showVerified: boolean, tile = false): HTMLElement {
  const insider = review.insiderLabel;
  const incentive = review.incentiveText;
  const badges = h("span", { class: "ar-badges", part: "badges" });
  const notes: HTMLElement[] = [];
  function badge(kind: string, label: string, note: string) {
    badges.append(
      h(
        "span",
        { class: "ar-badge ar-badge-" + kind, part: "badge badge-" + kind },
        kind === "verified" && icon(ICONS.check, 12),
        label,
      ),
    );
    if (!tile) notes.push(h("p", null, note));
  }
  if (review.verifiedBuyer && showVerified)
    badge(
      "verified",
      t("verified_buyer", "Verified Buyer"),
      t("note_verified", "A purchase is linked to this review."),
    );
  if (insider)
    badge(
      "insider",
      insider === "Employee of this brand"
        ? t("employee", insider)
        : insider === "Affiliated with this brand"
          ? t("affiliate", insider)
          : insider,
      t("note_insider", "The reviewer is connected to the brand."),
    );
  if (review.incentiveDisclosed || incentive)
    badge(
      "incentive",
      incentive === "Received free product in exchange for an honest review"
        ? t("sample", incentive)
        : incentive || t("free_product", "Incentivized Review"),
      t("note_incentive", "A reward was offered for this review."),
    );
  return notes.length ? h("details", null, h("summary", null, badges), notes) : badges;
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
  let yes = review.helpfulYesCount;
  let no = review.helpfulNoCount;
  const up = h("button", { type: "button", class: "ar-vote", part: "vote-up" });
  const down = h("button", { type: "button", class: "ar-vote", part: "vote-down" });
  const paint = () => {
    const voted = votedReviews.get(review.id);
    up.replaceChildren(icon(ICONS.thumbUp, 14), h("span", { class: "ar-num" }, yes));
    down.replaceChildren(icon(ICONS.thumbUp, 14, "ar-turn"), h("span", { class: "ar-num" }, no));
    up.setAttribute("aria-label", `Helpful (${yes})`);
    down.setAttribute("aria-label", `Not helpful (${no})`);
    up.setAttribute("aria-pressed", String(voted === "yes"));
    down.setAttribute("aria-pressed", String(voted === "no"));
    // `aria-disabled`, not `disabled`: a disabled button drops keyboard focus to <body>.
    // `cast` still refuses a second vote.
    up.setAttribute("aria-disabled", String(voted !== undefined));
    down.setAttribute("aria-disabled", String(voted !== undefined));
  };
  const cast = async (choice: HelpfulVote) => {
    if (votedReviews.has(review.id)) return;
    votedReviews.set(review.id, choice);
    const step = (n: number) => (choice === "yes" ? (yes += n) : (no += n));
    step(1);
    paint();
    try {
      const counts = await vote(review, choice);
      if (counts) ({ helpfulYesCount: yes, helpfulNoCount: no } = counts);
    } catch {
      votedReviews.delete(review.id);
      step(-1);
    }
    paint();
  };
  up.addEventListener("click", () => void cast("yes"));
  down.addEventListener("click", () => void cast("no"));
  paint();
  return h(
    "span",
    { role: "group", "aria-label": "Was this review helpful?" },
    t("helpful", "Helpful?"),
    " ",
    up,
    " ",
    down,
  );
}

function reportControl(review: Review, report: NonNullable<CardActions["report"]>): HTMLElement {
  const wrap = h("span");
  const note = h("span", { role: "alert" });
  const button = h(
    "button",
    { type: "button", class: "ar-link", part: "report" },
    t("report", "Report"),
  );
  button.addEventListener("click", () => {
    if (button.hasAttribute("aria-busy")) return;
    note.remove();
    button.setAttribute("aria-busy", "true");
    withForms(
      "openReport",
      (open) => {
        if (button.isConnected) open(wrap, (reason) => report(review, reason));
      },
      () => {
        button.removeAttribute("aria-busy");
        note.textContent = t("report_load_error", "The report form could not load. Try again.");
        wrap.append(note);
      },
    );
  });
  wrap.append(button);
  return wrap;
}

/**
 * Title, body and, for a machine translation, the disclosure with a "Show original" toggle that
 * swaps in the unaltered text (marked with its own `lang` and `dir`).
 */
function reviewText(review: Review): Node[] {
  const title = h(
    "h3",
    { class: "ar-card-title", dir: "auto", part: "review-title" },
    review.title,
  );
  const body = h("p", { class: "ar-card-body", dir: "auto", part: "review-body" }, review.body);
  title.hidden = !review.title;
  const tr = review.translation;
  if (!tr) return review.title ? [title, body] : [body];
  let original = false;
  const toggle = h("button", {
    type: "button",
    class: "ar-link",
    part: "translation-toggle",
  });
  const paint = () => {
    const text = original ? tr : review;
    title.textContent = text.title;
    title.hidden = !text.title;
    body.textContent = text.body;
    const direction = original && langDir(tr.from).dir === "rtl" ? "rtl" : "auto";
    for (const el of [title, body]) {
      el.dir = direction;
      if (original) el.lang = tr.from;
      else el.removeAttribute("lang");
    }
    toggle.textContent = original
      ? t("translate", "Show translation")
      : t("show_original", "Show original");
    toggle.setAttribute("aria-pressed", String(original));
  };
  toggle.addEventListener("click", () => {
    original = !original;
    paint();
  });
  paint();
  return [
    h(
      "p",
      { class: "ar-card-tl", part: "translation-note" },
      `Translated from ${languageName(tr.from)} by AI`,
      toggle,
    ),
    title,
    body,
  ];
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
    reviewText(review),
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
        h("strong", null, t("store_response", "Response from the store")),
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
