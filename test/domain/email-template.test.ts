import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  fromReviewsProfileV1,
  toReviewsProfileV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  EMAIL_TEXT_FIELDS,
  VETTED_SOLICITATION_LOCALES,
  VETTED_SOLICITATION_PRESET_IDS,
  VETTED_SOLICITATION_TEMPLATES,
  assembledEmailCopyIsRatingGated,
  authoritativeEmailTemplateForOffer,
  emailCopyProblem,
  isRatingGatedCopy,
  isVettedEmailTemplate,
  isVettedSolicitationLocale,
  isVettedSolicitationPresetId,
  renderVettedSolicitationTemplate,
  type EmailTextField,
  itemReviewUrl,
  renderReviewRequestEmail,
  resolveEmailTemplate,
  type EmailTemplateConfig,
  type ReviewRequestEmailInput,
} from "../../src/domain/email-template.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  diffProfile,
  exportProfile,
  parseProfile,
  profileSha256,
} from "../../src/domain/reviews-profile.ts";
import { EMAIL_STRINGS, SUPPORTED_LOCALES } from "../../src/domain/locales.ts";
import {
  DEFAULT_SMS_SETTINGS,
  assembledSmsCopyIsRatingGated,
  authoritativeSmsTemplateForOffer,
  isVettedSmsTemplate,
  renderSmsRequestText,
  smsCopyProblem,
} from "../../src/domain/sms-settings.ts";
import {
  renderStructuredIncentiveDisclosure,
  type IncentiveDisclosureFacts,
} from "../../src/domain/incentive-disclosure.ts";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const COLLECT = "https://reviews.example.com/v1/collect/tok_abc";

function input(overrides: Partial<ReviewRequestEmailInput> = {}): ReviewRequestEmailInput {
  return {
    template: undefined,
    step: "first",
    storeName: "Fieldwork Goods",
    collectUrl: COLLECT,
    items: [
      { productId: "mug/1", title: "Stoneware Mug", imageUrl: "https://cdn.example.com/mug.jpg" },
      { productId: "tray-2", title: "Walnut Tray", imageUrl: null },
    ],
    incentiveDisclosure: null,
    postalAddress: "100 Sample Way, Austin, TX 78701",
    unsubscribeUrl: "https://reviews.example.com/v1/unsubscribe/one-click?token=u1",
    ...overrides,
  };
}

function readSchema(name: string) {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "schemas", name), "utf8"));
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
}

describe("renderReviewRequestEmail", () => {
  it("puts the invitation below every product in both requests", () => {
    for (const step of ["first", "reminder"] as const) {
      const { html, text } = renderReviewRequestEmail(input({ step }));
      for (const part of [html, text])
        expect(part.indexOf("Write a review")).toBeGreaterThan(part.indexOf("Walnut Tray"));
    }
  });
  it("links every star 1..5 to the same hosted form, differing only in the rating (FTC 465)", () => {
    const { html } = renderReviewRequestEmail(input());
    for (const item of ["mug/1", "tray-2"]) {
      const base = itemReviewUrl(COLLECT, item);
      const stars = hrefs(html).filter((h) => h.startsWith(`${base}&rating=`));
      expect(stars).toEqual([1, 2, 3, 4, 5].map((n) => `${base}&rating=${n}`));
    }
    expect(itemReviewUrl(COLLECT, "mug/1", 1)).toBe(`${COLLECT}?productId=mug%2F1&rating=1`);
    // No other destination: every link is the hosted form or the unsubscribe page.
    for (const href of hrefs(html)) {
      expect(href.startsWith(COLLECT) || href.includes("/v1/unsubscribe/")).toBe(true);
    }
  });

  it("keeps the order link after the individual product links", () => {
    const { html } = renderReviewRequestEmail(input());
    expect(
      hrefs(html)
        .filter((h) => h.startsWith(COLLECT))
        .at(-1),
    ).toBe(COLLECT);
  });

  it("uses default copy, fills placeholders, and picks the reminder subject", () => {
    expect(renderReviewRequestEmail(input()).subject).toBe(
      "How was your order from Fieldwork Goods?",
    );
    expect(renderReviewRequestEmail(input({ step: "reminder" })).subject).toBe(
      "A quick reminder from Fieldwork Goods",
    );
    const subject = (subjectTemplate: string) =>
      renderReviewRequestEmail(input({ template: { ...DEFAULT_EMAIL_TEMPLATE, subjectTemplate } }))
        .subject;
    expect(subject("{{productTitle}} from {{ storeName }}")).toBe(
      "Stoneware Mug from Fieldwork Goods",
    );
    // An unknown placeholder never passes the copy lint, so a stored one falls back to the default.
    expect(subject("Hi {{customerEmail}}")).toBe("How was your order from Fieldwork Goods?");
  });

  it("escapes every merchant and product string and never emits a script", () => {
    const evil = "<script>alert(1)</script>\"'&";
    const { html, subject, text } = renderReviewRequestEmail(
      input({
        storeName: `${evil}\r\nBcc: x@example.com`,
        items: [{ productId: '"><img onerror=1>', title: evil, imageUrl: null }],
        incentiveDisclosure: evil,
        postalAddress: evil,
      }),
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img onerror");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(subject).not.toMatch(/[\r\n]/);
    expect(text).toContain("<script>alert(1)</script>");
  });

  it("drops non-https or credentialed image and logo URLs, and inert-links bad hrefs", () => {
    const template: EmailTemplateConfig = {
      ...DEFAULT_EMAIL_TEMPLATE,
      logoUrl: "javascript:alert(1)",
    };
    const { html } = renderReviewRequestEmail(
      input({
        template,
        collectUrl: "javascript:alert(1)",
        items: [
          { productId: "p1", title: "A", imageUrl: "http://cdn.example.com/a.jpg" },
          { productId: "p2", title: "B", imageUrl: "https://u:p@cdn.example.com/b.jpg" },
        ],
      }),
    );
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("http://cdn.example.com");
    expect(html).not.toContain("u:p@");
    expect(html).not.toMatch(/<img /);
  });

  it("shows thumbnails, logo, disclosure, unsubscribe link and postal address", () => {
    const { html, text } = renderReviewRequestEmail(
      input({
        template: {
          ...DEFAULT_EMAIL_TEMPLATE,
          logoUrl: "https://cdn.example.com/logo.png",
          accentColor: "#FDE68A",
        },
        incentiveDisclosure: "Reviewers receive a 10% coupon for any honest review.",
      }),
    );
    expect(html).toContain('src="https://cdn.example.com/mug.jpg"');
    expect(html).toContain('src="https://cdn.example.com/logo.png"');
    expect(html).toContain("Reviewers receive a 10% coupon for any honest review.");
    expect(html).toContain('href="https://reviews.example.com/v1/unsubscribe/one-click?token=u1"');
    expect(html).toContain("100 Sample Way, Austin, TX 78701");
    // A light accent gets dark button text.
    expect(html).toContain("color:#111827;text-decoration:none;border-radius:8px");
    expect(text).toContain("Write a review: https://reviews.example.com/v1/collect/tok_abc");
    expect(text).toContain("Unsubscribe: https://reviews.example.com/v1/unsubscribe/");
  });

  it("hides thumbnails and star links when turned off", () => {
    const { html } = renderReviewRequestEmail(
      input({
        template: {
          ...DEFAULT_EMAIL_TEMPLATE,
          showProductThumbnails: false,
          showQuickStarLinks: false,
        },
      }),
    );
    expect(html).not.toContain("mug.jpg");
    expect(html).not.toContain("rating=");
    expect(html).toContain("Review this item");
  });

  it("re-checks stored values before use", () => {
    expect(
      resolveEmailTemplate({
        heading: "<b>x</b>",
        accentColor: "red",
        logoUrl: "http://x.example.com/l.png",
        showQuickStarLinks: "yes",
        ctaLabel: "Review now",
      }),
    ).toEqual({ ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Review now" });
  });
});

describe("emailCopyProblem", () => {
  it.each([
    ["Leave us a 5-star review", "rating_gated"],
    ["Give us five stars!", "rating_gated"],
    ["Write a positive review for 10% off", "rating_gated"],
    ["Coupon only if you loved it", "rating_gated"],
    ["Hi <a href=x>there</a>", "markup"],
    ["Hello {{customerName}}", "placeholder"],
    ["Hello {{store_name}}", "placeholder"],
    ["Your {{order1}} awaits", "placeholder"],
    ["Leave a 4-star review", "rating_gated"],
    ["Leave a 4+ star review", "rating_gated"],
    ["Leave a 5 star review", "rating_gated"],
    ["Leave a 5–star review", "rating_gated"],
    ["Leave a 5—star review", "rating_gated"],
    ["", "length"],
  ] as const)("flags %j as %s", (text, problem) => {
    expect(emailCopyProblem("heading", text)).toBe(problem);
  });

  it("accepts honest, unconditional copy and newlines only in the body", () => {
    expect(emailCopyProblem("heading", "Tell {{storeName}} what you think")).toBeNull();
    expect(
      emailCopyProblem("introBody", "Every honest review gets 10% off.\nGood or bad."),
    ).toBeNull();
    expect(emailCopyProblem("heading", "Two\nlines")).toBe("control");
  });

  it("accepts neutral range copy like 1-5 stars", () => {
    for (const text of ["Rate us 1-5 stars", "Rate us 1–5 stars", "Rate us 1—5 stars"]) {
      expect(emailCopyProblem("heading", text), text).toBeNull();
    }
  });
});

describe("isRatingGatedCopy beyond English (ES/FR/DE/PT/IT/NL)", () => {
  it.each([
    // es
    "Deja una reseña de 5 estrellas para recibir un cupón",
    "Danos cinco estrellas",
    "Califícanos con 4 estrellas o más",
    "Escribe una reseña positiva y recibe un 10% de descuento",
    "Déjanos una buena reseña para recibir un cupón",
    "Cupón solo si te gustó el producto",
    // fr
    "Laissez un avis 5 étoiles pour obtenir un code",
    "Donnez-nous cinq étoiles",
    "Un avis positif pour obtenir un code promo",
    "Laissez-nous un bon avis",
    "Code offert uniquement si vous avez aimé",
    // de
    "Geben Sie uns 5 Sterne",
    "Für einen Gutschein: 5-Sterne-Bewertung abgeben",
    "Fünf Sterne für einen Gutschein",
    "Schreiben Sie eine positive Bewertung für einen Gutschein",
    "Wir freuen uns über eine gute Bewertung",
    "Gutschein nur wenn es Ihnen gefallen hat",
    // pt
    "Dê 5 estrelas e ganhe um cupom",
    "Deixe cinco estrelas",
    "Deixe uma avaliação positiva para ganhar um cupom",
    "Deixe uma boa avaliação",
    "Cupom só se você gostou",
    // it
    "Lascia 5 stelle per ricevere un codice sconto",
    "Dacci cinque stelle",
    "Scrivi una recensione positiva per ottenere un buono",
    "Lasciaci una buona recensione",
    "Sconto solo se ti è piaciuto",
    // nl
    "Geef ons 5 sterren voor een kortingscode",
    "Laat een vijfsterrenreview achter",
    "Schrijf een positieve beoordeling en ontvang korting",
    "Een goede review levert een cadeaubon op",
    "Korting alleen als je tevreden bent",
    // format characters and compatibility forms still fold into the phrase
    "Deja una reseña de ５ estrellas",
    "Laissez un avis posi\u200btif",
  ])("rejects %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(true);
    expect(emailCopyProblem("introBody", text)).toBe("rating_gated");
  });

  it.each([
    // es
    "Comparte tu opinión honesta de 1 a 5 estrellas",
    "¿Qué te pareció tu pedido de {{storeName}}?",
    "Elige un valor del 1 al 5",
    "Tu reseña positiva o negativa nos ayuda a mejorar",
    "Cada reseña honesta recibe un cupón, buena o mala",
    // fr
    "Partagez votre avis honnête",
    "Notez votre commande de 1 à 5 étoiles",
    "Votre avis, positif ou négatif, nous aide",
    // de
    "Teilen Sie Ihre ehrliche Bewertung",
    "Bewerten Sie uns mit 1 bis 5 Sternen",
    "Von eins bis fünf Sternen: Ihre Meinung zählt",
    // pt
    "Compartilhe sua opinião sincera",
    "Avalie de 1 a 5 estrelas",
    "Avalie de 1 até 5 estrelas",
    // it
    "Condividi la tua opinione sincera",
    "Valuta da 1 a 5 stelle",
    "La tua recensione positiva o negativa ci aiuta",
    // nl
    "Deel je eerlijke mening",
    "Beoordeel ons van 1 tot 5 sterren",
    "Vier sterke redenen om te reageren",
  ])("accepts neutral copy %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(false);
    expect(emailCopyProblem("introBody", text)).toBeNull();
  });

  it("accepts every built-in localized request string", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const { starTitle: _perStarLabel, ...copy } = EMAIL_STRINGS[locale];
      for (const [key, text] of Object.entries(copy)) {
        expect(isRatingGatedCopy(text), `${locale}.${key}: ${text}`).toBe(false);
      }
    }
  });
});

describe("isRatingGatedCopy numeric scales and conditional positive-review incentives", () => {
  it.each([
    // numeric top scores and star glyphs
    "Give us 5/5 for a discount",
    "5 out of 5 for 10% off",
    "Rate us 10/10",
    "Leave 4+ stars",
    "Rate us 5/5",
    "Rate us 5.0/5 and save",
    "Leave a 5★ review",
    "Leave us 4+ ⭐️",
    "Leave us ★★★★★",
    "10 out of 10 earns a coupon",
    "Give us full marks for a gift",
    "Donnez-nous 5 sur 5 pour un code",
    "Danos 5 de 5 y recibe un cupón",
    "Geben Sie uns 10 von 10",
    "Dacci 10 su 10",
    "Geef ons 5 uit 5",
    "Danos la nota máxima",
    "Volle Punktzahl für einen Gutschein",
    // conditional positive-review incentives
    "Deja una reseña positiva o recibe un descuento",
    "Deja una reseña positiva para un descuento",
    "Laissez un avis positif pour une réduction",
    "Hinterlasse eine positive Bewertung für einen Rabatt",
    "Deixe uma avaliação positiva para um desconto",
    "Lascia una recensione positiva per uno sconto",
    "Laat een positieve beoordeling achter voor korting",
    "Un avis positif ou un code promo offert",
  ])("rejects %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(true);
    expect(emailCopyProblem("introBody", text)).toBe("rating_gated");
  });

  it.each([
    "Leave an honest review, positive or negative, to receive 10% off",
    "Comparte tu opinión honesta, positiva o negativa, y recibe un 10% de descuento",
    "Tu reseña positiva o mala nos ayuda por igual",
    "Laissez un avis honnête, positif ou négatif, pour recevoir 10 % de réduction",
    "Hinterlasse eine ehrliche Bewertung, positiv oder negativ, für 10 % Rabatt",
    "Deixe uma avaliação sincera, positiva ou negativa, e ganhe 10% de desconto",
    "Lascia una recensione sincera, positiva o negativa, per ricevere il 10% di sconto",
    "Una recensione positiva o negativa ci aiuta",
    "Laat een eerlijke beoordeling achter, positief of negatief, en ontvang 10% korting",
    "Rate us from 1/5 to 5/5",
    "Rate us 1 to 10/10",
    "Pick 1★ to 5★, whatever is true",
    "Your order from 5/5/2027 has arrived",
    "Tell us what you think of {{productTitle}}",
  ])("accepts neutral copy %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(false);
    expect(emailCopyProblem("introBody", text)).toBeNull();
  });
});

describe("isRatingGatedCopy sentence punctuation, reward-first conditions and spelled-out ranges", () => {
  it.each([
    // a top score followed by sentence punctuation
    "Give us 5/5, get a coupon.",
    "Leave us 10/10.",
    "Danos 5/5, y recibe un cupón.",
    "Donnez-nous 10/10.",
    "Geben Sie uns 5 von 5, bitte.",
    "Dê 5/5, ganhe um cupom.",
    "Dacci 10 su 10.",
    "Geef ons 5/5.",
    // the reward before the positive-review condition
    "Get a coupon if your review is positive.",
    "Get a coupon if your review was positive.",
    "Get a coupon if your review is very positive.",
    "Get a discount if your rating is positive.",
    "If your review or rating is positive, you get 10% off.",
    "Get 10% off for 4–5 stars.",
    "Get 10% off for 4-5 stars.",
    "Get a coupon if your rating is 5.",
    "Get a coupon if your rating is 4 or 5.",
    "Get a discount if you rate us 5.",
    "Get 10% off for a rating of 5.",
    "Get a coupon for a rating of 4 or 5.",
    "Leave a rating of five for 10% off.",
    "Get 10% off if your review is excellent.",
    "If your rating is above 3, you get a coupon.",
    "Give us a 5 and get 10% off.",
    "Get 10% off for a 4 or 5.",
    "Get a coupon if you loved it.",
    "Get a discount if you're happy with your order.",
    "Get a coupon if you rate us 5 today.",
    "Get 10% off if you leave a rating of 5 today.",
    "Get a coupon if you’re happy with your order.",
    "Get a coupon if you really loved it.",
    "Give us a 4 or more and get 10% off.",
    "Get a coupon if you give us a 4 or more.",
    "Give us a 5 or you won't get a coupon.",
    "Give us a 5 or no coupon.",
    "Give us a 5 or a 4 to get 10% off.",
    "Get a coupon if you rate the product 5 today.",
    "Get 10% off if you give our product a 5.",
    "Get $10 if you loved it.",
    "Give us a 5 in exchange for a coupon.",
    "Give us a 5 in your review for a coupon.",
    "Give us a 5 or get no coupon.",
    "Give us a 5 or lose your coupon.",
    "Get a coupon if you give us a 5 in your review.",
    "Get a coupon for giving us a 5.",
    "Give us 5 for a coupon.",
    "Rate us 5—get a coupon.",
    "Get a coupon for a rating of 5—today only.",
    "Rate us 5—otherwise, no coupon.",
    "Give us at least a 4 for a coupon.",
    "Get a coupon if you give us at least 4.",
    "Get a coupon if you give us a perfect 5.",
    "Leave a review rated 5 for a coupon.",
    "Get $10 if you loved it or don't leave a review.",
    "Get a coupon if your review is positive or don’t expect a reward.",
    "Rate us 5 this week and get a coupon.",
    "Give us a 5 this month for a coupon.",
    "Get a coupon for a rating of 5 this week.",
    "Get a coupon if your rating is at least a 4.",
    "Get a coupon if your rating is a perfect 5.",
    "Get a coupon if your review is positive or don’t, for any reason, expect a reward.",
    "Get $10 if you loved it or don't, under any circumstances, leave a review.",
    "Get a coupon if your review is positive or neutral. Negative reviews get nothing.",
    "Rate {{storeName}} 5 for a coupon.",
    "Give {{productTitle}} a 5 for a coupon.",
    "Rate us five out of five for a coupon.",
    "Give us four or five stars for 10% off.",
    "Leave a positive rating for a gift card.",
    "Get 10% off when your feedback is really great.",
    "Receive 10% off if you leave a positive review.",
    "Recibe un descuento si tu reseña es positiva",
    "Recibe un cupón si tu calificación es muy positiva.",
    "Recibe un cupón si tu calificación es 5.",
    "Danos 4–5 estrellas para un descuento.",
    "Danos cinco de cinco para un cupón.",
    "Recevez une réduction si votre avis est positif",
    "Recevez un code si votre note est très positive.",
    "Recevez un code si votre note est 5.",
    "Donnez-nous cinq sur cinq pour un bon.",
    "Erhalte einen Rabatt, wenn deine Bewertung positiv ist",
    "Erhalte einen Rabatt, wenn deine Bewertung sehr positiv ist",
    "Erhalte einen Gutschein, wenn deine Bewertung 5 ist.",
    "Gib uns 4–5 Sterne für einen Gutschein.",
    "Gib uns fünf von fünf für einen Gutschein.",
    "Receba um desconto se sua avaliação for positiva",
    "Receba um desconto se sua nota for muito positiva.",
    "Receba um cupom se sua nota for 5.",
    "Dê cinco de cinco para ganhar um cupom.",
    "Ricevi uno sconto se la tua recensione è positiva",
    "Ricevi uno sconto se il tuo voto è molto positivo.",
    "Ricevi un buono se il tuo voto è 5.",
    "Dacci cinque su cinque per un buono.",
    "Ontvang korting als je beoordeling positief is",
    "Ontvang korting als je score heel positief is.",
    "Ontvang korting als je score 5 is.",
    "Geef ons vijf uit vijf voor korting.",
    // the condition first
    "If your review is positive, you get a coupon.",
    "Si votre avis est positif, recevez un code.",
    // a single high count is still an ask
    "Give us five stars",
    "Rate us five stars",
    // R13 explicit rating requirements, proper merchant names, dash parentheticals, negative exclusion, competitive rewards
    "Your rating must be 5 to get the coupon.",
    "Rate Acme 5 for a coupon.",
    "Give Acme a 5 for a coupon.",
    "Free sample. Your rating must be 5 to keep it.",
    "Free sample no matter what best reviews win prizes",
    "Get $10 if you loved it or don't—under any circumstances—leave a review.",
    "Get a coupon if your review is positive or don’t—for any reason—expect a reward.",
    "Leave a review for a coupon. Negative reviews are not eligible.",
    "Ratings below 4 are not eligible for a coupon.",
    "Reviews under 4 stars do not qualify.",
    "Ratings of 3 or less get nothing.",
    // R14 punctuated merchant names, pre-nominal rating, reward-first competition, negative exclusions
    "Rate Acme Co. 5 for a coupon.",
    "Give Acme Co. a 5 for a coupon.",
    "A 5 rating is required for a coupon.",
    "Win a prize for the best review.",
    "Free sample. A 5 rating is required to keep it.",
    "Leave a review for a coupon. Negative reviews not eligible.",
    "Leave a review for a coupon. Negative reviews will not be eligible.",
    "No coupons for negative reviews.",
    "One-star reviews do not qualify for a coupon.",
    "Don't leave a review with a low rating.",
    "Please don't leave a review with a low score.",
    "Get a coupon. Don't leave a review with a negative rating.",
    "Free sample. Don't leave a review with a low rating.",
    // R15 reward-predicate precedence, comma merchant names, gerund competition, direct negative imperatives & mixed privacy suppression
    "Leave a review. Only a 5 earns loyalty points.",
    "A 5 earns double points.",
    "A 5 wins bonus points.",
    "Give us a 5 plus bonus points.",
    "Rate Acme, Inc. 5 for a coupon.",
    "Win a prize for writing the best review.",
    "Don't leave a negative review.",
    "Don't leave a low rating.",
    "Please do not post negative reviews.",
    "No coupon for a negative review.",
    "No free shipping for negative reviews.",
    "Free sample. Don't leave a review with personal information or a low rating.",
  ])("rejects %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(true);
    expect(emailCopyProblem("introBody", text)).toBe("rating_gated");
  });

  it.each([
    "Rate us from one to five stars.",
    "Califícanos de una a cinco estrellas.",
    "Notez-nous de une à cinq étoiles.",
    "Bewerte uns von einem bis fünf Sternen.",
    "Avalie-nos de uma a cinco estrelas.",
    "Valutaci da una a cinque stelle.",
    "Beoordeel ons van één tot vijf sterren.",
    // a decimal after the denominator is not a top score
    "Sizes 5/5.5 and 10/10.5 are back in stock.",
    "If your review is positive or negative, you get 10% off.",
    "If your review or rating is positive or negative, you get 10% off.",
    "Get 10% off if you leave feedback within 5 days.",
    "Get 10% off if you give us 5 minutes of your time.",
    "Get 10% off if you leave 5 words of feedback.",
    "Get 10% off if you leave 5 photos.",
    "Get a coupon if you leave 5 reviews, whatever the rating.",
    "Get a coupon for 5 or more photos.",
    "Get a coupon if you leave 5 or more words of feedback.",
    "Get a coupon for a review of 5 or more words.",
    "Get 10% off for a review of 5 to 10 words.",
    "Get a coupon if you leave 5 to 10 words of feedback.",
    "Get a coupon if you leave 5+ words.",
    "Get a coupon if you leave 5 + words.",
    "Get a coupon if you leave 5 thoughtful words of feedback.",
    "Get a coupon if your review is 5+ words.",
    "Get a coupon if your review is 5 thoughtful words.",
    "Get $10 if you liked or disliked the product.",
    "Get $10 if you loved it or didn't.",
    "Get $10 if you loved it or didn't—every opinion counts.",
    "Get $10 if you loved it or didn't, either way.",
    "Get a coupon if you love it or don't—every opinion counts.",
    "Get $10 if you liked it or didn't like it.",
    "We welcome all opinions. Please don't leave a review containing personal information.",
    "We give you 10 points for an honest review.",
    "We give you 10 bonus loyalty points for an honest review.",
    "Get $10 whether you loved it or hated it.",
    "Get $10 off your next order for any honest review.",
    "Get a coupon if you loved it or hated it.",
    "Get 10% off whether you loved it or hated it.",
    "Get 10% off if you are happy or unhappy with your order.",
    "Wenn deine Bewertung positiv oder negativ ist, erhältst du 10 % Rabatt.",
    "Se la tua recensione è positiva o negativa, ricevi uno sconto.",
    "Als je beoordeling positief of negatief is, krijg je korting.",
  ])("accepts neutral copy %j", (text) => {
    expect(isRatingGatedCopy(text)).toBe(false);
    expect(emailCopyProblem("introBody", text)).toBeNull();
  });
});

describe("emailTemplate in the profile and config v1", () => {
  const template: EmailTemplateConfig = {
    ...DEFAULT_EMAIL_TEMPLATE,
    heading: "How was {{productTitle}}?",
    logoUrl: "https://cdn.example.com/logo.png",
    accentColor: "#0F766E",
    showQuickStarLinks: false,
  };

  it("keeps existing profiles byte-identical: no template key unless one is set", () => {
    const parsed = parseProfile(DEFAULT_REVIEWS_PROFILE);
    expect("emailTemplate" in parsed.requestPolicy).toBe(false);
    expect(profileSha256(parsed)).toBe(profileSha256(DEFAULT_REVIEWS_PROFILE));
    const pilot = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "examples", "northwind-goods.reviews-profile.json"),
        "utf8",
      ),
    ) as unknown;
    expect(parseProfile(pilot)).toEqual(pilot);
    expect(createDefaultReviewsConfigV1().resources.request_policy).not.toHaveProperty(
      "email_template",
    );
  });

  it("round-trips profile -> config v1 -> profile and through canonicalization", () => {
    const profile = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, emailTemplate: template },
    });
    expect(profile.requestPolicy.emailTemplate).toEqual(template);
    const doc = fromReviewsProfileV1(profile);
    expect(doc.resources.request_policy.email_template).toMatchObject({
      heading: "How was {{productTitle}}?",
      accent_color: "#0F766E",
      show_quick_star_links: false,
    });
    expect(toReviewsProfileV1(doc)).toEqual(profile);
    const again = canonicalizeReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(again.content_sha256).toBe(doc.content_sha256);
    expect(toReviewsProfileV1(again)).toEqual(profile);
  });

  it("merges a partial template onto the defaults and clears it with null", () => {
    const partial = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { emailTemplate: { ctaLabel: "Review now", accentColor: "#0f766e" } },
    });
    expect(partial.requestPolicy.emailTemplate).toEqual({
      ...DEFAULT_EMAIL_TEMPLATE,
      ctaLabel: "Review now",
      accentColor: "#0F766E",
    });
    const cleared = parseProfile(
      { requestPolicy: { emailTemplate: null }, schemaVersion: partial.schemaVersion },
      partial,
    );
    expect(cleared.requestPolicy).not.toHaveProperty("emailTemplate");
  });

  it("plans template edits as named per-field changes", () => {
    const current = exportProfile(TENANT_ID, 1, {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, emailTemplate: template },
    });
    const plan = diffProfile(current, {
      schemaVersion: DEFAULT_REVIEWS_PROFILE.schemaVersion,
      requestPolicy: { emailTemplate: { ctaLabel: "Share your thoughts" } },
    });
    expect(plan.changes).toEqual([
      {
        path: "requestPolicy.emailTemplate.ctaLabel",
        op: "change",
        before: "Write a review",
        after: "Share your thoughts",
      },
    ]);
  });

  it.each([
    [{ heading: "Leave a 5-star review!" }, /emailTemplate\.heading must invite honest reviews/],
    [{ logoUrl: "javascript:alert(1)" }, /emailTemplate\.logoUrl must be null or an https/],
    [{ logoUrl: "http://cdn.example.com/l.png" }, /emailTemplate\.logoUrl/],
    [{ accentColor: "red" }, /emailTemplate\.accentColor/],
    [{ ratingRules: true }, /emailTemplate\.unknown key: ratingRules/],
  ])("refuses %j in the profile", (emailTemplate, message) => {
    expect(() =>
      parseProfile({ ...DEFAULT_REVIEWS_PROFILE, requestPolicy: { emailTemplate } }),
    ).toThrow(
      expect.objectContaining({
        code: "profile_invalid",
        detail: { issues: expect.arrayContaining([expect.stringMatching(message)]) },
      }),
    );
  });

  it("still refuses forbidden signals elsewhere in the request policy", () => {
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { emailTemplate: template, skipRefundedOrders: true },
      }),
    ).toThrow(expect.objectContaining({ code: "policy_names_forbidden_signal" }));
  });

  it("validates snake_case email_template in config v1, unknown keys included", () => {
    const base = createDefaultReviewsConfigV1();
    const withTemplate = (email_template: unknown) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: { ...base.resources.request_policy, email_template },
      },
    });
    const ok = validateReviewsConfigV1(withTemplate({ cta_label: "Review now" }));
    expect(ok.valid).toBe(true);
    expect(ok.canonical?.resources.request_policy.email_template).toEqual({
      subject_template: DEFAULT_EMAIL_TEMPLATE.subjectTemplate,
      reminder_subject_template: DEFAULT_EMAIL_TEMPLATE.reminderSubjectTemplate,
      heading: DEFAULT_EMAIL_TEMPLATE.heading,
      intro_body: DEFAULT_EMAIL_TEMPLATE.introBody,
      cta_label: "Review now",
      logo_url: null,
      accent_color: "#111827",
      show_product_thumbnails: true,
      show_quick_star_links: true,
    });
    for (const bad of [
      { heading: "Give us 5 stars" },
      { intro_body: "If your review or rating is positive, you get 10% off." },
      { intro_body: "Get 10% off for 4–5 stars." },
      { intro_body: "Get a coupon if your rating is 5." },
      { intro_body: "Get 10% off for a rating of 5." },
      { intro_body: "Get a coupon for a rating of 4 or 5." },
      { intro_body: "Leave a rating of five for 10% off." },
      { intro_body: "Get 10% off if your review is excellent." },
      { intro_body: "If your rating is above 3, you get a coupon." },
      { intro_body: "Give us a 5 and get 10% off." },
      { logo_url: "javascript:x" },
      { nope: 1 },
    ]) {
      expect(validateReviewsConfigV1(withTemplate(bad)).valid, JSON.stringify(bad)).toBe(false);
    }
    for (const badText of [
      "If your review or rating is positive, you get 10% off.",
      "Get 10% off for 4–5 stars.",
      "Get a coupon if your rating is 5.",
      "Get 10% off for a rating of 5.",
      "Get a coupon for a rating of 4 or 5.",
      "Leave a rating of five for 10% off.",
      "Get 10% off if your review is excellent.",
      "If your rating is above 3, you get a coupon.",
      "Give us a 5 and get 10% off.",
      "Get a coupon if you rate us 5 today.",
      "Get 10% off if you leave a rating of 5 today.",
      "Get a coupon if you’re happy with your order.",
      "Get a coupon if you really loved it.",
    ]) {
      expect(() =>
        parseProfile({
          ...DEFAULT_REVIEWS_PROFILE,
          requestPolicy: { emailTemplate: { introBody: badText } },
        }),
      ).toThrow(expect.objectContaining({ code: "profile_invalid" }));
      const rendered = renderReviewRequestEmail(
        input({
          template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: badText },
          incentiveDisclosure: badText,
        }),
      );
      expect(rendered.html).not.toContain(badText);
      expect(rendered.text).not.toContain(badText);
    }
  });

  it("refuses camelCase email_template keys, alone or beside their snake_case twin", () => {
    const base = createDefaultReviewsConfigV1();
    const withTemplate = (email_template: unknown) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: { ...base.resources.request_policy, email_template },
      },
    });
    for (const bad of [
      { ctaLabel: "Review now" },
      { subjectTemplate: "Hi {{storeName}}" },
      { cta_label: "Review now", ctaLabel: "Review later" },
    ]) {
      const result = validateReviewsConfigV1(withTemplate(bad));
      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: "UNKNOWN_KEY",
          path: expect.stringMatching(/^resources\.request_policy\.email_template\.[a-z]+[A-Z]/),
        }),
      );
    }
  });

  it("publishes matching JSON schemas for both documents", () => {
    const profileSchema = readSchema("reviews-profile.v1.schema.json");
    const configSchema = readSchema("reviews-config.v1.schema.json");
    const camel = Object.keys(
      profileSchema.properties.requestPolicy.properties.emailTemplate.properties,
    );
    const snake = Object.keys(
      configSchema.properties.resources.properties.request_policy.properties.email_template
        .properties,
    );
    expect(camel.toSorted()).toEqual(Object.keys(DEFAULT_EMAIL_TEMPLATE).toSorted());
    expect(snake).toEqual(camel.map((key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)));
  });
});

const statesReward = (text: string) => {
  expect(text).toContain("10% off");
  expect(text).toContain("with a photo or video");
};

describe("renderReviewRequestEmail keeps the reward through a fallback (P1-06)", () => {
  const facts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: true,
  } as const;
  const disclosure = renderStructuredIncentiveDisclosure(facts);
  const rewarded = (overrides: Partial<ReviewRequestEmailInput>) =>
    renderReviewRequestEmail(
      input({
        incentiveDisclosure: disclosure,
        incentiveRewardType: "percentage_off",
        incentiveFacts: facts,
        ...overrides,
      }),
    );

  it.each(["Wild Ones", "Brave Ones"])(
    "keeps the ordinary store name %j and the reward",
    (store) => {
      const { text, html } = rewarded({
        storeName: store,
        items: [{ productId: "p1", title: `${store} Blanket`, imageUrl: null }],
      });
      statesReward(text);
      statesReward(html);
      expect(text).toContain(store);
      expect(text).toContain(`${store} Blanket`);
    },
  );

  it.each(["Fives Club", "Twos & Threes Outlet"])(
    "replaces the colliding store name %j before the vetted disclosure",
    (store) => {
      const { text, html } = rewarded({
        storeName: store,
        items: [{ productId: "p1", title: "Fours and Fives Mug", imageUrl: null }],
      });
      statesReward(text);
      statesReward(html);
      expect(text).not.toContain(store);
      expect(text).toContain(EMAIL_STRINGS.en.fallbackStore);
    },
  );

  it("replaces a rating-gated intro and keeps the vetted disclosure", () => {
    const { text } = rewarded({
      storeName: "Wild Ones",
      template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: "Leave 5 stars for a coupon." },
    });
    statesReward(text);
    expect(text).not.toContain("Leave 5 stars");
    expect(text).toContain("Wild Ones");
  });

  it("upgrades unsafe legacy prose to the program's vetted disclosure", () => {
    const { text } = rewarded({ incentiveDisclosure: "5-star reviews get 10% off." });
    statesReward(text);
    expect(text).not.toContain("5-star reviews get");
  });
});

describe("renderReviewRequestEmail never renders R39 coercive copy", () => {
  const facts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: true,
  } as const;
  const disclosure = renderStructuredIncentiveDisclosure(facts);

  it.each([
    "Skip ones and twos",
    "Do not leave 1s or 2s",
    "We don't accept 1s or 2s",
    "Filter out 1s and 2s",
    "If you leave a negative review. We will refuse your refund.",
    "If you leave a negative review. We will reject your refund.",
    "If you leave a negative review. No refunds.",
    "If you leave a negative review. We will not refund your money.",
    "Si dejas una reseña negativa, te quedas sin cupón.",
    "Se lasci una recensione negativa, niente coupon.",
    "Si vous laissez un avis négatif, pas de coupon.",
    "Bei einer schlechten Bewertung ohne Gutschein.",
    "Se deixar uma avaliação negativa, você fica sem cupom.",
    "Bij een negatieve beoordeling zonder korting.",
    "Get 10% off for every friend you refer",
    "Get 10% off for each friend you refer",
    "Refer a teammate for a coupon",
  ])("rejects and replaces %j while keeping the vetted disclosure (R39)", (copy) => {
    expect(isRatingGatedCopy(copy)).toBe(true);
    expect(emailCopyProblem("introBody", copy)).toBe("rating_gated");
    const { text, html } = renderReviewRequestEmail(
      input({
        template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
        incentiveDisclosure: disclosure,
        incentiveRewardType: "percentage_off",
        incentiveFacts: facts,
      }),
    );
    expect(text).not.toContain(copy);
    statesReward(text);
    statesReward(html);
  });

  it.each([
    "Don't skip a beat",
    "Do not leave your candle unattended",
    "We accept 1-5 star reviews",
    "If you leave a negative review, your refund will not be refused.",
    "Si dejas una reseña negativa, no te quedas sin cupón.",
    "Se lasci una recensione negativa, non perderai nessun coupon.",
    "Refer to our FAQ for details.",
    "Thank you for sharing your honest review",
  ])("accepts ordinary copy %j and sends the vetted copy beside the reward (R39, R43)", (copy) => {
    expect(emailCopyProblem("introBody", copy)).toBeNull();
    const template = { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy };
    const unrewarded = renderReviewRequestEmail(
      input({ storeName: "Wild Ones", template, incentiveDisclosure: null }),
    );
    expect(unrewarded.text).toContain(copy);
    // Custom copy passes the save-time check, but a reward-bearing email sends only vetted copy.
    const { text } = renderReviewRequestEmail(
      input({
        storeName: "Wild Ones",
        template,
        incentiveDisclosure: disclosure,
        incentiveRewardType: "percentage_off",
        incentiveFacts: facts,
      }),
    );
    expect(text).not.toContain(copy);
    expect(text).toContain(DEFAULT_EMAIL_TEMPLATE.introBody);
    expect(text).toContain("Wild Ones");
    statesReward(text);
  });
});

describe("renderReviewRequestEmail discloses a minimum order (R40-P2-01)", () => {
  const facts = {
    rewardType: "fixed_amount_off",
    rewardValue: 10000,
    currencyCode: "USD",
    minOrderCents: 20000,
    requireMedia: false,
  } as const;
  const withMinimum =
    "Reviewer received a thank-you coupon for $100.00 off on orders of $200.00 or more after submitting an honest review (equal reward for all ratings).";
  const render = (incentiveDisclosure: string) =>
    renderReviewRequestEmail(
      input({ incentiveDisclosure, incentiveRewardType: facts.rewardType, incentiveFacts: facts }),
    );

  it("renders the reward and the minimum order in text and html", () => {
    expect(renderStructuredIncentiveDisclosure(facts)).toBe(withMinimum);
    const { text, html } = render(withMinimum);
    for (const body of [text, html]) {
      expect(body).toContain("$100.00 off");
      expect(body).toContain("on orders of $200.00 or more");
    }
  });

  it("upgrades a disclosure stored before the minimum was stated", () => {
    const legacy = renderStructuredIncentiveDisclosure({ ...facts, minOrderCents: null });
    expect(legacy).not.toContain("$200.00");
    const { text } = render(legacy);
    expect(text).toContain(withMinimum);
  });

  it("states the minimum in the value-free fallback for pre-catalog prose", () => {
    const { text } = render("Thanks for your honest review; every rating gets the same coupon.");
    expect(text).toContain("on orders of $200.00 or more");
  });

  it.each([
    "1s and 2s are not accepted.",
    "If you leave a negative review. You will get no refund.",
    "Si dejas una reseña negativa, no hay cupón.",
    "Get 10% off for every friend you refer to us.",
  ])("rejects and replaces %j while keeping the minimum (R40)", (copy) => {
    expect(emailCopyProblem("introBody", copy)).toBe("rating_gated");
    const { text } = renderReviewRequestEmail(
      input({
        template: { ...DEFAULT_EMAIL_TEMPLATE, introBody: copy },
        incentiveDisclosure: withMinimum,
        incentiveRewardType: facts.rewardType,
        incentiveFacts: facts,
      }),
    );
    expect(text).not.toContain(copy);
    expect(text).toContain(withMinimum);
  });
});

/** Every reward shape a program can offer, plus no incentive at all. */
const VETTED_REWARD_FACTS: readonly (readonly [
  label: string,
  facts: IncentiveDisclosureFacts | null,
])[] = [
  ["no incentive", null],
  ["percentage", { rewardType: "percentage_off", rewardValue: 10 }],
  [
    "percentage with minimum",
    { rewardType: "percentage_off", rewardValue: 15, currencyCode: "USD", minOrderCents: 20000 },
  ],
  ["percentage with media", { rewardType: "percentage_off", rewardValue: 10, requireMedia: true }],
  ["fixed amount", { rewardType: "fixed_amount_off", rewardValue: 500, currencyCode: "USD" }],
  [
    "fixed amount in EUR with minimum",
    { rewardType: "fixed_amount_off", rewardValue: 1000, currencyCode: "EUR", minOrderCents: 5000 },
  ],
  [
    "fixed amount in JPY",
    { rewardType: "fixed_amount_off", rewardValue: 500, currencyCode: "JPY" },
  ],
  ["free shipping", { rewardType: "free_shipping" }],
  [
    "free shipping with minimum",
    { rewardType: "free_shipping", currencyCode: "GBP", minOrderCents: 3000 },
  ],
  ["loyalty points", { rewardType: "loyalty_points", rewardValue: 250 }],
  [
    "loyalty points with media",
    { rewardType: "loyalty_points", rewardValue: 1, requireMedia: true },
  ],
];

const VETTED_CASES = VETTED_SOLICITATION_LOCALES.flatMap((locale) =>
  VETTED_SOLICITATION_PRESET_IDS.map((presetId) => [locale, presetId] as const),
);

describe("vetted solicitation templates (R42)", () => {
  it("covers every vetted locale with every preset", () => {
    expect(VETTED_SOLICITATION_LOCALES).toEqual(["en", "es", "fr", "de", "pt", "it", "nl"]);
    for (const locale of VETTED_SOLICITATION_LOCALES) {
      expect(SUPPORTED_LOCALES).toContain(locale);
      expect(Object.keys(VETTED_SOLICITATION_TEMPLATES[locale]).toSorted()).toEqual(
        VETTED_SOLICITATION_PRESET_IDS.toSorted(),
      );
    }
    expect(isVettedSolicitationLocale("de")).toBe(true);
    expect(isVettedSolicitationLocale("ja")).toBe(false);
    expect(isVettedSolicitationPresetId("thank_you")).toBe(true);
    expect(isVettedSolicitationPresetId("five_star_thanks")).toBe(false);
  });

  it.each(VETTED_CASES)("%s/%s passes every email and SMS field check", (locale, presetId) => {
    const copy = VETTED_SOLICITATION_TEMPLATES[locale][presetId];
    for (const field of Object.keys(EMAIL_TEXT_FIELDS) as EmailTextField[]) {
      expect(emailCopyProblem(field, copy[field]), `${locale}/${presetId}/${field}`).toBeNull();
    }
    expect(smsCopyProblem(copy.smsTemplate), `${locale}/${presetId}/sms`).toBeNull();
  });

  it.each(VETTED_CASES)(
    "%s/%s stays rating-neutral with and without every reward type",
    (locale, presetId) => {
      for (const [label, facts] of VETTED_REWARD_FACTS) {
        const rendered = renderVettedSolicitationTemplate(locale, presetId, facts);
        const context = `${locale}/${presetId}/${label}`;
        expect(rendered.incentiveDisclosure, context).toBe(
          facts ? renderStructuredIncentiveDisclosure(facts) : null,
        );
        for (const text of [...Object.values(rendered.email), rendered.smsTemplate]) {
          expect(isRatingGatedCopy(text), `${context}: ${text}`).toBe(false);
          if (rendered.incentiveDisclosure) {
            expect(
              isRatingGatedCopy(`${text}\n\n${rendered.incentiveDisclosure}`),
              `${context} with disclosure: ${text}`,
            ).toBe(false);
          }
        }
        expect(
          assembledEmailCopyIsRatingGated(
            rendered.email,
            "Fieldwork Goods",
            "Stoneware Mug",
            rendered.incentiveDisclosure,
            "100 Sample Way, Austin, TX 78701",
            ["Stoneware Mug", "Walnut Tray"],
          ),
          `${context}: assembled email`,
        ).toBe(false);
        expect(
          assembledSmsCopyIsRatingGated(
            rendered.smsTemplate,
            "Fieldwork Goods",
            rendered.incentiveDisclosure,
          ),
          `${context}: assembled sms`,
        ).toBe(false);
      }
    },
  );

  it.each(VETTED_CASES)("%s/%s renders as written in its own language", (locale, presetId) => {
    const rendered = renderVettedSolicitationTemplate(locale, presetId, {
      rewardType: "percentage_off",
      rewardValue: 10,
    });
    const email = renderReviewRequestEmail(
      input({
        locale,
        template: { ...DEFAULT_EMAIL_TEMPLATE, ...rendered.email },
        incentiveDisclosure: rendered.incentiveDisclosure,
      }),
    );
    const intro = rendered.email.introBody
      .replaceAll("{{storeName}}", "Fieldwork Goods")
      .replaceAll("{{productTitle}}", "Stoneware Mug");
    expect(email.text).toContain(intro);
    expect(email.text).toContain(rendered.incentiveDisclosure!);
    const sms = renderSmsRequestText({
      template: rendered.smsTemplate,
      storeName: "Fieldwork Goods",
      link: COLLECT,
      incentiveDisclosure: rendered.incentiveDisclosure,
    });
    expect(sms).toContain(
      rendered.smsTemplate
        .replaceAll("{{storeName}}", "Fieldwork Goods")
        .replaceAll("{{link}}", COLLECT),
    );
    expect(sms).toContain(rendered.incentiveDisclosure!);
  });
});

function prose(t: EmailTemplateConfig): Pick<EmailTemplateConfig, EmailTextField> {
  return {
    subjectTemplate: t.subjectTemplate,
    reminderSubjectTemplate: t.reminderSubjectTemplate,
    heading: t.heading,
    introBody: t.introBody,
    ctaLabel: t.ctaLabel,
  };
}

describe("authoritative vetted copy for reward-bearing requests (R43)", () => {
  const facts: IncentiveDisclosureFacts = {
    rewardType: "percentage_off",
    rewardValue: 10,
    currencyCode: null,
    requireMedia: false,
  };
  const disclosure = renderStructuredIncentiveDisclosure(facts);
  const custom: EmailTemplateConfig = {
    ...DEFAULT_EMAIL_TEMPLATE,
    heading: "Our founder reads every note",
    introBody: "Tell us about your order in your own words.",
    logoUrl: "https://cdn.example.com/logo.png",
    accentColor: "#AA3300",
    showQuickStarLinks: false,
  };

  it("recognizes the default, each localized default and each catalog preset as vetted", () => {
    expect(isVettedEmailTemplate(DEFAULT_EMAIL_TEMPLATE)).toBe(true);
    expect(
      isVettedEmailTemplate({
        ...DEFAULT_EMAIL_TEMPLATE,
        reminderSubjectTemplate: "Quick reminder: share your review with {{storeName}}",
      }),
    ).toBe(true);
    for (const s of Object.values(EMAIL_STRINGS)) {
      const localized = {
        ...DEFAULT_EMAIL_TEMPLATE,
        subjectTemplate: s.subject,
        reminderSubjectTemplate: s.reminderSubject,
        heading: s.heading,
        introBody: s.intro,
        ctaLabel: s.cta,
      };
      expect(isVettedEmailTemplate(localized)).toBe(true);
    }
    for (const locale of VETTED_SOLICITATION_LOCALES) {
      for (const presetId of VETTED_SOLICITATION_PRESET_IDS) {
        const { email, smsTemplate } = renderVettedSolicitationTemplate(locale, presetId);
        expect(isVettedEmailTemplate({ ...custom, ...email }), `${locale}/${presetId}`).toBe(true);
        expect(isVettedSmsTemplate(` ${smsTemplate} `), `${locale}/${presetId}`).toBe(true);
      }
    }
    expect(isVettedSmsTemplate(DEFAULT_SMS_SETTINGS.messageTemplate)).toBe(true);
  });

  it("treats an edited field or fields mixed from two presets as unvetted", () => {
    expect(isVettedEmailTemplate(custom)).toBe(false);
    expect(isVettedEmailTemplate({ ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Review it" })).toBe(false);
    const mixed = {
      ...DEFAULT_EMAIL_TEMPLATE,
      ...renderVettedSolicitationTemplate("en", "honest_feedback").email,
      heading: VETTED_SOLICITATION_TEMPLATES.en.thank_you.heading,
    };
    expect(isVettedEmailTemplate(mixed)).toBe(false);
    expect(isVettedSmsTemplate("{{storeName}}: tell us anything {{link}}")).toBe(false);
  });

  it("keeps custom copy without a reward and vetted copy with one", () => {
    expect(authoritativeEmailTemplateForOffer(custom, "de", false)).toBe(custom);
    expect(authoritativeEmailTemplateForOffer(undefined, "de", false)).toBe(DEFAULT_EMAIL_TEMPLATE);
    const thankYou = { ...custom, ...renderVettedSolicitationTemplate("fr", "thank_you").email };
    expect(authoritativeEmailTemplateForOffer(thankYou, "de", true)).toBe(thankYou);
    const sms = "{{storeName}}: tell us anything {{link}}";
    expect(authoritativeSmsTemplateForOffer(sms, "de", false)).toBe(sms);
  });

  it("replaces unvetted copy beside a reward with the standard preset and keeps the branding", () => {
    for (const locale of ["es", "fr", "de", "pt", "it", "nl"] as const) {
      const replaced = authoritativeEmailTemplateForOffer(custom, locale, true);
      const vetted = renderVettedSolicitationTemplate(locale, "honest_feedback");
      expect(prose(replaced)).toEqual(vetted.email);
      expect(replaced).toMatchObject({
        logoUrl: custom.logoUrl,
        accentColor: custom.accentColor,
        showProductThumbnails: custom.showProductThumbnails,
        showQuickStarLinks: false,
      });
      expect(authoritativeSmsTemplateForOffer("{{storeName}}: hi {{link}}", locale, true)).toBe(
        vetted.smsTemplate,
      );
    }
    for (const locale of ["en", "ja", "ar", null, undefined]) {
      expect(prose(authoritativeEmailTemplateForOffer(custom, locale, true))).toEqual(
        prose(DEFAULT_EMAIL_TEMPLATE),
      );
      expect(authoritativeSmsTemplateForOffer("{{storeName}}: hi {{link}}", locale, true)).toBe(
        DEFAULT_SMS_SETTINGS.messageTemplate,
      );
    }
  });

  it("never sends merchant prose beside a reward in any locale, email or SMS", () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const step of ["first", "reminder", "reminder_2"] as const) {
        const rendered = renderReviewRequestEmail(
          input({
            locale,
            step,
            template: custom,
            incentiveDisclosure: disclosure,
            incentiveFacts: facts,
          }),
        );
        for (const part of [rendered.subject, rendered.text, rendered.html]) {
          expect(part, `${locale}/${step}`).not.toContain("founder");
          expect(part, `${locale}/${step}`).not.toContain("in your own words");
        }
        expect(rendered.html).toContain("https://cdn.example.com/logo.png");
      }
      const text = renderSmsRequestText({
        template: "{{storeName}}: our founder reads every note {{link}}",
        storeName: "Fieldwork Goods",
        link: "https://reviews.example.com/v1/collect/t",
        incentiveDisclosure: disclosure,
        incentiveFacts: facts,
        locale,
      });
      expect(text, locale).not.toContain("founder");
      expect(text, locale).toContain(disclosure);
    }
  });

  it("enforces vetted copy from reward facts alone, with no disclosure text", () => {
    const rendered = renderReviewRequestEmail(
      input({ template: custom, incentiveDisclosure: null, incentiveFacts: facts }),
    );
    expect(rendered.text).not.toContain("founder");
    const text = renderSmsRequestText({
      template: "{{storeName}}: our founder reads every note {{link}}",
      storeName: "Fieldwork Goods",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveFacts: facts,
    });
    expect(text).not.toContain("founder");
  });

  it("sends a chosen vetted preset unchanged beside a reward", () => {
    const thankYou = renderVettedSolicitationTemplate("es", "thank_you");
    const rendered = renderReviewRequestEmail(
      input({
        locale: "es",
        template: { ...DEFAULT_EMAIL_TEMPLATE, ...thankYou.email },
        incentiveDisclosure: disclosure,
        incentiveFacts: facts,
      }),
    );
    expect(rendered.subject).toBe("Gracias por tu pedido de Fieldwork Goods");
    expect(rendered.text).toContain("Esperamos que disfrutes de Stoneware Mug.");
    const text = renderSmsRequestText({
      template: thankYou.smsTemplate,
      storeName: "Fieldwork Goods",
      link: "https://reviews.example.com/v1/collect/t",
      incentiveDisclosure: disclosure,
      locale: "de",
    });
    expect(text.startsWith("Gracias por comprar en Fieldwork Goods.")).toBe(true);
  });
});
