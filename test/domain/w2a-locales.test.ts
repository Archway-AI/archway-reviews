import { describe, expect, it } from "vitest";

import {
  SUPPORTED_LOCALES,
  detectLanguage,
  languageDisplayName,
  localeDirection,
  negotiateLocale,
  normalizeLanguageTag,
} from "../../src/domain/locales.ts";

describe("locale primitives", () => {
  it("ships exactly the 18 Shopify Markets UI locales", () => {
    expect(SUPPORTED_LOCALES).toHaveLength(18);
    expect(new Set(SUPPORTED_LOCALES).size).toBe(18);
  });

  it("marks only Arabic and Hebrew as right-to-left", () => {
    const rtl = SUPPORTED_LOCALES.filter((locale) => localeDirection(locale) === "rtl");
    expect(rtl).toEqual(["ar", "he"]);
  });

  it.each([
    ["pt-BR", "pt"],
    ["zh_Hant_TW", "zh"],
    ["NB-no", "no"],
    ["nn", "no"],
    ["iw", "he"],
    [" en ", "en"],
    ["ru", "ru"],
  ])("normalizes %s to %s", (raw, expected) => {
    expect(normalizeLanguageTag(raw)).toBe(expected);
  });

  it.each(["english", "e", "", "en--US", "12", 42, null, "en-" + "x".repeat(40)])(
    "rejects malformed tag %s",
    (raw) => {
      expect(normalizeLanguageTag(raw)).toBeNull();
    },
  );

  it("negotiates explicit choice, then Accept-Language by q-value, then the fallback", () => {
    expect(negotiateLocale({ explicit: "pt-BR", acceptLanguage: "de" })).toBe("pt");
    expect(negotiateLocale({ acceptLanguage: "ru-RU,ru;q=0.9,fr-CA;q=0.8,en;q=0.5" })).toBe("fr");
    expect(negotiateLocale({ acceptLanguage: "en;q=0.2, ja;q=0.7" })).toBe("ja");
    expect(negotiateLocale({ acceptLanguage: "de;q=0, ru", fallback: "es" })).toBe("es");
    expect(negotiateLocale({ explicit: "xx", acceptLanguage: "" })).toBe("en");
  });

  it("gives a localized language name and falls back to the code", () => {
    expect(languageDisplayName("es", "de")).toBe("Spanisch");
    expect(languageDisplayName("es", "en")).toBe("Spanish");
    expect(languageDisplayName("qq", "en")).toBe("QQ");
  });
});

describe("heuristic language detector", () => {
  it.each([
    ["en", "This is the best jacket I have ever owned and it was very warm."],
    ["es", "El producto es muy bueno pero la talla es pequeña para mí."],
    ["fr", "Le produit est très bien mais la livraison était lente pour une commande."],
    ["de", "Die Jacke ist sehr gut und warm, aber nicht für den Regen."],
    ["it", "Il prodotto è molto bello ma la taglia non è giusta per me."],
    ["pt", "O produto é muito bom mas não chegou a tempo, uma pena."],
    ["nl", "De jas is erg mooi en het past goed, maar niet waterdicht."],
    ["sv", "Jackan är mycket bra och det var inte dyrt, jag gillar den."],
    ["pl", "Kurtka jest bardzo dobra, ale nie jest ciepła na zimę."],
    ["tr", "Bu ürün çok güzel ama kargo için biraz geç geldi."],
    ["fi", "Tämä takki on erittäin hyvä ja se oli halpa, mutta pieni."],
    ["ja", "この商品はとても良いです。また買いたいです。"],
    ["ko", "이 제품은 정말 좋아요. 다시 살게요."],
    ["zh", "这个产品非常好，质量很棒，我会再买。"],
    ["ar", "المنتج رائع جدا وأنصح به بشدة"],
    ["he", "המוצר מעולה ואני ממליץ עליו בחום"],
    ["ru", "Отличная куртка, очень тёплая и удобная."],
  ])("detects %s", (expected, text) => {
    expect(detectLanguage(text)).toBe(expected);
  });

  it.each(["ok", "Great!", "12345 !!!", "Wow wow wow"])("stays unsure on %s", (text) => {
    expect(detectLanguage(text)).toBeNull();
  });

  // Short words shared by several languages ("i", "to", "e", "de", "en") must not decide.
  it.each([
    ["en", "I wanted to like it but I had to return it"],
    ["it", "Ottimo prodotto e spedizione veloce e puntuale"],
    ["es", "Llegó en perfecto estado, de buena calidad"],
  ])("is not misled by shared short words: %s", (expected, text) => {
    expect(detectLanguage(text)).toBe(expected);
  });

  it("does not take Chinese with a middle dot or a long-vowel mark for Japanese", () => {
    expect(detectLanguage("这个产品非常好・质量很棒ー")).toBe("zh");
  });
});
