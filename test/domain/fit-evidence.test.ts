import { expect, it } from "vitest";
import {
  compareFit,
  FIT_LIMIT,
  FIT_PERIOD,
  fitExcerpts,
  fitWindow,
  merchantFitReport,
} from "../../src/domain/fit-evidence.ts";
import { widthLabels } from "../support/fit-labels.ts";
import { fitReviewCases } from "../support/fit-review-cases.ts";

it.each(fitReviewCases)("keeps only supported directions in %s", (body, signals) => {
  const excerpts = fitExcerpts(body);
  expect([...excerpts.keys()]).toEqual(signals);
  for (const quote of excerpts.values()) expect(body).toContain(quote);
});

it.each(["The boots are narrow in size 8.5.", "I ordered size 8 but these shoes are narrow."])(
  "keeps the shoe size in %s",
  (text) => {
    expect([...fitExcerpts(text)]).toEqual([["narrow", text]]);
  },
);

it.each(widthLabels)("returns only the labeled fit evidence for %s", (body, signal) => {
  expect([...fitExcerpts(body)]).toEqual(signal ? [[signal, body]] : []);
});

it.each([
  "Runs narrow, call ５５５ １１１ ２２２２.",
  "Runs narrow, call 555\u200b1112222.",
  "Runs narrow, call ５５５ — １１１ — ２２２２.",
  "Runs narrow, see [photo](/somewhere).",
  "Runs narrow, see www.example.org.",
  "Runs narrow, tracking 123A.",
  "Runs narrow, I live at 18 Oak Ave",
  "Runs narrow, I live at One Oak Avenue.",
  "Runs narrow in size 9, 12 Poplar Blvd.",
  "Runs narrow, my address is on file.",
  "Runs narrow, P.O. Box 17.",
  "Runs narrow, please deliver to 42 West Lake Road.",
  "Runs narrow, I moved to 123 Main St.",
  "Runs narrow, apartment 8B.",
  "Runs narrow, Ava＠example.org.",
  "Runs narrow, " + "x".repeat(228),
])("skips a risky or oversized quotation and still cites the next sentence", (risky) => {
  const quote = "The toe box is roomy.";
  expect([...fitExcerpts(risky + ". " + quote)]).toEqual([["wide", quote]]);
});

it("keeps buyer observations when preceded by a first-person introduction", () => {
  expect([...fitExcerpts("I found that these boots have a narrow toe box.")]).toEqual([
    ["narrow", "I found that these boots have a narrow toe box."],
  ]);
  expect([...fitExcerpts("The sneakers have a roomy fit.")]).toEqual([
    ["wide", "The sneakers have a roomy fit."],
  ]);
});

it.each([
  "Runs narrow. Sorry, I meant a different product.",
  "The other pair was the one I bought. It is very wide.",
  "The toe box is narrow. I take that back.",
])("abstains when the surrounding review withdraws or redirects the observation", (body) => {
  expect([...fitExcerpts(body)]).toEqual([]);
});

it.each([
  ["My trainers run on the narrow side.", "narrow"],
  ["They're way too narrow for my feet.", "narrow"],
  ["These flats are tight across the ball of my foot.", "narrow"],
  ["The toe box is too tight.", "narrow"],
  ["The width feels a bit snug for me.", "narrow"],
  ["These shoes fit tight across my feet.", "narrow"],
  ["I found these boots to be narrow.", "narrow"],
  ["I found these sneakers narrow.", "narrow"],
  ["The width is normal in size 8.5.", "standard"],
  ["These shoes squeeze the sides of my feet.", "narrow"],
  ["These sandals run a little narrower than usual.", "narrow"],
  ["These boots are wide in the toe area.", "wide"],
  ["The forefoot feels really roomy.", "wide"],
  ["The shoes have a wide toe box.", "wide"],
  ["They fit wider than average.", "wide"],
  ["The toe box feels generous.", "wide"],
  ["There's plenty of room across my forefoot.", "wide"],
  ["My toes have lots of space.", "wide"],
  ["These are roomy across the ball of my foot.", "wide"],
  ["These shoes are a standard width.", "standard"],
  ["The width is about average.", "standard"],
  ["The width was spot on for me.", "standard"],
  ["The width is regular.", "standard"],
  ["The width was exactly right.", "standard"],
  ["The width is just right for my feet.", "standard"],
  ["These are medium width.", "standard"],
])("cites an explicit width observation verbatim in %s", (quote, signal) => {
  expect([...fitExcerpts(quote)]).toEqual([[signal, quote]]);
});

it.each([
  "The straps are tighter than usual.",
  "I found the sidewalk narrow.",
  "These are roomy around my ankles.",
  "There is plenty of room in the shipping box.",
  "The toe box has a wide selection of colors.",
  "I ordered size 8, medium width.",
  "The width is regular according to the chart.",
  "The forefoot feels a little tight at the ankle.",
  "I wanted these to be narrow.",
  "These shoes are tight at the ankle.",
  "The shoebox has a wide lid.",
  "The return window feels generous.",
  "I ordered these flats in a standard width.",
  "My own feet are medium width.",
  "The width is normal for a shipping box.",
  "The width is about average according to my friend.",
  "I heard these sandals run on the narrow side.",
  "The heel seems wider than average.",
  "I wish they fit wider than average.",
  "They're too narrow for my feet. I meant my old sandals.",
  "These flats run narrow. Scratch that.",
  "These shoes are a standard width, email me at a@example.invalid.",
  "The forefoot feels roomy, order number 12345.",
  "The toe box feels generous, but is it wide enough?",
  "The product page says these shoes are a standard width.",
  "They fit wider than the belt.",
  "These sandals come in a wide fit.",
])("rejects weak, unrelated, withdrawn or unsafe evidence in %s", (quote) => {
  expect([...fitExcerpts(quote)]).toEqual([]);
});

it("preserves both directions of a direct mixed-width observation", () => {
  const quote = "The toe box feels generous but these shoes squeeze the sides of my feet.";
  expect([...fitExcerpts(quote)]).toEqual([
    ["wide", quote],
    ["narrow", quote],
  ]);
});

it("keeps the original wording and one citation per direction per review", () => {
  const body = "Too tight across my toes. The toe box is narrow. My toes have plenty of room.";
  const evidence = fitWindow([{ id: "r", revision: 2, body }], FIT_PERIOD);
  expect(evidence).toMatchObject({
    matched: 1,
    mentions: { narrow: 1, wide: 1, standard: 0 },
    citations: [
      { reviewId: "r", revision: 2, signal: "narrow", quote: "Too tight across my toes." },
      { reviewId: "r", revision: 2, signal: "wide", quote: "My toes have plenty of room." },
    ],
  });
});

const sampleWindow = (body: string, count: number, period = 2) =>
  fitWindow(
    Array.from({ length: count }, (_, i) => ({
      id: String(i),
      revision: 1,
      body: i < 3 ? body : "Nice.",
    })),
    period * FIT_PERIOD,
  );

it("does not infer recurrence from unrelated mentions, short windows or truncated samples", () => {
  const current = sampleWindow("The boots pinch my toes.", 10);
  const previous = sampleWindow("Runs narrow.", 10, 1);
  expect(compareFit(current, previous)).toMatchObject({
    recurringNarrowFit: true,
    narrowShareChangePoints: 0,
  });
  for (const count of [9, FIT_LIMIT + 1]) {
    expect(compareFit(current, sampleWindow("Runs narrow.", count, 1))).toMatchObject({
      recurringNarrowFit: false,
      narrowShareChangePoints: null,
    });
  }
  expect(compareFit(sampleWindow("The packaging was too narrow.", 10), previous)).toMatchObject({
    recurringNarrowFit: false,
    status: "insufficient",
    fallback: "read_reviews",
  });
});

it.each([
  ["en", "Runs narrow.", "True to size. The width is perfect."],
  ["es", "La horma es estrecha.", "El ancho es normal."],
] as const)(
  "withholds the %s trend when either period lacks distinct width evidence",
  (language, narrow, standard) => {
    const rows = (matches: number, claim: string = standard) =>
      Array.from({ length: 10 }, (_, i) => ({
        id: String(i),
        revision: 1,
        body: i < matches ? claim : "—",
      }));
    const report = (recent: number, earlier: number, claim: string = narrow) =>
      merchantFitReport(rows(recent, claim), rows(earlier), 2 * FIT_PERIOD, language);
    for (const matches of [0, 1, 2]) {
      expect(report(matches, matches)).toMatchObject({
        status: "insufficient",
        narrowShareChangePoints: null,
        fallback: "read_reviews",
      });
      expect(report(3, matches)).toMatchObject({
        status: "mentions",
        current: { sampled: 10, matched: 3 },
        narrowShareChangePoints: null,
        recurringNarrowFit: false,
      });
      expect(report(matches, 3).narrowShareChangePoints).toBeNull();
    }
    expect(report(3, 3).narrowShareChangePoints).toBe(30);
    expect(report(3, 3, standard).narrowShareChangePoints).toBe(0);
  },
);

function variantSample(
  variantId: string | null,
  count: number,
  complaints: number,
  prefix: string,
) {
  return Array.from({ length: count }, (_, i) => ({
    id: prefix + i,
    revision: 1,
    variantId,
    body:
      i < complaints
        ? "Runs narrow. The toes feel cramped. These boots run narrow."
        : "No complaints.",
  }));
}

it("discloses recurring variants only with complete, distinct samples in both windows", () => {
  const end = 2 * FIT_PERIOD;
  const current = variantSample("blue", 10, 3, "current");
  const previous = variantSample("blue", 10, 3, "previous");
  const other = variantSample("red", 10, 4, "red");
  const report = merchantFitReport([...current, ...other], previous, end);
  expect(report.recurringVariants).toEqual([
    {
      variantId: "blue",
      current: { sampled: 10, narrow: 3 },
      previous: { sampled: 10, narrow: 3 },
    },
  ]);
  expect(report.current).toEqual(fitWindow([...current, ...other], end));
  for (const short of [
    variantSample("blue", 9, 3, "few"),
    variantSample("blue", 10, 2, "rare"),
    other,
  ]) {
    expect(merchantFitReport(short, previous, end).recurringVariants).toEqual([]);
    expect(merchantFitReport(current, short, end).recurringVariants).toEqual([]);
  }
  for (const id of [null, "bad variant", "buyer@example.com"]) {
    expect(
      merchantFitReport(variantSample(id, 10, 3, "cur"), variantSample(id, 10, 3, "prev"), end)
        .recurringVariants,
    ).toEqual([]);
  }
  const full = variantSample("blue", FIT_LIMIT, 3, "full");
  const clipped = [...full, ...other];
  expect(merchantFitReport(full, previous, end).recurringVariants).toHaveLength(1);
  expect(merchantFitReport(clipped, previous, end)).not.toHaveProperty("recurringVariants");
  expect(merchantFitReport(current, clipped, end)).not.toHaveProperty("recurringVariants");
});

it("keeps withdrawn reports out of product and variant trends", () => {
  const withdrawn = [
    "Runs narrow. Correction: I meant my old trainers.",
    "The toe box is narrow. Please disregard my review.",
    "The boots run narrow. I retract that.",
  ];
  const period = (prefix: string) =>
    variantSample("blue", 10, 0, prefix).map((row, index) => ({
      ...row,
      body: withdrawn[index] ?? row.body,
    }));
  const report = merchantFitReport(period("current"), period("previous"), 2 * FIT_PERIOD);
  expect(report).toMatchObject({
    recurringNarrowFit: false,
    recurringVariants: [],
    narrowShareChangePoints: null,
    current: { sampled: 10, matched: 0, citations: [] },
    previous: { sampled: 10, matched: 0, citations: [] },
  });
});

it.each([
  ["Both sandals feel too wide even with socks.", ["wide"]],
  ["The left boot runs narrow and the right boot runs wide.", ["narrow", "wide"]],
  ["The right sneaker feels too narrow, but the left one fits wide.", ["narrow", "wide"]],
  ["On my feet these loafers feel like a regular width.", ["standard"]],
  ["I would call them wide if I tried them.", []],
  ["My left foot is wide and the right one is narrow.", []],
  ["The toe box feels cramped around my toes.", ["narrow"]],
  ["The toe box is roomy in the front.", ["wide"]],
  ["The left shoe rack is wide.", []],
  ["These have a really wide selection.", []],
  ["The loafers are narrow even though I have never tried them.", []],
  ["The shipping box has a nice wide toe box.", []],
  ["The left shoe rack is wide, but the right one is narrow.", []],
  ["The right sneaker runs wide, but the right one feels narrow.", ["wide"]],
  ["These flats run narrow. I meant the old ones.", []],
  ["These trainers feel wider than usual. That was for another pair.", []],
  ["The right boot runs narrow. Correction, I meant the old one.", []],
  ["The shoes feel wide even with socks. I retract this.", []],
  ["The shoes are narrow even with socks, phone 555-0101.", []],
] as const)("checks shoe-specific context in %s", (body, expected) => {
  const signals = fitExcerpts(body);
  expect([...signals.keys()]).toEqual(expected);
  expect([...signals.values()].every((q) => q === body)).toBe(true);
});

it.each([
  ["My forefoot is wide while my heel is narrow.", []],
  ["Wide across the forefoot but narrow at the heel, that's my foot shape.", []],
  ["The left boot feels narrow while the right sandal feels wide.", []],
  ["These shoes feel tight across my forefoot but the toe box feels roomy.", ["narrow", "wide"]],
  ["The shoe box is short while the width is narrow.", []],
  ["Wide across the forefoot but narrow at the heel, that's the shape of my foot.", []],
  ["The shipping box is short while the width is narrow.", []],
  ["My forefoot is wide while the heel is narrow.", []],
  ["The toe box feels roomy while the heel feels tight.", ["wide", "narrow"]],
  ["The heel cup is roomy while the toe box is narrow.", ["wide", "narrow"]],
  ["The toe box is roomy while my forefoot is narrow.", ["wide"]],
  ["The left clog feels narrow while I find the right boot too wide.", []],
  ["The left clog feels narrow while I find the left clog too wide.", ["narrow"]],
  ["The left clog feels narrow while I find the right clog too wide.", ["narrow", "wide"]],
  ["I found the left clog narrow while the left clog feels wide.", ["narrow"]],
  ["I found the left clog narrow while the right one feels wide.", ["narrow", "wide"]],
  ["My left midfoot is wide.", []],
  ["My forefoot is wide and my right forefoot is narrow.", []],
  [
    "The left boot is narrow at the heel but the left boot is wide across the toes.",
    ["narrow", "wide"],
  ],
  ["The left boot is wide but the left boot has a narrow toe box.", ["wide", "narrow"]],
  ["The left clog is wide at the heel but the left clog is narrow at the heel.", ["wide"]],
  ["My forefoot is narrow.", []],
  ["My midfoot is wide.", []],
  ["The left boot feels narrow while the left boot feels wide.", ["narrow"]],
  ["The right sneaker feels wide but my right sneaker feels narrow.", ["wide"]],
  ["The left boot feels narrow while the right boot feels wide.", ["narrow", "wide"]],
  ["The left clog runs wide but the right one feels narrow.", ["wide", "narrow"]],
  ["The toe box is nice and wide.", ["wide"]],
  ["My clogs have a nice and wide selection of colors.", []],
  ["The midfoot is tight but the toe box feels roomy.", ["narrow", "wide"]],
  ["These boots are narrow at the heel but wide across the toes.", ["narrow", "wide"]],
  ["Wide across the toes.", []],
  ["The shipping box is narrow but wide across the toes.", []],
  ["These clogs run wide. I meant my other clogs.", []],
  ["The heel is narrow but the toe box looks fine.", []],
  ["The heel is wide but the toe box is narrow.", ["wide", "narrow"]],
  ["Narrow across the forefoot but wide at the heel.", ["narrow", "wide"]],
  ["The right shoe is narrow but the left one has a roomy toe box.", ["narrow", "wide"]],
  ["The left boot feels narrow, but the right feels wide.", ["narrow", "wide"]],
  ["Right shoe runs wide while the left one runs narrow.", ["wide", "narrow"]],
  ["My right sneaker is wide and my left is narrow.", ["wide", "narrow"]],
  ["The toe box is roomy but the heel is narrow.", ["wide", "narrow"]],
  ["These boots are narrow in the toe box but wide at the heel.", ["narrow", "wide"]],
  ["They are wide at the heel and narrow across the forefoot.", ["wide", "narrow"]],
  ["The heel cup is narrow while the toe box feels roomy.", ["narrow", "wide"]],
  ["My right foot feels wide but my left feels narrow.", []],
  ["The left boot feels narrow but the right sleeve is wide.", ["narrow"]],
  ["The left boot feels narrow but the left feels wide.", ["narrow"]],
  ["The toe box is roomy but my heel is narrow.", ["wide"]],
  ["The toe box feels tight but wide selection of colors.", ["narrow"]],
  ["The box is narrow but wide at the heel.", []],
  ["The right shoe runs wide while the left is not narrow.", []],
  ["Left boot runs wide but the right feels narrow. I meant the other pair.", []],
  ["Left boot runs wide but the right feels narrow, email me at a@example.org.", []],
] as const)("preserves the shoe context of both sides in %s", (quote, expected) => {
  expect([...fitExcerpts(quote)]).toEqual(expected.map((signal) => [signal, quote]));
});
