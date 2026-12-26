// Demo data for the static showcase page. DOM-free: it only builds plain objects, so tests and the
// showcase bundle can both import it. Every name, review and image here is original. Shapes follow
// the real API: W1-C custom questions and attribute rollups, and review `attributes`.

import type { MockAttribute, MockFixtures, MockReview } from "./mock-api.ts";

type Media = MockReview["media"][number];

const PUBLIC_KEY = "pk_demo_archway_showcase";

// -----------------------------------------------------------------------------------------------
// Generated artwork: abstract gradients and shapes. Media URLs are https placeholders; `DEMO_ART`
// holds the SVG for each, and the showcase serves it as a `blob:` image (no network, no data: URL).
// -----------------------------------------------------------------------------------------------

type Shape = "orbs" | "waves" | "tiles" | "rays";

/** SVG markup for each demo media URL. */
export const DEMO_ART: Record<string, string> = {};

function art(
  id: string,
  from: string,
  to: string,
  shape: Shape,
  width = 640,
  height = 480,
): string {
  const shapes: Record<Shape, string> = {
    orbs: `<circle cx="${width * 0.3}" cy="${height * 0.4}" r="${height * 0.26}" fill="#fff" fill-opacity=".35"/><circle cx="${width * 0.68}" cy="${height * 0.62}" r="${height * 0.18}" fill="#fff" fill-opacity=".5"/>`,
    waves: `<path d="M0 ${height * 0.6} Q ${width * 0.25} ${height * 0.4} ${width * 0.5} ${height * 0.6} T ${width} ${height * 0.6} V ${height} H 0 Z" fill="#fff" fill-opacity=".38"/><path d="M0 ${height * 0.78} Q ${width * 0.25} ${height * 0.62} ${width * 0.5} ${height * 0.78} T ${width} ${height * 0.78} V ${height} H 0 Z" fill="#fff" fill-opacity=".3"/>`,
    tiles: `<rect x="${width * 0.14}" y="${height * 0.18}" width="${width * 0.34}" height="${height * 0.34}" rx="18" fill="#fff" fill-opacity=".4"/><rect x="${width * 0.42}" y="${height * 0.4}" width="${width * 0.4}" height="${height * 0.4}" rx="18" fill="#000" fill-opacity=".16"/>`,
    rays: `<polygon points="${width * 0.5},${height * 0.12} ${width * 0.82},${height * 0.88} ${width * 0.18},${height * 0.88}" fill="#fff" fill-opacity=".34"/><circle cx="${width * 0.5}" cy="${height * 0.5}" r="${height * 0.09}" fill="#fff" fill-opacity=".7"/>`,
  };
  const url = `https://media.archway.test/demo/${id}.svg`;
  DEMO_ART[url] =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>` +
    `<rect width="${width}" height="${height}" fill="url(#g)"/>${shapes[shape]}</svg>`;
  return url;
}

function photo(id: string, from: string, to: string, shape: Shape): Media {
  return {
    id,
    kind: "image",
    url: art(id, from, to, shape),
    playbackUrl: null,
    posterUrl: null,
    width: 640,
    height: 480,
  };
}

function video(id: string, from: string, to: string): Media {
  return {
    id,
    kind: "video",
    url: null,
    playbackUrl: "https://media.archway.test/demo/unboxing.m3u8",
    posterUrl: art(`${id}-poster`, from, to, "rays", 480, 640),
    width: 480,
    height: 640,
  };
}

// -----------------------------------------------------------------------------------------------
// Products and their custom questions (W1-C `PublicQuestion`)
// -----------------------------------------------------------------------------------------------

export const DEMO_PRODUCTS = {
  serum: { id: "8101", title: "Dewdrop Barrier Serum", url: "/products/dewdrop-barrier-serum" },
  hoodie: { id: "8102", title: "Fieldnote Heavy Hoodie", url: "/products/fieldnote-heavy-hoodie" },
  candle: {
    id: "8103",
    title: "Lantern Hour Soy Candle",
    url: "/products/lantern-hour-soy-candle",
  },
} as const;

type ProductKey = keyof typeof DEMO_PRODUCTS;

interface DemoQuestion {
  readonly attributeKey: string;
  readonly label: string;
  readonly helpText: string | null;
  readonly required: boolean;
  readonly sortOrder: number;
  readonly kind: "scale_1_5" | "single_choice" | "multi_choice" | "profile_attribute";
  readonly lowLabel?: string;
  readonly midLabel?: string;
  readonly highLabel?: string;
  readonly options?: readonly string[];
  readonly maxSelections?: number;
  readonly displayOnReviewCard?: boolean;
}

const QUESTIONS: Record<ProductKey, readonly DemoQuestion[]> = {
  serum: [
    {
      attributeKey: "skin_type",
      label: "Skin type",
      helpText: "Helps shoppers with skin like yours.",
      required: false,
      sortOrder: 0,
      kind: "profile_attribute",
      options: ["Dry", "Oily", "Combination", "Sensitive", "Normal"],
      displayOnReviewCard: true,
    },
    {
      attributeKey: "age_range",
      label: "Age",
      helpText: null,
      required: false,
      sortOrder: 1,
      kind: "profile_attribute",
      options: ["18–24", "25–34", "35–44", "45–54", "55+"],
      displayOnReviewCard: true,
    },
    {
      attributeKey: "used_with",
      label: "Used it with",
      helpText: "Pick up to three.",
      required: false,
      sortOrder: 2,
      kind: "multi_choice",
      options: ["Moisturizer", "Sunscreen", "Retinol", "Vitamin C"],
      maxSelections: 3,
    },
  ],
  hoodie: [
    {
      attributeKey: "size_ordered",
      label: "Size ordered",
      helpText: null,
      required: true,
      sortOrder: 0,
      kind: "single_choice",
      options: ["S", "M", "L", "XL"],
    },
    {
      attributeKey: "comfort",
      label: "Comfort",
      helpText: null,
      required: false,
      sortOrder: 1,
      kind: "scale_1_5",
      lowLabel: "Scratchy",
      midLabel: "Comfortable",
      highLabel: "Very soft",
    },
  ],
  candle: [
    {
      attributeKey: "room_size",
      label: "Room size",
      helpText: null,
      required: false,
      sortOrder: 0,
      kind: "single_choice",
      options: ["Small", "Medium", "Large"],
    },
    {
      attributeKey: "scent_strength",
      label: "Scent strength",
      helpText: null,
      required: true,
      sortOrder: 1,
      kind: "scale_1_5",
      lowLabel: "Faint",
      midLabel: "Noticeable",
      highLabel: "Strong",
    },
  ],
};

const scaleLabelsOf = (q: DemoQuestion) => [
  q.lowLabel ?? "",
  `${q.lowLabel} – ${q.midLabel}`,
  q.midLabel ?? "",
  `${q.midLabel} – ${q.highLabel}`,
  q.highLabel ?? "",
];

type Answer = string | number | readonly string[];

/** Answers as stored review attributes, with the text the API would store for each. */
function attributesFor(
  key: ProductKey,
  answers: Readonly<Record<string, Answer>>,
): MockAttribute[] {
  return QUESTIONS[key].flatMap((q): MockAttribute[] => {
    const answer = answers[q.attributeKey];
    if (answer === undefined) return [];
    const base = { key: q.attributeKey, label: q.label };
    if (typeof answer === "number") {
      return [{ ...base, valueText: scaleLabelsOf(q)[answer - 1] ?? "", numericScale: answer }];
    }
    const valueText = typeof answer === "string" ? answer : JSON.stringify(answer);
    return [{ ...base, valueText, numericScale: null }];
  });
}

/** Twelve extra products for the collection-grid demo. Their ratings come from `extraRatings`. */
export const DEMO_GRID_IDS: readonly string[] = Array.from({ length: 12 }, (_, i) => `${9001 + i}`);

interface Extra {
  readonly verified?: boolean;
  readonly insider?: string;
  readonly incentive?: boolean;
  readonly helpful?: number;
  readonly unhelpful?: number;
  readonly reply?: string;
  readonly media?: readonly Media[];
  readonly attrs?: Readonly<Record<string, Answer>>;
}

function at(month: number, day: number): string {
  return `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T10:00:00.000Z`;
}

let counter = 0;

function review(
  key: ProductKey | "store",
  rating: number,
  author: string | null,
  title: string | null,
  body: string,
  when: string,
  extra: Extra = {},
): MockReview {
  counter += 1;
  const product = key === "store" ? null : DEMO_PRODUCTS[key];
  return {
    id: `${key}-${counter}`,
    subjectKind: key === "store" ? "store" : "product",
    productId: product?.id ?? null,
    ...(key === "serum" ? { variantId: counter % 2 === 1 ? "30ml" : "60ml" } : {}),
    productTitle: product?.title ?? null,
    productUrl: product?.url ?? null,
    rating,
    title,
    body,
    authorName: author,
    verifiedBuyer: extra.verified ?? true,
    insiderLabel: extra.insider ?? null,
    incentiveDisclosed: extra.incentive ?? false,
    submittedAt: when,
    replies: extra.reply ? [{ body: extra.reply, postedAt: at(12, 20) }] : [],
    media: extra.media ?? [],
    attributes: key === "store" || !extra.attrs ? [] : attributesFor(key, extra.attrs),
    helpfulYesCount: extra.helpful ?? 0,
    helpfulNoCount: extra.unhelpful ?? 0,
  };
}

const serumReviews: MockReview[] = [
  review(
    "serum",
    5,
    "Marisol T.",
    "My dry patches are gone",
    "Two weeks in and the flaky spots around my nose have settled. It sinks in fast and layers well under sunscreen.",
    at(12, 14),
    {
      helpful: 24,
      attrs: { skin_type: "Dry", age_range: "25–34", used_with: ["Moisturizer", "Sunscreen"] },
      media: [photo("m-serum-1", "#7fd1c7", "#3a7bd5", "orbs")],
      reply: "Thank you, Marisol. Dry skin loves a second layer at night, so try that next.",
    },
  ),
  review(
    "serum",
    5,
    "Dev",
    "Staff pick, and I mean it",
    "I help pack these orders, so I am biased, but the texture is the lightest of any serum I have tried.",
    at(12, 9),
    { insider: "Employee", helpful: 6, attrs: { skin_type: "Combination", age_range: "35–44" } },
  ),
  review(
    "serum",
    4,
    "Hana K.",
    "Lovely, slightly sticky",
    "Hydrating and gentle. It feels a little tacky for the first minute, then it is fine.",
    at(11, 28),
    { helpful: 11, attrs: { skin_type: "Oily", age_range: "18–24", used_with: ["Sunscreen"] } },
  ),
  review(
    "serum",
    5,
    "Priya N.",
    "Sensitive skin approved",
    "No stinging and no redness. I patch tested first and had no reaction.",
    at(11, 19),
    {
      helpful: 17,
      attrs: { skin_type: "Sensitive", age_range: "25–34", used_with: ["Retinol"] },
      media: [
        photo("m-serum-2", "#f6d365", "#fda085", "waves"),
        video("m-serum-v", "#a18cd1", "#fbc2eb"),
      ],
    },
  ),
  review(
    "serum",
    3,
    "Colm",
    "Fine, not magic",
    "Pleasant and mild. I did not see a big change in a month, but I like how it feels.",
    at(11, 2),
    { helpful: 5, unhelpful: 1, attrs: { skin_type: "Normal", age_range: "45–54" } },
  ),
  review(
    "serum",
    2,
    "Beatrix",
    "Broke me out",
    "I got small bumps along my jaw after ten days. I stopped using it and they cleared up.",
    at(10, 21),
    {
      helpful: 9,
      unhelpful: 2,
      attrs: { skin_type: "Oily", age_range: "25–34" },
      reply:
        "We are sorry to hear this, Beatrix. Please write to us and we will help you find a better fit.",
    },
  ),
  review(
    "serum",
    1,
    "Anon",
    "Leaked in transit",
    "The bottle arrived with the cap cracked and half the product gone. Support replied, but it took a week.",
    at(10, 7),
    {
      helpful: 13,
      unhelpful: 1,
      verified: false,
      reply: "That is not the standard we aim for. A replacement is on its way.",
    },
  ),
  review(
    "serum",
    5,
    "Selin A.",
    "Free sample, honest review",
    "I received this free in exchange for a review. It absorbs quickly and my skin looks calmer by the evening.",
    at(9, 30),
    { incentive: true, helpful: 3, attrs: { skin_type: "Dry", age_range: "35–44" } },
  ),
  review(
    "serum",
    4,
    "Jordan P.",
    "Good value for the size",
    "A little goes a long way. The dropper is easy to control.",
    at(9, 12),
    {
      helpful: 4,
      attrs: {
        skin_type: "Combination",
        age_range: "25–34",
        used_with: ["Vitamin C", "Sunscreen"],
      },
    },
  ),
  review(
    "serum",
    5,
    "Wen L.",
    "Repurchased twice",
    "Third bottle now. It has become the one step I never skip.",
    at(8, 25),
    { helpful: 8, attrs: { skin_type: "Normal", age_range: "35–44" } },
  ),
];

const hoodieReviews: MockReview[] = [
  review(
    "hoodie",
    5,
    "Tomás R.",
    "Heavy in the best way",
    "The fabric has real weight and the hood holds its shape. I wear it on every cold commute.",
    at(12, 18),
    {
      helpful: 19,
      attrs: { size_ordered: "L", comfort: 5 },
      media: [photo("m-hoodie-1", "#434343", "#6b7b8c", "tiles")],
    },
  ),
  review(
    "hoodie",
    4,
    "Ingrid",
    "Runs a touch large",
    "Cosy and well made. I would size down if you like a fitted look.",
    at(12, 5),
    { helpful: 14, attrs: { size_ordered: "M", comfort: 4 } },
  ),
  review(
    "hoodie",
    5,
    "Kofi B.",
    "Washes well",
    "Ten washes in and no pilling. The colour is still deep.",
    at(11, 22),
    { helpful: 7, attrs: { size_ordered: "XL", comfort: 5 } },
  ),
  review(
    "hoodie",
    2,
    "Lena S.",
    "Sleeves too short",
    "The body fits, but the sleeves stop above my wrist. Nice fabric, wrong proportions for me.",
    at(11, 10),
    { helpful: 12, unhelpful: 3, attrs: { size_ordered: "S", comfort: 3 } },
  ),
  review(
    "hoodie",
    5,
    "Rafael",
    "Affiliate link, real opinion",
    "I earn a small commission when you buy through my link. I still bought one with my own money first, and it is great.",
    at(10, 29),
    {
      insider: "Affiliated",
      incentive: true,
      helpful: 2,
      verified: false,
      attrs: { size_ordered: "M", comfort: 5 },
    },
  ),
  review(
    "hoodie",
    3,
    "<img src=x onerror=alert(1)>",
    "<img src=x onerror=alert(1)>",
    "This review includes <img src=x onerror=alert(1)> to show that markup is escaped and never runs.",
    at(10, 16),
    { helpful: 1, attrs: { size_ordered: "M", comfort: 3 } },
  ),
  review(
    "hoodie",
    4,
    "Amara D.",
    "Warm without bulk",
    "Good layer under a coat. The pocket is deep enough for a phone and gloves.",
    at(10, 3),
    {
      helpful: 6,
      attrs: { size_ordered: "M", comfort: 4 },
      media: [photo("m-hoodie-2", "#2c3e50", "#4ca1af", "rays")],
    },
  ),
  review(
    "hoodie",
    1,
    "Viktor",
    "Zipper pocket tore",
    "The pocket seam split on the second wear. I expected better for this price.",
    at(9, 20),
    {
      helpful: 10,
      unhelpful: 1,
      attrs: { size_ordered: "L", comfort: 2 },
      reply: "Thanks for telling us, Viktor. We have sent you a return label and a refund link.",
    },
  ),
  review(
    "hoodie",
    5,
    "Noor",
    "Gift that landed",
    "Bought it for my brother. He has not taken it off since.",
    at(9, 1),
    { helpful: 3, attrs: { size_ordered: "L", comfort: 5 } },
  ),
  review(
    "hoodie",
    4,
    "Sam O.",
    "Very good, hood is big",
    "Great fabric and stitching. The hood is roomy, which I like.",
    at(8, 14),
    { helpful: 2, attrs: { size_ordered: "XL", comfort: 4 } },
  ),
];

const candleReviews: MockReview[] = [
  review(
    "candle",
    5,
    "Odette M.",
    "Fills the room, not the headache",
    "The cedar and fig scent is soft but noticeable. It burned evenly for the whole first night.",
    at(12, 21),
    {
      helpful: 15,
      attrs: { room_size: "Medium", scent_strength: 4 },
      media: [photo("m-candle-1", "#f7b733", "#fc4a1a", "orbs")],
    },
  ),
  review(
    "candle",
    4,
    "Jun",
    "Quiet flame, lovely jar",
    "Clean burn and no soot. I reuse the jar for pens.",
    at(12, 11),
    { helpful: 8, attrs: { room_size: "Small", scent_strength: 3 } },
  ),
  review(
    "candle",
    5,
    "Cassidy",
    "Sent a free one, still honest",
    "The brand gave me this candle at no cost. I would buy it anyway because the scent is warm and calm.",
    at(11, 30),
    {
      insider: "Affiliated",
      incentive: true,
      helpful: 4,
      verified: false,
      attrs: { room_size: "Medium", scent_strength: 4 },
    },
  ),
  review(
    "candle",
    3,
    "Mateus",
    "Scent is faint",
    "Pretty, but I could barely smell it from the next room. Better for a desk than a lounge.",
    at(11, 12),
    { helpful: 9, unhelpful: 2, attrs: { room_size: "Large", scent_strength: 2 } },
  ),
  review(
    "candle",
    1,
    "Elodie",
    "Wick drowned in wax",
    "The wick sank on the second burn and I could not relight it. Disappointing.",
    at(11, 1),
    {
      helpful: 11,
      unhelpful: 1,
      attrs: { room_size: "Medium", scent_strength: 1 },
      reply:
        "We are sorry, Elodie. Wick problems are rare, and we would like to send a new candle.",
    },
  ),
  review(
    "candle",
    5,
    "Hiro T.",
    "Burn time is real",
    "I got about forty hours before it was down to the last centimetre.",
    at(10, 18),
    { helpful: 6, attrs: { room_size: "Medium", scent_strength: 4 } },
  ),
  review(
    "candle",
    4,
    "Freya",
    "Cosy winter staple",
    "I light it with dinner and it makes the whole flat smell like a bakery with a fireplace.",
    at(10, 2),
    {
      helpful: 5,
      attrs: { room_size: "Large", scent_strength: 4 },
      media: [photo("m-candle-2", "#c471f5", "#fa71cd", "waves")],
    },
  ),
  review(
    "candle",
    2,
    "Dominic",
    "Too sweet for me",
    "Well made, but the fig note turns sugary after an hour. Not for everyone.",
    at(9, 9),
    { helpful: 3, unhelpful: 1, attrs: { room_size: "Small", scent_strength: 3 } },
  ),
  review(
    "candle",
    5,
    "Aiko",
    "Third one bought",
    "Gave two as gifts and kept one. All three burned cleanly.",
    at(8, 30),
    { helpful: 2, attrs: { room_size: "Medium", scent_strength: 5 } },
  ),
];

const storeReviews: MockReview[] = [
  review(
    "store",
    5,
    "Pia W.",
    "Fast and friendly",
    "My order shipped in a day and the packaging was plain and tidy. Support answered in an hour.",
    at(12, 19),
    { helpful: 9 },
  ),
  review(
    "store",
    4,
    "Mo",
    "Good shop, slow courier",
    "The products are as described. The courier took a week, but the shop kept me updated.",
    at(12, 1),
    { helpful: 4 },
  ),
  review(
    "store",
    2,
    "Greta",
    "Returns were a hassle",
    "I had to email twice before my return label arrived. The refund itself was quick.",
    at(11, 14),
    {
      helpful: 6,
      unhelpful: 1,
      reply: "Thank you, Greta. We have changed our returns form so labels are sent at once.",
    },
  ),
  review(
    "store",
    5,
    "Yusuf",
    "Would shop again",
    "Clear sizing notes and honest photos. Everything matched.",
    at(10, 25),
    { helpful: 3 },
  ),
  review(
    "store",
    1,
    null,
    "Parcel never came",
    "Tracking stalled for ten days. I was refunded in the end, but it was stressful.",
    at(10, 4),
    { verified: false, helpful: 7, unhelpful: 1 },
  ),
];

const PRODUCT_REVIEWS: Record<ProductKey, readonly MockReview[]> = {
  serum: serumReviews,
  hoodie: hoodieReviews,
  candle: candleReviews,
};

// -----------------------------------------------------------------------------------------------
// Attribute rollups (W1-C `AttributeRollup`), computed from the reviews so filters and numbers agree.
// -----------------------------------------------------------------------------------------------

function rollups(key: ProductKey) {
  const reviews = PRODUCT_REVIEWS[key];
  return QUESTIONS[key].map((q) => {
    const answers = reviews.flatMap(
      (r) => r.attributes?.filter((a) => a.key === q.attributeKey) ?? [],
    );
    const common = { attributeKey: q.attributeKey, label: q.label, totalResponses: answers.length };
    if (q.kind === "scale_1_5") {
      const scaleHistogram = [1, 2, 3, 4, 5].map(
        (n) => answers.filter((a) => a.numericScale === n).length,
      );
      const points = scaleHistogram.reduce((sum, n, i) => sum + n * (i + 1), 0);
      return {
        ...common,
        kind: q.kind,
        scaleLabels: { low: q.lowLabel, mid: q.midLabel, high: q.highLabel },
        averageScale: answers.length ? Math.round((points / answers.length) * 100) / 100 : null,
        scaleHistogram,
      };
    }
    const picks = (a: MockAttribute): string[] =>
      q.kind === "multi_choice" ? (JSON.parse(a.valueText) as string[]) : [a.valueText];
    const options = q.options ?? [];
    return {
      ...common,
      kind: q.kind,
      options,
      optionCounts: options.map((option) => {
        const count = answers.filter((a) => picks(a).includes(option)).length;
        const percent = answers.length ? Math.round((count / answers.length) * 1000) / 10 : 0;
        return { option, count, percent };
      }),
      ...(q.kind === "profile_attribute" ? { displayOnReviewCard: q.displayOnReviewCard } : {}),
    };
  });
}

function aiSummary(
  reviews: readonly MockReview[],
  summaryText: string,
  positiveThemes: readonly string[],
  criticalThemes: readonly string[],
) {
  const ratings = reviews.map((r) => r.rating);
  return {
    summaryText,
    sourceReviewCount: reviews.length,
    minRatingSeen: Math.min(...ratings),
    maxRatingSeen: Math.max(...ratings),
    positiveThemes,
    criticalThemes,
  };
}

function qa(
  id: string,
  body: string,
  author: string,
  answers: readonly { kind: "merchant" | "verified_buyer"; by: string; text: string }[],
) {
  return {
    id,
    state: "published",
    body,
    authorDisplayName: author,
    submittedAt: at(11, 5),
    publishedAt: at(11, 6),
    answers: answers.map((a) => ({ authorKind: a.kind, authorDisplayName: a.by, body: a.text })),
  };
}

const byProduct = <T>(make: (key: ProductKey) => T): Record<string, T> =>
  Object.fromEntries(
    (Object.keys(DEMO_PRODUCTS) as ProductKey[]).map((key) => [DEMO_PRODUCTS[key].id, make(key)]),
  );

export const DEMO_FIXTURES: MockFixtures = {
  publicKey: PUBLIC_KEY,
  reviews: [...serumReviews, ...hoodieReviews, ...candleReviews, ...storeReviews],
  questions: {
    [DEMO_PRODUCTS.serum.id]: [
      qa("q-serum-1", "Is it safe to use with retinol?", "Ines", [
        {
          kind: "merchant",
          by: "Dewdrop Team",
          text: "Yes. Use it first, wait a minute, then apply retinol. Skip it on days your skin feels raw.",
        },
        {
          kind: "verified_buyer",
          by: "Marisol T.",
          text: "I use both at night and it has been fine for me.",
        },
      ]),
      qa("q-serum-2", "How long does one bottle last?", "Pat", [
        { kind: "verified_buyer", by: "Wen L.", text: "About ten weeks with two drops a day." },
      ]),
    ],
    [DEMO_PRODUCTS.hoodie.id]: [
      qa("q-hoodie-1", "Does it shrink in the dryer?", "Jo", [
        {
          kind: "merchant",
          by: "Fieldnote Team",
          text: "Cold wash and low heat keeps the fit. A hot dryer can shrink it by about one centimetre.",
        },
      ]),
    ],
    [DEMO_PRODUCTS.candle.id]: [
      qa("q-candle-1", "Is the jar recyclable?", "Remy", [
        {
          kind: "merchant",
          by: "Lantern Hour",
          text: "Yes. Clean out the leftover wax first, then the glass goes in your normal glass recycling.",
        },
        {
          kind: "verified_buyer",
          by: "Jun",
          text: "I soak mine in hot water and the wax floats right out.",
        },
      ]),
      qa("q-candle-2", "What is the burn time?", "Alex", []),
    ],
  },
  attributeRollups: byProduct(rollups),
  customQuestions: byProduct((key) => QUESTIONS[key]),
  aiSummaries: {
    [DEMO_PRODUCTS.serum.id]: aiSummary(
      serumReviews,
      "Most buyers find the serum light, gentle and quick to absorb, especially on dry and sensitive skin. A few with oily skin had breakouts, and one parcel arrived leaking.",
      ["Absorbs quickly", "Gentle on sensitive skin", "Good value"],
      ["Breakouts on oily skin", "Packaging damage"],
    ),
    [DEMO_PRODUCTS.hoodie.id]: aiSummary(
      hoodieReviews,
      "Buyers praise the heavy fabric and how it washes. Sizing runs a little large, and two people had stitching or sleeve-length problems.",
      ["Heavy, durable fabric", "Holds colour in the wash", "Warm"],
      ["Runs large", "Pocket seam failure", "Short sleeves"],
    ),
    [DEMO_PRODUCTS.candle.id]: aiSummary(
      candleReviews,
      "The candle burns cleanly with a soft cedar and fig scent. Reviewers disagree on strength, and one wick sank after the first burn.",
      ["Clean, even burn", "Warm scent", "Reusable jar"],
      ["Faint in large rooms", "Wick sank once"],
    ),
  },
  groupRollups: {
    [DEMO_PRODUCTS.serum.id]: {
      publishedCount: 46,
      verifiedCount: 39,
      averageRating: 4.3,
      groupKeys: ["dewdrop-serum-family"],
      includesCrossStoreShares: true,
    },
  },
  extraRatings: Object.fromEntries(
    DEMO_GRID_IDS.map((id, i) => [
      id,
      // A spread of counts and averages, including a product with no reviews yet.
      i === 11
        ? { count: 0, average: null }
        : {
            count: 3 + ((i * 37) % 420),
            average: Math.round((3.4 + ((i * 7) % 16) / 10) * 10) / 10,
          },
    ]),
  ),
  config: {
    showVerifiedBadge: true,
    showPhotos: true,
    pageSize: 5,
    richSnippetsProductJsonLd: true,
  },
};

export const DEMO = DEMO_FIXTURES;
