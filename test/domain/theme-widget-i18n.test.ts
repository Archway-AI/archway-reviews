// Storefront chrome strings for the Web Components come from the theme locale files. Every element
// tag passes the storefront locale, and the `reviews-core` app embed writes the strings once per
// page as `<script type="application/json" data-archway-i18n>`, which `t()` in the widgets reads.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { I18N_KEYS } from "../../packages/reviews-widgets/src/locales.ts";
import {
  renderRatingHistogramHtml,
  widgetTrustLabels,
} from "../../packages/reviews-widgets/src/index.ts";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const read = (...parts: string[]) => readFileSync(join(EXT, ...parts), "utf8");
const LOCALE_ATTR = `locale="{{ request.locale.iso_code | escape }}"`;

/** Each opening `<archway-*>` tag in a Liquid file, Liquid tags and outputs included. */
function openingTags(source: string): { tag: string; text: string }[] {
  const liquid = source.replace(/\{%-?\s*comment\s*-?%\}[\s\S]*?\{%-?\s*endcomment\s*-?%\}/g, "");
  const tags: { tag: string; text: string }[] = [];
  const start = /<(archway-[a-z-]+)[\s>]/g;
  for (let match = start.exec(liquid); match; match = start.exec(liquid)) {
    let i = match.index + 1;
    while (i < liquid.length && liquid[i] !== ">") {
      if (liquid.startsWith("{{", i)) i = liquid.indexOf("}}", i) + 2;
      else if (liquid.startsWith("{%", i)) i = liquid.indexOf("%}", i) + 2;
      else i++;
    }
    tags.push({ tag: match[1]!, text: liquid.slice(match.index, i + 1) });
  }
  return tags;
}

function themeLocale(file: string) {
  return JSON.parse(read("locales", file)) as {
    archway_reviews?: { widget?: Record<string, unknown> };
    reviews: {
      stars_label: string;
      histogram: { heading: string; stars: Record<string, string> };
    };
  };
}
const widget = (file: string) => themeLocale(file).archway_reviews?.widget;

/** Expands `{{ name }}` for a `{% capture name %}` in the same file. */
function expandCaptures(liquid: string, text: string): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, name: string) => {
    const capture = new RegExp(
      `\\{%-?\\s*capture ${name}\\s*-?%\\}([\\s\\S]*?)\\{%-?\\s*endcapture\\s*-?%\\}`,
    ).exec(liquid);
    return capture ? capture[1]! : whole;
  });
}

describe("theme widget strings", () => {
  const ELEMENT_BLOCKS: [string, string, number][] = [
    ["reviews.liquid", "archway-reviews", 1],
    ["star-rating.liquid", "archway-star-badge", 2],
    ["all-reviews.liquid", "archway-all-reviews", 1],
    ["floating-tab.liquid", "archway-floating-tab", 1],
    ["reviews-carousel.liquid", "archway-reviews-carousel", 1],
    ["ugc-gallery.liquid", "archway-ugc-gallery", 1],
  ];

  const blocks = new Map(ELEMENT_BLOCKS.map(([file]) => [file, read("blocks", file)] as const));

  it.each(ELEMENT_BLOCKS)("%s passes the storefront locale to <%s>", (file, tag, count) => {
    const liquid = blocks.get(file)!;
    const tags = openingTags(liquid).filter((t) => t.tag === tag);
    expect(tags).toHaveLength(count);
    for (const { text } of tags) expect(expandCaptures(liquid, text)).toContain(LOCALE_ATTR);
  });

  it("binds a complete product variant list with escaped IDs and names within one Liquid loop", () => {
    const block = blocks.get("reviews.liquid")!;
    const host = openingTags(block).find(({ tag }) => tag === "archway-reviews")!;
    expect(host.text).toContain('product-id="{{ product.id | escape }}"');
    // The widget looks for a direct child template tied to the same product.
    expect(block.match(/<template data-review-variants=/g)).toHaveLength(1);
    expect(block.replace(/\s+/g, " ")).toContain(
      [
        host.text.replace(/\s+/g, " "),
        "{% if product.variants_count > 1 and product.variants_count <= 50 %}",
        '<template data-review-variants="{{ product.id | escape }}">',
        "{% for variant in product.variants %}",
        '<option value="{{ variant.id | escape }}">{{ variant.title | escape }}</option>',
        "{% endfor %}",
        "</template>",
        "{% endif %}",
      ].join(" "),
    );
  });

  it("writes every widget string once, JSON-escaped, before the widget script loads", () => {
    const liquid = read("blocks", "reviews-core.liquid");
    const open = `<script type="application/json" data-archway-i18n>`;
    expect(liquid.split(open)).toHaveLength(2);
    // The script prints one capture, and `<` / `>` are escaped across all of it at once.
    const script = liquid.slice(
      liquid.indexOf(open),
      liquid.indexOf("</script>", liquid.indexOf(open)),
    );
    expect(script).toBe(
      `${open}{{ archway_i18n | replace: '<', json_lt | replace: '>', json_gt }}`,
    );
    const capture = /\{%- capture archway_i18n -%\}([\s\S]*?)\{%- endcapture -%\}/.exec(liquid);
    const body = capture![1]!;
    expect(liquid.split("capture archway_i18n")).toHaveLength(2);
    const keys = [...body.matchAll(/"([a-z_]+)":/g)].map((m) => m[1]);
    expect(keys).toEqual([...I18N_KEYS]);
    for (const key of I18N_KEYS) {
      expect(body).toContain(`"${key}": {{ 'archway_reviews.widget.${key}' | t | json }}`);
    }
    // Nothing else is interpolated, and the rest is JSON punctuation with no `<` or `>`.
    expect(body.match(/\{\{/g)).toHaveLength(I18N_KEYS.length);
    expect(body.replace(/\{\{[^}]*\}\}/g, "")).not.toMatch(/[<>]/);
    expect(liquid.indexOf(open)).toBeLessThan(liquid.indexOf("'archway-reviews.js' | asset_url"));
    expect(liquid.indexOf(capture![0])).toBeGreaterThan(liquid.indexOf("capture json_gt"));
  });

  const locales = readdirSync(join(EXT, "locales")).filter(
    (f) => f.endsWith(".json") && !f.endsWith(".schema.json"),
  );

  it("has all 20 storefront locale files", () => {
    expect(locales).toHaveLength(20);
  });

  it.each(locales)("%s names the controls and preserves the slide position", (file) => {
    const strings = widget(file)!;
    for (const [key, token] of [
      ["qa_asked", "{name}"],
      ["qa_date", "{date}"],
      ["qa_short", "{min}"],
    ] as const) {
      expect((strings[key] as string).match(/\{[^}]+\}/g), key).toEqual([token]);
    }
    const orders = Object.entries(strings)
      .filter(([key]) => key.startsWith("sort_") && key !== "sort_reviews")
      .map(([, value]) => value);
    expect(new Set(orders).size).toBe(5);
    expect(strings.sort_with_media).not.toBe(strings.with_media);
    expect((strings.carousel_position as string).match(/\{[^}]+\}/g)?.toSorted()).toEqual([
      "{index}",
      "{total}",
    ]);
    const headless = widgetTrustLabels(file.split(".")[0]);
    if (file === "zh-TW.json") expect(strings).toMatchObject(headless);
    for (const key of I18N_KEYS) {
      if (key.startsWith("carousel_")) {
        expect(headless, key).toHaveProperty(key, strings[key]);
      }
    }
  });

  it.each(locales)("%s shares its rating terms between Liquid and headless widgets", (file) => {
    const tag = file.split(".")[0]!;
    const data = themeLocale(file);
    const { stars_label, histogram } = data.reviews;
    const strings = data.archway_reviews!.widget!;
    const expected: Record<string, unknown> = {
      reviews: strings.reviews,
      customer_reviews: strings.customer_reviews,
      with_media: strings.with_media,
      clear_filters: strings.clear_filters,
      no_matches: strings.no_matches,
      sort_reviews: strings.sort_reviews,
      sort_most_recent: strings.sort_most_recent,
      sort_most_helpful: strings.sort_most_helpful,
      sort_highest_rating: strings.sort_highest_rating,
      sort_lowest_rating: strings.sort_lowest_rating,
      sort_with_media: strings.sort_with_media,
      verified_only: strings.verified_only,
      filter_reviews: strings.filter_reviews,
      remove_filter: strings.remove_filter,
      stars_label: stars_label.replace("{{ rating }}", "{rating}"),
      rating_breakdown: histogram.heading,
    };
    const plural = new Intl.PluralRules(tag);
    ["one", "two", "three", "four", "five"].forEach((name, i) => {
      const count = i + 1;
      const template = histogram.stars[plural.select(count)] ?? histogram.stars.other!;
      expected[`star_${name}`] = template.replace("{{ count }}", String(count));
    });
    expect(strings).toMatchObject(expected);
    expect(widgetTrustLabels(tag)).toMatchObject(expected);
    expect(
      renderRatingHistogramHtml(
        {
          count: 1,
          average: 1,
          histogram: { "1": 1, "2": 0, "3": 0, "4": 0, "5": 0 },
        },
        tag,
      ),
    ).toContain(`aria-label="${histogram.heading}"`);
  });

  it("gives English the widget fallbacks for every key", () => {
    expect(widget("en.default.json")).toEqual({
      reviews: "Reviews",
      stars_label: "{rating} out of 5 stars",
      rating_breakdown: "Rating breakdown",
      star_one: "1 star",
      star_two: "2 stars",
      star_three: "3 stars",
      star_four: "4 stars",
      star_five: "5 stars",
      recent_reviews: "Recent reviews only",
      recent_media: "Recent reviews with media only",
      carousel_previous: "Previous reviews",
      carousel_next: "Next reviews",
      carousel_label: "Customer reviews",
      carousel_role: "carousel",
      carousel_slide: "slide",
      carousel_position: "{index} of {total}",
      questions: "Questions and answers",
      write_review: "Write a review",
      ask_question: "Ask a question",
      qa_asked: "Asked by {name}",
      qa_date: "on {date}",
      qa_anonymous: "Anonymous",
      qa_store: "Store",
      qa_none: "No questions yet.",
      qa_unanswered: "No answers yet.",
      qa_load_error: "The question form could not load. Try again.",
      qa_body: "Your question (required)",
      qa_public_hint:
        "Up to 1,000 characters. Your question may be public. Leave out personal details.",
      qa_name: "Name (optional)",
      qa_name_hint: "Leave this blank to hide your name from shoppers.",
      qa_email: "Email (optional)",
      qa_email_hint: "Optional. It is kept private and never shown.",
      qa_submit: "Submit question",
      qa_cancel: "Cancel",
      qa_required: "Write your question.",
      qa_short: "Your question needs at least {min} characters.",
      qa_email_error: "Enter a valid email address.",
      qa_conflict:
        "This submission conflicts with a previous question. Check before starting another.",
      qa_invalid: "Check your question and name. Remove any email addresses from these fields.",
      qa_retry: "We could not confirm your question. Try again in this form.",
      qa_received: "Question received. The store checks it before it can appear.",
      verified_buyer: "Verified Buyer",
      note_verified: "A purchase is linked to this review.",
      note_insider: "The reviewer is connected to the brand.",
      note_incentive: "A reward was offered for this review.",
      employee: "Employee of this brand",
      affiliate: "Affiliated with this brand",
      sample: "Received free product in exchange for an honest review",
      helpful: "Helpful?",
      report: "Report",
      report_load_error: "The report form could not load. Try again.",
      report_prompt: "Why are you reporting this review?",
      report_submit: "Send report",
      report_group: "Report review",
      report_sent: "Thanks. We will look at this review.",
      report_error: "Could not send. Try again.",
      report_spam: "Spam or advertising",
      report_abusive: "Abusive or offensive",
      report_personal_info: "Shares personal information",
      report_fake: "Fake or misleading",
      report_unrelated: "Not about this product or store",
      show_original: "Show original",
      translate: "Show translation",
      ai_topics: "AI-suggested topics:",
      ai_summary: "What reviewers say",
      show_more: "Show more",
      search_placeholder: "Search reviews",
      customer_reviews: "Customer reviews",
      search_hint: "Enter at least 2 characters, including a letter or number.",
      filter_reviews: "Filter reviews",
      sort_reviews: "Sort reviews",
      sort_most_recent: "Most recent",
      sort_most_helpful: "Most helpful",
      sort_highest_rating: "Highest rating",
      sort_lowest_rating: "Lowest rating",
      sort_with_media: "Photos & videos first",
      with_media: "With photos & video",
      verified_only: "Verified buyers",
      all_variants: "All variants",
      all: "All ratings",
      clear_filters: "Clear filters",
      no_matches: "No reviews match these filters.",
      attribute_limit: "Select up to six attributes.",
      remove_filter: "Remove {name} filter",
      filter_by: "Filter by {name}",
      free_product: "Incentivized Review",
      store_response: "{store} replied",
      no_reviews: "No published reviews yet",
      product_reviews: "Product reviews",
      store_reviews: "Store reviews",
      loading_reviews: "Loading reviews",
      load_error: "Reviews could not load",
      try_again: "Try again",
      close: "Close",
      previous: "Previous",
      next: "Next",
      helpful_yes: "Yes",
      helpful_no: "No",
      video_unsupported: "This browser cannot play this video here.",
      open_video: "Open video",
      family_reviews: "Show reviews from this product family",
      wr_rating: "Your rating",
      wr_headline: "Headline (optional)",
      wr_body: "Your review",
      wr_name: "Display name (required)",
      wr_email: "Email (required)",
      wr_email_hint:
        "Kept private and never shown. Adding it does not by itself mark your review as verified.",
      wr_media: "Photos or video (optional)",
      wr_choose: "Choose files",
      wr_submit: "Submit review",
      wr_thanks: "Thank you. We received your review.",
      wr_live: "Your review is now live.",
      wr_pending: "Reviews are checked before they are published.",
      wr_error: "We could not send your review. Please try again.",
      ai_none: "None mentioned",
      ai_likes: "Customers like",
      ai_consider: "Things to consider",
      wr_load_error: "The review form could not load. Try again.",
      family_error: "Reviews from this product family could not load.",
      topic_positive: "Positive",
      topic_mixed: "Mixed",
      topic_negative: "Negative",
      vote_yes_label: "Helpful ({count})",
      vote_no_label: "Not helpful ({count})",
      translated_from: "Translated from {language} by AI",
      lightbox_label: "Review media",
      photo_from: "Photo from {name}",
      video_from: "Video from {name}",
      photo_unavailable: "This photo is not available.",
      wr_need_rating: "Choose a star rating.",
      wr_need_body: "Write your review.",
      wr_need_name: "Enter a display name.",
      wr_need_email: "Enter your email.",
      wr_need_answer: "Answer this question.",
      wr_remove: "Remove",
    });
  });

  it.each(locales.filter((f) => f !== "en.default.json"))(
    "%s translates every widget string",
    (file) => {
      const english = widget("en.default.json")!;
      const strings = widget(file);
      expect(Object.keys(strings ?? {}).toSorted()).toEqual(I18N_KEYS.toSorted());
      for (const key of I18N_KEYS) {
        const value = strings![key];
        expect(typeof value, `${file} ${key}`).toBe("string");
        expect((value as string).trim(), `${file} ${key}`).not.toBe("");
        expect(value, `${file} ${key}`).not.toBe(english[key]);
        expect(value as string, `${file} ${key}`).not.toMatch(/[<>]/);
        const token = {
          filter_by: "{name}",
          remove_filter: "{name}",
          photo_from: "{name}",
          video_from: "{name}",
          vote_yes_label: "{count}",
          vote_no_label: "{count}",
          translated_from: "{language}",
        }[key as string];
        if (token) expect((value as string).match(/\{[^}]+\}/g), `${file} ${key}`).toEqual([token]);
      }
    },
  );
});
