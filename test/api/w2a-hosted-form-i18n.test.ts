import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import {
  FORM_STRINGS,
  SUPPORTED_LOCALES,
  formatMessage,
  formatPlural,
  type Locale,
} from "../../src/domain/locales.ts";
import { escapeHtml } from "../../src/domain/email-template.ts";
import type { CollectionFormView, CollectionService } from "../../src/service/collection.ts";

const APP = "https://reviews.example.com";

function makeView(overrides: Partial<CollectionFormView> = {}): CollectionFormView {
  return {
    orderId: "o-1",
    storeName: "Fieldwork Goods",
    accentColor: "#0F766E",
    logoUrl: null,
    incentiveDisclosure: null,
    incentiveRequiresMedia: false,
    allowVideo: true,
    items: [
      { lineItemId: "l1", productId: "p1", title: "Mug", imageUrl: null, alreadyReviewed: false },
    ],
    questions: [],
    ...overrides,
  };
}

function handlerFor(view: CollectionFormView, unsubscribed = true) {
  return createCollectionHandler({
    collection: { loadFormByToken: async () => view } as unknown as CollectionService,
    requests: {
      handleOneClickUnsubscribe: async () =>
        unsubscribed ? { ok: true } : { ok: false, error: "x" },
    } as never,
  });
}

function page(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { headers: { accept: "text/html", ...headers } });
}

const langOf = (html: string) => /<html lang="([a-z]+)" dir="(ltr|rtl)">/.exec(html)?.slice(1, 3);

function blobOf(html: string): string {
  return /<script type="application\/json" id="form-i18n">([\s\S]*?)<\/script>/.exec(html)![1]!;
}

/** Characters that could end a script element or a JS string line inside the JSON blob. */
const UNSAFE_IN_SCRIPT = new RegExp("[<>&\\u2028\\u2029]");

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("base64");

describe("hosted review form language", () => {
  it("prefers ?lang= over Accept-Language over the tenant default over English", async () => {
    const withDefault = handlerFor(makeView({ defaultLocale: "ja" }));
    const plain = handlerFor(makeView());
    const lang = async (h: typeof plain, path: string, acceptLanguage?: string) =>
      langOf(
        await (
          await h(
            page(
              `${APP}/v1/collect/tok${path}`,
              acceptLanguage ? { "accept-language": acceptLanguage } : {},
            ),
          )
        ).text(),
      );

    expect(await lang(withDefault, "?lang=de", "fr-FR,fr;q=0.9")).toEqual(["de", "ltr"]);
    expect(await lang(withDefault, "", "fr-FR,fr;q=0.9,en;q=0.8")).toEqual(["fr", "ltr"]);
    expect(await lang(withDefault, "", "pt-BR")).toEqual(["pt", "ltr"]);
    expect(await lang(withDefault, "")).toEqual(["ja", "ltr"]);
    // An unsupported language is skipped, so the tenant default applies.
    expect(await lang(withDefault, "", "ru-RU,ru;q=0.9")).toEqual(["ja", "ltr"]);
    expect(await lang(withDefault, "?lang=xx", "es")).toEqual(["es", "ltr"]);
    expect(await lang(plain, "")).toEqual(["en", "ltr"]);
    expect(await lang(plain, "?lang=ru")).toEqual(["en", "ltr"]);
  });

  it("provides a localized unconfirmed submission warning distinct from a validation error", async () => {
    const handler = handlerFor(makeView());
    const warnings = new Set<string>();
    for (const locale of SUPPORTED_LOCALES) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      const { submitErrors, checkReceipt, pendingReceipt, recovered } = JSON.parse(blobOf(html));
      const retry = FORM_STRINGS[locale].client.tryAgain;
      expect(retry, locale).toBeTruthy();
      expect(html, locale).toContain(`id="retry-btn" hidden>${escapeHtml(retry)}</button>`);
      expect(checkReceipt, locale).toBe(FORM_STRINGS[locale].client.checkReceipt);
      expect(pendingReceipt, locale).toBe(FORM_STRINGS[locale].client.pendingReceipt);
      expect(recovered, locale).toBe(FORM_STRINGS[locale].client.recovered);
      expect(html, locale).toContain(`id="check-btn" hidden>${checkReceipt}</button>`);
      expect(html, locale).toContain(`id="recovery-note" hidden>${recovered}</p>`);
      expect(submitErrors[0], locale).toBe(FORM_STRINGS[locale].client.submitErrors[0]);
      expect(submitErrors[0], locale).not.toBe(submitErrors[400]);
      warnings.add(submitErrors[0]);
    }
    expect(warnings.size).toBe(SUPPORTED_LOCALES.length);
    expect(FORM_STRINGS.en.client.submitErrors[0]).toContain("Copy your draft");
  });

  it("keeps the writing aid optional and localized across every rating", async () => {
    const handler = handlerFor(makeView());
    for (const locale of SUPPORTED_LOCALES) {
      const form = async (rating: number) =>
        (await handler(page(`${APP}/v1/collect/tok?lang=${locale}&rating=${rating}`))).text();
      const html = await form(1);
      const prompt = JSON.parse(blobOf(html)).writing;
      expect(prompt, locale).toBeDefined();
      for (const rating of [2, 3, 4, 5]) {
        expect(prompt).toEqual(JSON.parse(blobOf(await form(rating))).writing);
      }
      expect(prompt).toEqual(FORM_STRINGS[locale].client.writing);
      expect(prompt.feature).not.toEqual(prompt.duration);
      expect(prompt.durationTerms.length).toBeGreaterThan(0);
      expect(html).toContain(
        'type="button" id="writing-toggle" aria-controls="writing-prompt" aria-expanded="false"',
      );
      expect(html).toContain('id="writing-prompt"');
    }
  });

  it("mounts an empty live region before revealing a prompt in every language", async () => {
    const handler = handlerFor(makeView());
    for (const locale of SUPPORTED_LOCALES) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      expect(html).toContain(
        '<div role="status" aria-atomic="true"><p id="writing-prompt" hidden>',
      );
      expect(html).toContain('<span id="writing-question"></span>');
      if (process.env.REVIEWS_PROMPT_BENCH === "1")
        console.info(
          JSON.stringify({ locale, raw: Buffer.byteLength(html), gzip: gzipSync(html).byteLength }),
        );
    }
  });

  it("localizes the attachment-only choice and action for every reopened form", async () => {
    const handler = handlerFor(
      makeView({
        items: [
          {
            lineItemId: "l1",
            productId: "p1",
            title: "Mug",
            imageUrl: null,
            alreadyReviewed: true,
            mediaBinding: "m".repeat(43),
          },
        ],
      }),
    );
    for (const locale of SUPPORTED_LOCALES) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      const { filesOnly, attachFiles } = FORM_STRINGS[locale];
      expect(html).toContain(`id="files-only" type="checkbox"><span>${filesOnly}</span>`);
      expect(html).toContain(`id="attach-btn" hidden disabled>${attachFiles}</button>`);
      if (locale !== "en") {
        expect(filesOnly).not.toBe(FORM_STRINGS.en.filesOnly);
        expect(attachFiles).not.toBe(FORM_STRINGS.en.attachFiles);
      }
    }
  });

  it("renders Arabic and Hebrew right to left", async () => {
    const handler = handlerFor(makeView());
    for (const locale of SUPPORTED_LOCALES) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      const dir = locale === "ar" || locale === "he" ? "rtl" : "ltr";
      expect(langOf(html), locale).toEqual([locale, dir]);
    }
    const css = await (await handler(page(`${APP}/v1/collect/tok?lang=ar`))).text();
    expect(css).toContain("inset-inline-end:4px");
    expect(css).toContain("[dir=rtl] .count{text-align:left}");
  });

  it("shows French strings and a French message blob that cannot break out of its script", async () => {
    const fr = FORM_STRINGS.fr;
    const view = makeView({
      incentiveDisclosure: "Un coupon de remerciement.",
      incentiveRequiresMedia: true,
      items: [
        { lineItemId: "l1", productId: "p1", title: "Mug", imageUrl: null, alreadyReviewed: true },
        {
          lineItemId: "l2",
          productId: "p2",
          title: "Théière",
          imageUrl: null,
          alreadyReviewed: false,
        },
      ],
    });
    const res = await handlerFor(view)(page(`${APP}/v1/collect/tok?lang=fr`));
    const html = await res.text();

    expect(res.headers.get("cache-control")).toBe("no-store");
    for (const text of [
      fr.heading,
      fr.lede,
      fr.chooseItem,
      fr.ratingLegend,
      fr.ratingPrompt,
      fr.submit,
      fr.chooseFiles,
      fr.rewardTitle,
      fr.rewardNeedsMedia,
      fr.rewardSent,
      fr.rewardMediaMissing,
      fr.allDone,
      fr.noscript,
    ]) {
      expect(html, text).toContain(escapeHtml(text));
    }
    expect(html).toContain(
      escapeHtml(formatMessage(fr.pageTitleWithStore, { store: "Fieldwork Goods" })),
    );
    expect(html).toContain(escapeHtml(fr.yourItem));
    expect(html).toContain('<select id="other-items"');
    expect(html).toContain('<option value="p2" selected>Théière</option>');
    expect(html).toContain(`&#10003; ${escapeHtml(fr.reviewed)}`);
    expect(html).toContain(escapeHtml(fr.ratingWords[2]));
    expect(html).not.toContain("Share your honest experience");
    expect(html).not.toContain("Tap a star to rate");

    const blob = blobOf(html);
    expect(blob).not.toMatch(UNSAFE_IN_SCRIPT);
    const parsed = JSON.parse(blob) as Record<string, unknown>;
    expect(parsed.chooseRating).toBe(fr.client.chooseRating);
    expect(parsed.submitErrors).toEqual(fr.client.submitErrors);
    expect(parsed.uploadErrors).toEqual(fr.client.uploadErrors);
    // The count is fixed per page, so the plural is already chosen.
    expect(parsed.limitPhotos).toBe(formatPlural("fr", fr.client.limitPhotos, 5));
    expect(parsed.limitVideos).toBe(formatPlural("fr", fr.client.limitVideos, 1));
    expect(html.match(/<script type="application\/json"/g)).toHaveLength(1);
  });

  it("serializes every locale's messages to a blob that parses back and holds no markup characters", async () => {
    const handler = handlerFor(makeView());
    for (const locale of SUPPORTED_LOCALES) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      const blob = blobOf(html);
      expect(blob, locale).not.toMatch(UNSAFE_IN_SCRIPT);
      expect(blob.toLowerCase()).not.toContain("</script");
      const parsed = JSON.parse(blob) as { chooseRating: string };
      expect(parsed.chooseRating).toBe(FORM_STRINGS[locale as Locale].client.chooseRating);
    }
  });

  it("keeps one static script hash across languages and keeps the CSP hash-only", async () => {
    const handler = handlerFor(makeView());
    const scriptSrc = new Set<string>();
    for (const locale of ["en", "fr", "ar", "ja"]) {
      const res = await handler(page(`${APP}/v1/collect/tok?lang=${locale}`));
      const html = await res.text();
      const csp = res.headers.get("content-security-policy")!;
      const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
      expect(csp).toContain(`script-src 'sha256-${sha256(script)}'`);
      expect(csp).not.toContain("unsafe-");
      scriptSrc.add(/script-src ([^;]+)/.exec(csp)![1]!);
      // The JSON blob is data, not code: no hash is needed and none is granted for it.
      expect(html.match(/<script>/g)).toHaveLength(1);
      // The script holds no shopper-facing English; its messages come from the blob.
      expect(script).not.toContain("Choose a star rating");
      expect(script).not.toContain("Please check your review");
      expect(script).toContain('JSON.parse(byId("form-i18n").textContent)');
      expect(() => new Function(script)).not.toThrow();
    }
    expect(scriptSrc.size).toBe(1);
  });

  it("formats the media hint with the language's plural", async () => {
    const pl = FORM_STRINGS.pl;
    const html = await (
      await handlerFor(makeView({ allowVideo: false }))(page(`${APP}/v1/collect/tok?lang=pl`))
    ).text();
    const photos = formatPlural("pl", pl.photosHint, 5, { size: "10 MB" });
    expect(html).toContain(escapeHtml(formatMessage(pl.mediaHintPhotos, { photos })));
    expect(html).toContain(escapeHtml(pl.mediaLabelPhotos));
  });

  it("escapes a hostile store name in every language", async () => {
    const hostile = `</title><script>alert(1)</script>`;
    const handler = handlerFor(makeView({ storeName: hostile }));
    for (const locale of ["de", "ar", "ja"]) {
      const html = await (await handler(page(`${APP}/v1/collect/tok?lang=${locale}`))).text();
      expect(html).not.toContain("<script>alert");
      expect(html).toContain("&lt;/title&gt;");
    }
  });

  it("localizes the token-free preview page", async () => {
    const handler = handlerFor(makeView());
    const html = await (await handler(page(`${APP}/v1/collect/preview?lang=es`))).text();
    expect(langOf(html)).toEqual(["es", "ltr"]);
    expect(html).toContain('<p class="banner" role="note"><svg aria-hidden="true"');
    expect(html).toContain("<strong>Vista previa:</strong> los envíos están desactivados");
    const he = await (
      await handler(page(`${APP}/v1/collect/preview`, { "accept-language": "he-IL,he;q=0.9" }))
    ).text();
    expect(langOf(he)).toEqual(["he", "rtl"]);
  });
});

describe("unsubscribe page language", () => {
  it("renders the confirmation in the chosen language and keeps ?lang= on the form action", async () => {
    const handler = handlerFor(makeView());
    const de = FORM_STRINGS.de.unsubscribe;
    const html = await (
      await handler(
        page(`${APP}/v1/unsubscribe/one-click?token=u1&lang=de`, { "accept-language": "fr" }),
      )
    ).text();
    expect(langOf(html)).toEqual(["de", "ltr"]);
    expect(html).toContain(`<h1>${escapeHtml(de.confirmTitle)}</h1>`);
    expect(html).toContain(`<button type="submit">${escapeHtml(de.button)}</button>`);
    expect(html).toContain('action="/v1/unsubscribe/one-click?token=u1&amp;lang=de"');
    expect(html).not.toContain("<script");
  });

  it("follows Accept-Language, is right to left for Arabic and English by default", async () => {
    const handler = handlerFor(makeView());
    const ar = await (
      await handler(page(`${APP}/v1/unsubscribe/tok`, { "accept-language": "ar-EG,ar;q=0.9" }))
    ).text();
    expect(langOf(ar)).toEqual(["ar", "rtl"]);
    expect(ar).toContain(escapeHtml(FORM_STRINGS.ar.unsubscribe.confirmTitle));
    const en = await (await handler(page(`${APP}/v1/unsubscribe/tok`))).text();
    expect(langOf(en)).toEqual(["en", "ltr"]);
    expect(en).toContain("Unsubscribe from review requests?");
  });

  it("localizes the result page after a browser POST, done and invalid", async () => {
    const post = (handler: ReturnType<typeof handlerFor>) =>
      handler(
        new Request(`${APP}/v1/unsubscribe/one-click?token=u1&lang=fr`, {
          method: "POST",
          headers: { accept: "text/html,*/*;q=0.8" },
        }),
      );
    const done = await post(handlerFor(makeView(), true));
    expect(done.status).toBe(200);
    expect(await done.text()).toContain(escapeHtml(FORM_STRINGS.fr.unsubscribe.doneTitle));
    const invalid = await post(handlerFor(makeView(), false));
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain(escapeHtml(FORM_STRINGS.fr.unsubscribe.invalidTitle));
  });
});
