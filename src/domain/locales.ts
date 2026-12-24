// Locales and review languages. Pure: no I/O, no host code.
//
// Two separate ideas live here:
// - `Locale` is one of the 18 UI languages Archway ships strings for (storefront, form, email).
// - A review `language` is any ISO 639-1 code ("ru", "vi", ...), normalized from BCP-47 input.

export const SUPPORTED_LOCALES = [
  "en",
  "es",
  "fr",
  "de",
  "it",
  "pt",
  "nl",
  "sv",
  "da",
  "no",
  "fi",
  "pl",
  "ja",
  "ko",
  "zh",
  "ar",
  "he",
  "tr",
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

const LOCALE_SET: ReadonlySet<string> = new Set(SUPPORTED_LOCALES);

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && LOCALE_SET.has(value);
}

export type TextDirection = "ltr" | "rtl";

export function localeDirection(locale: Locale): TextDirection {
  return locale === "ar" || locale === "he" ? "rtl" : "ltr";
}

// Deprecated or macro-language subtags that BCP-47 input still carries in the wild.
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  nb: "no",
  nn: "no",
  iw: "he",
  in: "id",
  ji: "yi",
};

/**
 * Normalizes a BCP-47 tag ("pt-BR", "zh_Hant_TW", "NB") to its 2-letter primary language subtag.
 * Returns null when the input is not a well-formed tag with a 2-letter primary subtag.
 */
export function normalizeLanguageTag(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const tag = raw.trim().replaceAll("_", "-");
  if (!/^[A-Za-z]{2}(?:-[A-Za-z0-9]{1,8})*$/.test(tag) || tag.length > 35) return null;
  const primary = tag.slice(0, 2).toLowerCase();
  return LANGUAGE_ALIASES[primary] ?? primary;
}

/** The supported UI locale for a tag, or null ("pt-BR" -> "pt", "ru" -> null). */
export function localeFromTag(raw: unknown): Locale | null {
  const language = normalizeLanguageTag(raw);
  return isLocale(language) ? language : null;
}

/**
 * Picks a UI locale: an explicit choice (`?lang=`) wins, then the best `Accept-Language` match by
 * q-value, then the merchant's default. Unsupported languages are skipped, never guessed.
 */
export function negotiateLocale(input: {
  readonly explicit?: string | null;
  readonly acceptLanguage?: string | null;
  readonly fallback?: Locale;
}): Locale {
  const explicit = localeFromTag(input.explicit);
  if (explicit) return explicit;
  const ranked = (input.acceptLanguage ?? "")
    .split(",")
    .slice(0, 32)
    .map((part, index) => {
      const [tag = "", ...params] = part.trim().split(";");
      const q = params
        .map((p) => /^\s*q=([01](?:\.\d{0,3})?)\s*$/.exec(p)?.[1])
        .find((v) => v !== undefined);
      return { locale: localeFromTag(tag), q: q === undefined ? 1 : Number(q), index };
    })
    .filter((entry) => entry.locale !== null && entry.q > 0)
    .toSorted((a, b) => b.q - a.q || a.index - b.index);
  return ranked[0]?.locale ?? input.fallback ?? DEFAULT_LOCALE;
}

// Script ranges for the heuristic detector. Kana decides Japanese before Han, since Japanese text
// mixes both; Hangul decides Korean.
const SCRIPT_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["ja", /[぀-ヿ]/gu],
  ["ko", /[가-힯ᄀ-ᇿ]/gu],
  ["zh", /\p{Script=Han}/gu],
  ["ar", /\p{Script=Arabic}/gu],
  ["he", /\p{Script=Hebrew}/gu],
  ["ru", /\p{Script=Cyrillic}/gu],
  ["el", /\p{Script=Greek}/gu],
  ["th", /\p{Script=Thai}/gu],
];

// Short, high-frequency function words per Latin-script language. Each list avoids words that are
// common in the other listed languages, so a review scores clearly for one of them.
const LATIN_STOPWORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["the", "and", "is", "it", "this", "was", "with", "very", "for", "my", "but", "not", "of"],
  es: ["el", "los", "las", "es", "muy", "pero", "con", "por", "para", "que", "una", "lo", "y"],
  fr: [
    "le",
    "les",
    "est",
    "très",
    "mais",
    "avec",
    "pour",
    "une",
    "des",
    "pas",
    "et",
    "je",
    "c'est",
  ],
  de: ["der", "die", "das", "und", "ist", "sehr", "nicht", "mit", "ich", "aber", "ein", "auch"],
  it: ["il", "gli", "è", "molto", "ma", "con", "per", "che", "non", "una", "sono", "anche"],
  pt: ["o", "os", "é", "muito", "mas", "com", "para", "não", "uma", "que", "eu", "e", "bem"],
  nl: ["de", "het", "en", "is", "erg", "niet", "met", "een", "ik", "maar", "zeer", "ook", "goed"],
  sv: ["och", "är", "det", "att", "inte", "mycket", "med", "jag", "en", "som", "för", "bra"],
  da: ["og", "er", "det", "at", "ikke", "meget", "med", "jeg", "en", "som", "til", "godt"],
  no: ["og", "er", "det", "at", "ikke", "veldig", "med", "jeg", "en", "som", "til", "bra"],
  fi: ["ja", "on", "ei", "erittäin", "hyvä", "että", "se", "oli", "mutta", "tämä", "kanssa"],
  pl: ["i", "jest", "nie", "bardzo", "się", "na", "to", "że", "z", "w", "ale", "dobry"],
  tr: ["ve", "bir", "bu", "çok", "ama", "için", "ile", "değil", "güzel", "da", "de", "ürün"],
};

const LATIN_HINTS: Readonly<Record<string, RegExp>> = {
  de: /[ß]/u,
  es: /[ñ¿¡]/u,
  pl: /[łńśźżęą]/u,
  tr: /[ğış]/u,
  sv: /[å].*[ä]|[ä].*[å]/u,
  pt: /[ãõ]/u,
  fr: /[êèàç]|\bœ/u,
  fi: /[ä].*[ä]/u,
  da: /[æø]/u,
};

/**
 * Best-effort language of review text, or null when unsure. Non-Latin scripts decide by script;
 * Latin text decides by function-word counts and needs a clear winner. Cyrillic reports "ru".
 */
export function detectLanguage(text: string): string | null {
  const sample = text.slice(0, 2000);
  let letters = 0;
  for (const _ of sample.matchAll(/\p{L}/gu)) letters += 1;
  if (letters < 3) return null;
  for (const [language, pattern] of SCRIPT_PATTERNS) {
    let hits = 0;
    for (const _ of sample.matchAll(pattern)) hits += 1;
    if (hits / letters >= 0.3 || (language === "ja" && hits >= 2)) return language;
  }
  const words = sample.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (words.length < 3) return null;
  const scores = Object.entries(LATIN_STOPWORDS).map(([language, list]) => {
    const set = new Set(list);
    let score = 0;
    for (const word of words) if (set.has(word)) score += 1;
    if (LATIN_HINTS[language]?.test(sample)) score += 1.5;
    return { language, score };
  });
  scores.sort((a, b) => b.score - a.score);
  const [best, second] = scores;
  if (!best || best.score < 2) return null;
  if (second && best.score - second.score < 1) return null;
  return best.language;
}

/** A display name for a language in a UI locale ("es" in "de" -> "Spanisch"); the code if unknown. */
export function languageDisplayName(language: string, inLocale: Locale): string {
  try {
    const name = new Intl.DisplayNames([inLocale], { type: "language" }).of(language);
    if (name && name !== language) return name;
  } catch {
    // Unknown code or no ICU data for the locale: fall through to the code.
  }
  return language.toUpperCase();
}
