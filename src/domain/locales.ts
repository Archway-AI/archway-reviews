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
  // Hiragana and katakana letters only: "・" (U+30FB) and "ー" (U+30FC) also appear in Chinese.
  ["ja", /[ぁ-ゖァ-ヺ]/gu],
  ["ko", /[가-힯ᄀ-ᇿ]/gu],
  ["zh", /\p{Script=Han}/gu],
  ["ar", /\p{Script=Arabic}/gu],
  ["he", /\p{Script=Hebrew}/gu],
  ["ru", /\p{Script=Cyrillic}/gu],
  ["el", /\p{Script=Greek}/gu],
  ["th", /\p{Script=Thai}/gu],
];

// High-frequency words per Latin-script language, including common review vocabulary. Lists may
// share words ("de", "i", "e"): a word counts 1 / (number of lists holding it), so shared words
// barely move the score and the distinctive ones decide.
const LATIN_WORDS: Readonly<Record<string, string>> = {
  en: "the and is it this was with very for my but not of to i had have you they are great good would were product quality love just so really nice it's didn't don't after like wanted one",
  es: "el los las es muy pero con por para que una lo y de en la del se mi producto bien calidad llegó buena bueno está como más todo estado perfecto gracias",
  fr: "le les est très mais avec pour une des pas et je c'est la de du en il qui produit bien au ce sur j'ai qualité bon trop parfait",
  de: "der die das und ist sehr nicht mit ich aber ein auch gut eine es zu für war auf den dem schnell qualität produkt",
  it: "il gli è molto ma con per che non una sono anche e di la del della un ho prodotto ottimo spedizione veloce qualità perfetto bello buona mi si lo le",
  pt: "o os é muito mas com para não uma que eu e bem de da do um produto chegou qualidade bom ótimo em no na se meu minha",
  nl: "de het en is erg niet met een ik maar zeer ook goed van dat op voor te zijn product snel mooi heel wel",
  sv: "och är det att inte mycket med jag en som för bra på av till var har produkten snabb",
  da: "og er det at ikke meget med jeg en som til godt på af har var produktet rigtig",
  no: "og er det at ikke veldig med jeg en som til bra på av har var produktet fornøyd",
  fi: "ja on ei erittäin hyvä että se oli mutta tämä kanssa tuote kiitos nopea todella",
  pl: "i jest nie bardzo się na to że z w ale dobry produkt polecam jakość jak do po mi",
  tr: "ve bir bu çok ama için ile değil güzel da de ürün gibi kalite teşekkürler",
};

/** word -> [language, weight] pairs, where weight = 1 / (number of languages listing the word). */
const LATIN_WORD_WEIGHTS: ReadonlyMap<string, readonly (readonly [string, number])[]> = (() => {
  const languagesByWord = new Map<string, string[]>();
  for (const [language, list] of Object.entries(LATIN_WORDS)) {
    for (const word of new Set(list.split(" "))) {
      const languages = languagesByWord.get(word) ?? [];
      languages.push(language);
      languagesByWord.set(word, languages);
    }
  }
  return new Map(
    [...languagesByWord].map(([word, languages]) => [
      word,
      languages.map((language) => [language, 1 / languages.length] as const),
    ]),
  );
})();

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
  const words =
    sample
      .toLowerCase()
      .replaceAll("’", "'")
      .match(/[\p{L}']+/gu) ?? [];
  if (words.length < 3) return null;
  const totals = new Map<string, number>();
  for (const word of words) {
    for (const [language, weight] of LATIN_WORD_WEIGHTS.get(word) ?? []) {
      totals.set(language, (totals.get(language) ?? 0) + weight);
    }
  }
  const scores = Object.keys(LATIN_WORDS).map((language) => ({
    language,
    score: (totals.get(language) ?? 0) + (LATIN_HINTS[language]?.test(sample) ? 1.5 : 0),
  }));
  scores.sort((a, b) => b.score - a.score);
  const [best, second] = scores;
  if (!best || best.score < 2) return null;
  // A clear winner: ahead by a full point and by half again over the runner-up.
  if (second && (best.score - second.score < 1 || best.score < second.score * 1.5)) return null;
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

// ---------------------------------------------------------------------------------------------
// Shopper-facing strings: the hosted review form, its unsubscribe page and the review-request
// email. Placeholders are `{name}`; the three email subject defaults keep the `{{storeName}}`
// form because the merchant's own subject templates use it. Counts use `PluralMessage`.
// ---------------------------------------------------------------------------------------------

export type MessageValues = Readonly<Record<string, string | number>>;

/** Replaces `{name}` tokens. A token with no value stays as typed, so a later pass can fill it. */
export function formatMessage(template: string, values: MessageValues): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}

/** Plural variants keyed by CLDR category. `other` is required and is the fallback. */
export interface PluralMessage {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

/** Picks the variant for `count` with `Intl.PluralRules`; `{count}` is filled automatically. */
export function formatPlural(
  locale: Locale,
  message: PluralMessage,
  count: number,
  values: MessageValues = {},
): string {
  const category = new Intl.PluralRules(locale).select(count);
  return formatMessage(message[category] ?? message.other, { ...values, count });
}

export interface FormUnsubscribeStrings {
  readonly confirmTitle: string;
  readonly confirmBody: string;
  readonly doneTitle: string;
  readonly doneBody: string;
  readonly invalidTitle: string;
  readonly invalidBody: string;
  readonly button: string;
}

/** Messages the form script reads from the page's JSON blob. */
export interface FormClientStrings {
  readonly submitErrors: Readonly<
    Record<"400" | "401" | "404" | "410" | "429" | "0" | "other", string>
  >;
  readonly uploadErrors: Readonly<
    Record<"400" | "402" | "409" | "413" | "415" | "429" | "0" | "other", string>
  >;
  readonly chooseRating: string;
  readonly writeBody: string;
  readonly sending: string;
  readonly writing: {
    readonly show: string;
    readonly skip: string;
    readonly feature: string;
    readonly duration: string;
    /** Language-specific cues, not positional translations. */
    readonly durationTerms: readonly [string, ...string[]];
  };
  readonly tryAgain: string;
  readonly checkReceipt: string;
  readonly pendingReceipt: string;
  readonly recovered: string;
  readonly waiting: string;
  readonly uploading: string;
  readonly added: string;
  /** Appended after an upload error: the review itself did go through. */
  readonly stillSent: string;
  /** `{name}` is the file name. */
  readonly removeFile: string;
  readonly photosOnly: string;
  /** `{name}` is the file name. */
  readonly unsupportedType: string;
  /** `{name}` is the file name, `{size}` the limit such as "10 MB". */
  readonly tooLarge: string;
  /** `{count}` is the per-review maximum. */
  readonly limitPhotos: PluralMessage;
  readonly limitVideos: PluralMessage;
}

/** Messages for merchant-defined custom questions on the hosted form. */
export interface FormAnswerStrings {
  /** `{count}` is the most options a shopper may pick. */
  readonly chooseUpTo: string;
  /** Shown in the form status when any answer needs attention. */
  readonly summary: string;
  /**
   * Keyed by `AnswerErrorCode` (src/domain/custom-questions.ts). `other` covers the codes a form
   * the page built cannot produce, such as a malformed value.
   */
  readonly errors: Readonly<
    Record<
      | "required_answer_missing"
      | "invalid_option"
      | "scale_out_of_range"
      | "too_many_selections"
      | "other",
      string
    >
  >;
}

export const FORM_ANSWERS_EN: FormAnswerStrings = {
  chooseUpTo: "Choose up to {count}.",
  summary: "Please check your answers to the questions.",
  errors: {
    required_answer_missing: "Please answer this question.",
    invalid_option: "Choose one of the options shown.",
    scale_out_of_range: "Choose a value from 1 to 5.",
    too_many_selections: "Choose fewer options.",
    other: "Please check this answer.",
  },
};

export interface FormStrings {
  /** `{store}` is the merchant's sender name. */
  readonly pageTitleWithStore: string;
  readonly shop: string;
  readonly help: string;
  readonly pageTitle: string;
  readonly logoAlt: string;
  readonly brandFallback: string;
  readonly previewLabel: string;
  readonly previewBanner: string;
  readonly heading: string;
  readonly lede: string;
  readonly chooseItem: string;
  readonly yourItem: string;
  /** Shown next to a product the shopper already reviewed. A check mark is added in markup. */
  readonly reviewed: string;
  readonly ratingLegend: string;
  readonly ratingPrompt: string;
  /** Poor, Fair, Okay, Good, Excellent for 1 to 5 stars. Needs native review. */
  readonly ratingWords: readonly [string, string, string, string, string];
  /** Screen-reader label of one star. `{count}` is the star number, `{word}` its rating word. */
  readonly starLabel: PluralMessage;
  readonly headlineLabel: string;
  readonly optional: string;
  readonly bodyLabel: string;
  readonly bodyPlaceholder: string;
  readonly mediaLabelPhotosVideo: string;
  readonly mediaLabelPhotos: string;
  readonly dropPhotosVideo: string;
  readonly dropPhotos: string;
  readonly chooseFiles: string;
  /** `{count}` photos allowed, `{size}` such as "10 MB". */
  readonly photosHint: PluralMessage;
  /** `{count}` videos allowed, `{size}` such as "50 MB". */
  readonly videosHint: PluralMessage;
  /** `{photos}` and `{videos}` are the two hint parts above. */
  readonly mediaHintBoth: string;
  /** `{photos}` is the photo hint. */
  readonly mediaHintPhotos: string;
  readonly selectedFilesLabel: string;
  readonly displayNameLabel: string;
  readonly displayNameHint: string;
  /** FTC incentive disclosure heading. Needs native and legal review. */
  readonly rewardTitle: string;
  /** FTC incentive disclosure line. Needs native and legal review. */
  readonly rewardNeedsMedia: string;
  readonly filesOnly: string;
  readonly attachFiles: string;
  readonly submit: string;
  readonly noscript: string;
  readonly doneTitle: string;
  /** `{product}` is replaced by the product title. */
  readonly doneBody: string;
  readonly uploadsLabel: string;
  /** FTC incentive disclosure line. Needs native and legal review. */
  readonly rewardSent: string;
  /** FTC incentive disclosure line. Needs native and legal review. */
  readonly rewardMediaMissing: string;
  /** `{title}` is replaced by the next product's title. */
  readonly nextItem: string;
  readonly allDone: string;
  readonly client: FormClientStrings;
  readonly unsubscribe: FormUnsubscribeStrings;
  /** Custom-question messages. */
  readonly answers: FormAnswerStrings;
}

export interface EmailStrings {
  /** Merchant-template syntax: `{{storeName}}` and `{{productTitle}}`. */
  readonly subject: string;
  readonly reminderSubject: string;
  readonly lastReminderSubject: string;
  readonly heading: string;
  readonly intro: string;
  readonly cta: string;
  readonly tapStar: string;
  readonly reviewItem: string;
  /** FTC incentive disclosure heading. Needs native and legal review. */
  readonly rewardTitle: string;
  /** `{store}` is the store name. */
  readonly receivingBecause: string;
  readonly unsubscribe: string;
  readonly postalMissing: string;
  readonly fallbackStore: string;
  readonly fallbackProduct: string;
  /** Star link title and aria label. `{rating}` is 1 to 5. */
  readonly starTitle: string;
}

const FORM_ANSWERS_ES: FormAnswerStrings = {
  chooseUpTo: "Elige hasta {count}.",
  summary: "Revisa tus respuestas a las preguntas.",
  errors: {
    required_answer_missing: "Responde a esta pregunta.",
    invalid_option: "Elige una de las opciones que se muestran.",
    scale_out_of_range: "Elige un valor del 1 al 5.",
    too_many_selections: "Elige menos opciones.",
    other: "Revisa esta respuesta.",
  },
};

const FORM_ANSWERS_FR: FormAnswerStrings = {
  chooseUpTo: "Choisissez-en {count} au maximum.",
  summary: "Veuillez vérifier vos réponses aux questions.",
  errors: {
    required_answer_missing: "Veuillez répondre à cette question.",
    invalid_option: "Choisissez l'une des options proposées.",
    scale_out_of_range: "Choisissez une valeur entre 1 et 5.",
    too_many_selections: "Choisissez moins d'options.",
    other: "Veuillez vérifier cette réponse.",
  },
};

const FORM_ANSWERS_DE: FormAnswerStrings = {
  chooseUpTo: "Wählen Sie bis zu {count} aus.",
  summary: "Bitte prüfen Sie Ihre Antworten auf die Fragen.",
  errors: {
    required_answer_missing: "Bitte beantworten Sie diese Frage.",
    invalid_option: "Wählen Sie eine der angezeigten Optionen.",
    scale_out_of_range: "Wählen Sie einen Wert von 1 bis 5.",
    too_many_selections: "Wählen Sie weniger Optionen aus.",
    other: "Bitte prüfen Sie diese Antwort.",
  },
};

const FORM_ANSWERS_IT: FormAnswerStrings = {
  chooseUpTo: "Scegli fino a {count} opzioni.",
  summary: "Controlla le risposte alle domande.",
  errors: {
    required_answer_missing: "Rispondi a questa domanda.",
    invalid_option: "Scegli una delle opzioni mostrate.",
    scale_out_of_range: "Scegli un valore da 1 a 5.",
    too_many_selections: "Scegli meno opzioni.",
    other: "Controlla questa risposta.",
  },
};

const FORM_ANSWERS_PT: FormAnswerStrings = {
  chooseUpTo: "Escolha até {count}.",
  summary: "Confira suas respostas às perguntas.",
  errors: {
    required_answer_missing: "Responda a esta pergunta.",
    invalid_option: "Escolha uma das opções mostradas.",
    scale_out_of_range: "Escolha um valor de 1 a 5.",
    too_many_selections: "Escolha menos opções.",
    other: "Confira esta resposta.",
  },
};

const FORM_ANSWERS_NL: FormAnswerStrings = {
  chooseUpTo: "Kies er maximaal {count}.",
  summary: "Controleer je antwoorden op de vragen.",
  errors: {
    required_answer_missing: "Beantwoord deze vraag.",
    invalid_option: "Kies een van de getoonde opties.",
    scale_out_of_range: "Kies een waarde van 1 tot en met 5.",
    too_many_selections: "Kies minder opties.",
    other: "Controleer dit antwoord.",
  },
};

const FORM_ANSWERS_SV: FormAnswerStrings = {
  chooseUpTo: "Välj upp till {count}.",
  summary: "Kontrollera dina svar på frågorna.",
  errors: {
    required_answer_missing: "Svara på den här frågan.",
    invalid_option: "Välj ett av de visade alternativen.",
    scale_out_of_range: "Välj ett värde från 1 till 5.",
    too_many_selections: "Välj färre alternativ.",
    other: "Kontrollera det här svaret.",
  },
};

const FORM_ANSWERS_DA: FormAnswerStrings = {
  chooseUpTo: "Vælg op til {count}.",
  summary: "Tjek dine svar på spørgsmålene.",
  errors: {
    required_answer_missing: "Besvar dette spørgsmål.",
    invalid_option: "Vælg en af de viste muligheder.",
    scale_out_of_range: "Vælg en værdi fra 1 til 5.",
    too_many_selections: "Vælg færre muligheder.",
    other: "Tjek dette svar.",
  },
};

const FORM_ANSWERS_NO: FormAnswerStrings = {
  chooseUpTo: "Velg opptil {count}.",
  summary: "Sjekk svarene dine på spørsmålene.",
  errors: {
    required_answer_missing: "Svar på dette spørsmålet.",
    invalid_option: "Velg et av alternativene som vises.",
    scale_out_of_range: "Velg en verdi fra 1 til 5.",
    too_many_selections: "Velg færre alternativer.",
    other: "Sjekk dette svaret.",
  },
};

const FORM_ANSWERS_FI: FormAnswerStrings = {
  chooseUpTo: "Valitse enintään {count}.",
  summary: "Tarkista vastauksesi kysymyksiin.",
  errors: {
    required_answer_missing: "Vastaa tähän kysymykseen.",
    invalid_option: "Valitse jokin näytetyistä vaihtoehdoista.",
    scale_out_of_range: "Valitse arvo väliltä 1–5.",
    too_many_selections: "Valitse vähemmän vaihtoehtoja.",
    other: "Tarkista tämä vastaus.",
  },
};

const FORM_ANSWERS_PL: FormAnswerStrings = {
  chooseUpTo: "Wybierz maksymalnie {count}.",
  summary: "Sprawdź odpowiedzi na pytania.",
  errors: {
    required_answer_missing: "Odpowiedz na to pytanie.",
    invalid_option: "Wybierz jedną z pokazanych opcji.",
    scale_out_of_range: "Wybierz wartość od 1 do 5.",
    too_many_selections: "Wybierz mniej opcji.",
    other: "Sprawdź tę odpowiedź.",
  },
};

const FORM_ANSWERS_JA: FormAnswerStrings = {
  chooseUpTo: "{count}個まで選択してください。",
  summary: "質問への回答をご確認ください。",
  errors: {
    required_answer_missing: "この質問に回答してください。",
    invalid_option: "表示されている選択肢から選んでください。",
    scale_out_of_range: "1〜5の値を選んでください。",
    too_many_selections: "選択肢を減らしてください。",
    other: "この回答をご確認ください。",
  },
};

const FORM_ANSWERS_KO: FormAnswerStrings = {
  chooseUpTo: "최대 {count}개까지 선택해 주세요.",
  summary: "질문에 대한 답변을 확인해 주세요.",
  errors: {
    required_answer_missing: "이 질문에 답해 주세요.",
    invalid_option: "표시된 선택지 중에서 골라 주세요.",
    scale_out_of_range: "1에서 5 사이의 값을 선택해 주세요.",
    too_many_selections: "선택지를 줄여 주세요.",
    other: "이 답변을 확인해 주세요.",
  },
};

const FORM_ANSWERS_ZH: FormAnswerStrings = {
  chooseUpTo: "最多选择 {count} 项。",
  summary: "请检查您对问题的回答。",
  errors: {
    required_answer_missing: "请回答此问题。",
    invalid_option: "请从显示的选项中选择。",
    scale_out_of_range: "请选择 1 到 5 之间的值。",
    too_many_selections: "请减少所选选项。",
    other: "请检查此回答。",
  },
};

const FORM_ANSWERS_AR: FormAnswerStrings = {
  chooseUpTo: "اختر حتى {count}.",
  summary: "يرجى التحقق من إجاباتك عن الأسئلة.",
  errors: {
    required_answer_missing: "يرجى الإجابة عن هذا السؤال.",
    invalid_option: "اختر أحد الخيارات المعروضة.",
    scale_out_of_range: "اختر قيمة من 1 إلى 5.",
    too_many_selections: "اختر خيارات أقل.",
    other: "يرجى التحقق من هذه الإجابة.",
  },
};

const FORM_ANSWERS_HE: FormAnswerStrings = {
  chooseUpTo: "בחרו עד {count}.",
  summary: "בדקו את התשובות שלכם לשאלות.",
  errors: {
    required_answer_missing: "ענו על השאלה הזו.",
    invalid_option: "בחרו אחת מהאפשרויות המוצגות.",
    scale_out_of_range: "בחרו ערך בין 1 ל־5.",
    too_many_selections: "בחרו פחות אפשרויות.",
    other: "בדקו את התשובה הזו.",
  },
};

const FORM_ANSWERS_TR: FormAnswerStrings = {
  chooseUpTo: "En fazla {count} seçenek seçin.",
  summary: "Lütfen sorulara verdiğiniz yanıtları kontrol edin.",
  errors: {
    required_answer_missing: "Lütfen bu soruyu yanıtlayın.",
    invalid_option: "Gösterilen seçeneklerden birini seçin.",
    scale_out_of_range: "1 ile 5 arasında bir değer seçin.",
    too_many_selections: "Daha az seçenek seçin.",
    other: "Lütfen bu yanıtı kontrol edin.",
  },
};

const FORM_EN: FormStrings = {
  shop: "Shop",
  help: "Help",
  answers: FORM_ANSWERS_EN,
  pageTitleWithStore: "Review your order from {store}",
  pageTitle: "Review your order",
  logoAlt: "Store logo",
  brandFallback: "Your review",
  previewLabel: "Preview only",
  previewBanner: "This test link cannot send a review.",
  heading: "How was your order?",
  lede: "Share your honest experience to help other shoppers.",
  chooseItem: "Other items in this order",
  yourItem: "Your item",
  reviewed: "Reviewed",
  ratingLegend: "Your rating",
  ratingPrompt: "Tap a star to rate",
  ratingWords: ["Poor", "Fair", "Okay", "Good", "Excellent"],
  starLabel: { one: "{count} star, {word}", other: "{count} stars, {word}" },
  headlineLabel: "Headline",
  optional: "(optional)",
  bodyLabel: "Your review",
  bodyPlaceholder: "Describe your experience in your own words.",
  mediaLabelPhotosVideo: "Photos or video",
  mediaLabelPhotos: "Photos",
  dropPhotosVideo: "Drag photos or a video here",
  dropPhotos: "Drag photos here",
  chooseFiles: "Choose files",
  photosHint: {
    one: "Up to {count} photo (JPEG, PNG or WebP, {size} each)",
    other: "Up to {count} photos (JPEG, PNG or WebP, {size} each)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM or MOV, up to {size})",
    other: "{count} videos (MP4, WebM or MOV, up to {size})",
  },
  mediaHintBoth: "{photos} and {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Selected files",
  displayNameLabel: "Display name",
  displayNameHint: "Shown with your review.",
  rewardTitle: "About our thank-you reward",
  rewardNeedsMedia: "To get the reward, add a photo or video to your review.",
  filesOnly: "Add files without changing my review",
  attachFiles: "Add files",
  submit: "Submit review",
  noscript: "Turn on JavaScript to send your review.",
  doneTitle: "Thank you for your review",
  doneBody: "We received your review of {product}.",
  uploadsLabel: "Photo and video uploads",
  rewardSent: "If it qualifies for a reward, watch for an email after our standard checks.",
  rewardMediaMissing: "The reward needs a photo or video, and none was added to this review.",
  nextItem: "Review the next item: {title}",
  allDone: "You reviewed every eligible item.",
  client: {
    submitErrors: {
      "400": "Please check your review: choose a rating and keep each field within its limit.",
      "401": "This review link is not valid. Please open the link in your email again.",
      "404": "This order can no longer be reviewed.",
      "410": "This review link has expired.",
      "429": "You have sent this review several times today. Please try again tomorrow.",
      "0": "We couldn’t confirm your review. No files were sent. Copy your draft before leaving this page.",
      other: "We could not send your review. Please try again.",
    },
    uploadErrors: {
      "400": "This file could not be read.",
      "402": "This store does not accept videos.",
      "409": "This review can no longer take photos or videos.",
      "413": "This file is too large.",
      "415": "This file type is not supported.",
      "429": "Too many uploads right now. Please wait a minute.",
      "0": "The upload stopped. Check your connection.",
      other: "One attachment could not be added.",
    },
    chooseRating: "Choose a star rating.",
    writeBody: "Write a few words about this item.",
    sending: "Sending your review…",
    writing: {
      show: "Get a writing idea",
      skip: "Skip this idea",
      feature: "What did you notice about how the item worked?",
      duration: "How long or how often did you use it?",
      durationTerms: ["minute", "hour", "day", "week", "month", "year", "daily"],
    },
    tryAgain: "Try again",
    checkReceipt: "Check review status",
    pendingReceipt: "We can’t confirm this review yet. Check again later.",
    recovered: "This check does not upload files or confirm their status.",
    waiting: "Waiting…",
    uploading: "Uploading…",
    added: "Added",
    stillSent: "Your review is saved.",
    removeFile: "Remove {name}",
    photosOnly: "This store accepts photos only.",
    unsupportedType: "{name}: this file type is not supported.",
    tooLarge: "{name} is larger than {size}.",
    limitPhotos: {
      one: "You can add up to {count} photo.",
      other: "You can add up to {count} photos.",
    },
    limitVideos: {
      one: "You can add up to {count} video.",
      other: "You can add up to {count} videos.",
    },
  },
  unsubscribe: {
    confirmTitle: "Unsubscribe from review requests?",
    confirmBody: "You will stop getting emails that ask you to review your orders from this store.",
    doneTitle: "You are unsubscribed",
    doneBody: "You will not get more review request emails from this store.",
    invalidTitle: "This link does not work",
    invalidBody:
      "The unsubscribe link is not valid or has expired. Open the newest email and try again.",
    button: "Unsubscribe",
  },
};

const EMAIL_EN: EmailStrings = {
  subject: "How was your order from {{storeName}}?",
  reminderSubject: "A quick reminder from {{storeName}}",
  lastReminderSubject: "Last reminder: how was your order from {{storeName}}?",
  heading: "How did we do?",
  intro: "Share your honest feedback on your recent order.",
  cta: "Write a review",
  tapStar: "Tap a star to start your review.",
  reviewItem: "Review this item",
  rewardTitle: "About our thank-you reward",
  receivingBecause: "You are receiving this because you ordered from {store}.",
  unsubscribe: "Unsubscribe",
  postalMissing: "Postal address not set",
  fallbackStore: "our store",
  fallbackProduct: "your order",
  starTitle: "{rating} of 5",
};

const FORM_ES: FormStrings = {
  shop: "Tienda",
  help: "Ayuda",
  answers: FORM_ANSWERS_ES,
  pageTitleWithStore: "Valora tu pedido de {store}",
  pageTitle: "Valora tu pedido",
  logoAlt: "Logotipo de la tienda",
  brandFallback: "Tu opinión",
  previewLabel: "Vista previa:",
  previewBanner: "los envíos están desactivados",
  heading: "¿Qué tal tu pedido?",
  lede: "Comparte tu experiencia sincera para ayudar a otros compradores.",
  chooseItem: "Elige un artículo para valorar",
  yourItem: "Tu artículo",
  reviewed: "Valorado",
  ratingLegend: "Tu valoración",
  ratingPrompt: "Toca una estrella para valorar",
  ratingWords: ["Malo", "Regular", "Aceptable", "Bueno", "Excelente"],
  starLabel: { one: "{count} estrella, {word}", other: "{count} estrellas, {word}" },
  headlineLabel: "Título",
  optional: "(opcional)",
  bodyLabel: "Tu opinión",
  bodyPlaceholder: "Describe tu experiencia con tus propias palabras.",
  mediaLabelPhotosVideo: "Fotos o vídeo",
  mediaLabelPhotos: "Fotos",
  dropPhotosVideo: "Arrastra aquí fotos o un vídeo",
  dropPhotos: "Arrastra aquí tus fotos",
  chooseFiles: "Elegir archivos",
  photosHint: {
    one: "Hasta {count} foto (JPEG, PNG o WebP, máx. {size} por foto)",
    other: "Hasta {count} fotos (JPEG, PNG o WebP, máx. {size} por foto)",
  },
  videosHint: {
    one: "{count} vídeo (MP4, WebM o MOV, hasta {size})",
    other: "{count} vídeos (MP4, WebM o MOV, hasta {size})",
  },
  mediaHintBoth: "{photos} y {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Archivos seleccionados",
  displayNameLabel: "Nombre visible",
  displayNameHint: "Se mostrará junto a tu opinión.",
  rewardTitle: "Sobre nuestra recompensa de agradecimiento",
  rewardNeedsMedia: "Para recibir la recompensa, añade una foto o un vídeo a tu opinión.",
  filesOnly: "Añadir archivos sin cambiar mi opinión",
  attachFiles: "Añadir archivos",
  submit: "Enviar opinión",
  noscript: "Activa JavaScript para enviar tu opinión.",
  doneTitle: "Gracias por tu opinión",
  doneBody: "Tu opinión sobre {product} se ha enviado.",
  uploadsLabel: "Subida de fotos y vídeos",
  rewardSent:
    "Tu recompensa de agradecimiento se envía cuando tu opinión supera nuestros controles habituales.",
  rewardMediaMissing:
    "La recompensa requiere una foto o un vídeo, y no se ha añadido ninguno a esta opinión.",
  nextItem: "Valora el siguiente artículo: {title}",
  allDone: "Has valorado todos los artículos de este pedido.",
  client: {
    submitErrors: {
      "400": "Revisa tu opinión: elige una valoración y respeta el límite de cada campo.",
      "401": "Este enlace de valoración no es válido. Vuelve a abrir el enlace de tu correo.",
      "404": "Este pedido ya no se puede valorar.",
      "410": "Este enlace de valoración ha caducado.",
      "429": "Has enviado esta opinión varias veces hoy. Inténtalo de nuevo mañana.",
      "0": "No pudimos confirmar el envío de tu opinión. No se enviaron archivos. Copia tu borrador antes de salir de esta página.",
      other: "No hemos podido enviar tu opinión. Inténtalo de nuevo.",
    },
    uploadErrors: {
      "400": "No se ha podido leer este archivo.",
      "402": "Esta tienda no acepta vídeos.",
      "409": "Ya no se pueden añadir fotos ni vídeos a esta opinión.",
      "413": "Este archivo es demasiado grande.",
      "415": "Este tipo de archivo no es compatible.",
      "429": "Demasiadas subidas en este momento. Espera un minuto.",
      "0": "La subida se ha interrumpido. Comprueba tu conexión.",
      other: "No se ha podido añadir este archivo.",
    },
    chooseRating: "Elige una valoración con estrellas.",
    writeBody: "Escribe unas palabras sobre este artículo.",
    sending: "Enviando tu opinión…",
    writing: {
      show: "Ver una idea para escribir",
      skip: "Omitir esta idea",
      feature: "¿Qué notaste sobre el funcionamiento del producto?",
      duration: "¿Durante cuánto tiempo o con qué frecuencia lo usaste?",
      durationTerms: ["minuto", "hora", "día", "semana", "mes", "año", "diario"],
    },
    tryAgain: "Volver a intentarlo",
    checkReceipt: "Comprobar el estado de la opinión",
    pendingReceipt: "Aún no podemos confirmar tu opinión. Vuelve a comprobarlo más tarde.",
    recovered: "Esta comprobación no sube archivos ni confirma su estado.",
    waiting: "Esperando…",
    uploading: "Subiendo…",
    added: "Añadido",
    stillSent: "Tu opinión se ha enviado igualmente.",
    removeFile: "Quitar {name}",
    photosOnly: "Esta tienda solo acepta fotos.",
    unsupportedType: "{name}: este tipo de archivo no es compatible.",
    tooLarge: "{name} supera los {size}.",
    limitPhotos: {
      one: "Puedes añadir hasta {count} foto.",
      other: "Puedes añadir hasta {count} fotos.",
    },
    limitVideos: {
      one: "Puedes añadir hasta {count} vídeo.",
      other: "Puedes añadir hasta {count} vídeos.",
    },
  },
  unsubscribe: {
    confirmTitle: "¿Quieres dejar de recibir solicitudes de opinión?",
    confirmBody: "Dejarás de recibir correos de esta tienda que te piden valorar tus pedidos.",
    doneTitle: "Te has dado de baja",
    doneBody: "No recibirás más correos de esta tienda para pedirte tu opinión.",
    invalidTitle: "Este enlace no funciona",
    invalidBody:
      "El enlace para darte de baja no es válido o ha caducado. Abre el correo más reciente e inténtalo de nuevo.",
    button: "Darme de baja",
  },
};

const EMAIL_ES: EmailStrings = {
  subject: "¿Qué tal tu pedido de {{storeName}}?",
  reminderSubject: "Un pequeño recordatorio: comparte tu opinión con {{storeName}}",
  lastReminderSubject: "Último recordatorio: ¿qué tal tu pedido de {{storeName}}?",
  heading: "¿Qué tal lo hemos hecho?",
  intro: "Comparte tu opinión sincera sobre tu pedido reciente.",
  cta: "Escribir una opinión",
  tapStar: "Toca una estrella para empezar tu opinión.",
  reviewItem: "Valorar este artículo",
  rewardTitle: "Sobre nuestra recompensa de agradecimiento",
  receivingBecause: "Recibes este correo porque hiciste un pedido en {store}.",
  unsubscribe: "Darse de baja",
  postalMissing: "Dirección postal no configurada",
  fallbackStore: "nuestra tienda",
  fallbackProduct: "tu pedido",
  starTitle: "{rating} de 5",
};

const FORM_FR: FormStrings = {
  shop: "Boutique",
  help: "Aide",
  answers: FORM_ANSWERS_FR,
  pageTitleWithStore: "Donnez votre avis sur votre commande chez {store}",
  pageTitle: "Donnez votre avis sur votre commande",
  logoAlt: "Logo de la boutique",
  brandFallback: "Votre avis",
  previewLabel: "Aperçu :",
  previewBanner: "l'envoi des avis est désactivé",
  heading: "Comment s'est passée votre commande ?",
  lede: "Partagez votre expérience en toute honnêteté pour aider d'autres clients.",
  chooseItem: "Choisissez un article à évaluer",
  yourItem: "Votre article",
  reviewed: "Évalué",
  ratingLegend: "Votre note",
  ratingPrompt: "Appuyez sur une étoile pour noter",
  ratingWords: ["Mauvais", "Passable", "Correct", "Bien", "Excellent"],
  starLabel: { one: "{count} étoile, {word}", other: "{count} étoiles, {word}" },
  headlineLabel: "Titre",
  optional: "(facultatif)",
  bodyLabel: "Votre avis",
  bodyPlaceholder: "Décrivez votre expérience avec vos propres mots.",
  mediaLabelPhotosVideo: "Photos ou vidéo",
  mediaLabelPhotos: "Photos",
  dropPhotosVideo: "Faites glisser des photos ou une vidéo ici",
  dropPhotos: "Faites glisser des photos ici",
  chooseFiles: "Choisir des fichiers",
  photosHint: {
    one: "Jusqu'à {count} photo (JPEG, PNG ou WebP, {size} max. par photo)",
    other: "Jusqu'à {count} photos (JPEG, PNG ou WebP, {size} max. par photo)",
  },
  videosHint: {
    one: "{count} vidéo (MP4, WebM ou MOV, jusqu'à {size})",
    other: "{count} vidéos (MP4, WebM ou MOV, jusqu'à {size})",
  },
  mediaHintBoth: "{photos} et {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Fichiers sélectionnés",
  displayNameLabel: "Nom affiché",
  displayNameHint: "Affiché avec votre avis.",
  rewardTitle: "À propos de notre récompense de remerciement",
  rewardNeedsMedia: "Pour recevoir la récompense, ajoutez une photo ou une vidéo à votre avis.",
  filesOnly: "Ajouter des fichiers sans modifier mon avis",
  attachFiles: "Ajouter des fichiers",
  submit: "Envoyer mon avis",
  noscript: "Activez JavaScript pour envoyer votre avis.",
  doneTitle: "Merci pour votre avis",
  doneBody: "Votre avis sur {product} a bien été envoyé.",
  uploadsLabel: "Envoi de photos et de vidéos",
  rewardSent:
    "Votre récompense de remerciement est envoyée une fois que votre avis a passé nos contrôles habituels.",
  rewardMediaMissing:
    "La récompense nécessite une photo ou une vidéo, et aucune n'a été ajoutée à cet avis.",
  nextItem: "Évaluez l'article suivant : {title}",
  allDone: "Vous avez évalué tous les articles de cette commande.",
  client: {
    submitErrors: {
      "400":
        "Veuillez vérifier votre avis : choisissez une note et respectez la limite de chaque champ.",
      "401": "Ce lien d'évaluation n'est pas valide. Veuillez rouvrir le lien reçu par e-mail.",
      "404": "Cette commande ne peut plus être évaluée.",
      "410": "Ce lien d'évaluation a expiré.",
      "429": "Vous avez envoyé cet avis plusieurs fois aujourd'hui. Veuillez réessayer demain.",
      "0": "Nous n’avons pas pu confirmer l’envoi de votre avis. Aucun fichier n’a été envoyé. Copiez votre brouillon avant de quitter cette page.",
      other: "Impossible d'envoyer votre avis. Veuillez réessayer.",
    },
    uploadErrors: {
      "400": "Impossible de lire ce fichier.",
      "402": "Cette boutique n'accepte pas les vidéos.",
      "409": "Il n'est plus possible d'ajouter des photos ou des vidéos à cet avis.",
      "413": "Ce fichier est trop volumineux.",
      "415": "Ce type de fichier n'est pas pris en charge.",
      "429": "Trop d'envois en ce moment. Veuillez patienter une minute.",
      "0": "L'envoi s'est interrompu. Vérifiez votre connexion.",
      other: "Impossible d'ajouter ce fichier.",
    },
    chooseRating: "Choisissez un nombre d'étoiles.",
    writeBody: "Écrivez quelques mots sur cet article.",
    sending: "Envoi de votre avis…",
    writing: {
      show: "Voir une idée de rédaction",
      skip: "Passer cette idée",
      feature: "Qu’avez-vous remarqué sur le fonctionnement du produit ?",
      duration: "Combien de temps ou à quelle fréquence l’avez-vous utilisé ?",
      durationTerms: ["minute", "heure", "jour", "semaine", "mois", "année", " ans"],
    },
    tryAgain: "Réessayer",
    checkReceipt: "Vérifier le statut de l’avis",
    pendingReceipt:
      "Nous ne pouvons pas encore confirmer la réception de votre avis. Réessayez plus tard.",
    recovered: "Cette vérification n’envoie aucun fichier et ne confirme pas leur statut.",
    waiting: "En attente…",
    uploading: "Envoi en cours…",
    added: "Ajouté",
    stillSent: "Votre avis a quand même été envoyé.",
    removeFile: "Retirer {name}",
    photosOnly: "Cette boutique n'accepte que les photos.",
    unsupportedType: "{name} : ce type de fichier n'est pas pris en charge.",
    tooLarge: "{name} dépasse {size}.",
    limitPhotos: {
      one: "Vous pouvez ajouter jusqu'à {count} photo.",
      other: "Vous pouvez ajouter jusqu'à {count} photos.",
    },
    limitVideos: {
      one: "Vous pouvez ajouter jusqu'à {count} vidéo.",
      other: "Vous pouvez ajouter jusqu'à {count} vidéos.",
    },
  },
  unsubscribe: {
    confirmTitle: "Ne plus recevoir de demandes d'avis ?",
    confirmBody:
      "Vous ne recevrez plus d'e-mails de cette boutique vous invitant à évaluer vos commandes.",
    doneTitle: "Votre désabonnement est confirmé",
    doneBody: "Vous ne recevrez plus de demandes d'avis par e-mail de la part de cette boutique.",
    invalidTitle: "Ce lien ne fonctionne pas",
    invalidBody:
      "Le lien de désabonnement n'est pas valide ou a expiré. Ouvrez l'e-mail le plus récent et réessayez.",
    button: "Se désabonner",
  },
};

const EMAIL_FR: EmailStrings = {
  subject: "Comment s'est passée votre commande chez {{storeName}} ?",
  reminderSubject: "Petit rappel : partagez votre avis avec {{storeName}}",
  lastReminderSubject: "Dernier rappel : comment s'est passée votre commande chez {{storeName}} ?",
  heading: "Qu'en avez-vous pensé ?",
  intro: "Donnez-nous votre avis sincère sur votre commande récente.",
  cta: "Écrire un avis",
  tapStar: "Appuyez sur une étoile pour commencer votre avis.",
  reviewItem: "Évaluer cet article",
  rewardTitle: "À propos de notre récompense de remerciement",
  receivingBecause: "Vous recevez cet e-mail car vous avez passé commande chez {store}.",
  unsubscribe: "Se désabonner",
  postalMissing: "Adresse postale non renseignée",
  fallbackStore: "notre boutique",
  fallbackProduct: "votre commande",
  starTitle: "{rating} sur 5",
};

const FORM_IT: FormStrings = {
  shop: "Negozio",
  help: "Aiuto",
  answers: FORM_ANSWERS_IT,
  pageTitleWithStore: "Recensisci il tuo ordine da {store}",
  pageTitle: "Recensisci il tuo ordine",
  logoAlt: "Logo del negozio",
  brandFallback: "La tua recensione",
  previewLabel: "Anteprima:",
  previewBanner: "l'invio è disattivato",
  heading: "Com'è andato il tuo ordine?",
  lede: "Condividi la tua esperienza sincera per aiutare altri clienti.",
  chooseItem: "Scegli un articolo da recensire",
  yourItem: "Il tuo articolo",
  reviewed: "Recensito",
  ratingLegend: "La tua valutazione",
  ratingPrompt: "Tocca una stella per valutare",
  ratingWords: ["Scarso", "Mediocre", "Discreto", "Buono", "Eccellente"],
  starLabel: { one: "{count} stella, {word}", other: "{count} stelle, {word}" },
  headlineLabel: "Titolo",
  optional: "(facoltativo)",
  bodyLabel: "La tua recensione",
  bodyPlaceholder: "Descrivi la tua esperienza con parole tue.",
  mediaLabelPhotosVideo: "Foto o video",
  mediaLabelPhotos: "Foto",
  dropPhotosVideo: "Trascina qui foto o un video",
  dropPhotos: "Trascina qui le foto",
  chooseFiles: "Scegli file",
  photosHint: {
    one: "Fino a {count} foto (JPEG, PNG o WebP, max {size} per foto)",
    other: "Fino a {count} foto (JPEG, PNG o WebP, max {size} per foto)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM o MOV, fino a {size})",
    other: "{count} video (MP4, WebM o MOV, fino a {size})",
  },
  mediaHintBoth: "{photos} e {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "File selezionati",
  displayNameLabel: "Nome visualizzato",
  displayNameHint: "Viene mostrato con la tua recensione.",
  rewardTitle: "Informazioni sul nostro premio di ringraziamento",
  rewardNeedsMedia: "Per ricevere il premio, aggiungi una foto o un video alla tua recensione.",
  filesOnly: "Aggiungi file senza modificare la mia recensione",
  attachFiles: "Aggiungi file",
  submit: "Invia recensione",
  noscript: "Attiva JavaScript per inviare la tua recensione.",
  doneTitle: "Grazie per la tua recensione",
  doneBody: "La tua recensione su {product} è stata inviata.",
  uploadsLabel: "Caricamento di foto e video",
  rewardSent:
    "Il premio di ringraziamento viene inviato dopo che la tua recensione ha superato i nostri controlli standard.",
  rewardMediaMissing:
    "Il premio richiede una foto o un video, ma a questa recensione non ne è stato aggiunto nessuno.",
  nextItem: "Recensisci l'articolo successivo: {title}",
  allDone: "Hai recensito tutti gli articoli di questo ordine.",
  client: {
    submitErrors: {
      "400":
        "Controlla la tua recensione: scegli una valutazione e rispetta il limite di ogni campo.",
      "401": "Questo link per la recensione non è valido. Apri di nuovo il link nella tua email.",
      "404": "Questo ordine non può più essere recensito.",
      "410": "Questo link per la recensione è scaduto.",
      "429": "Hai inviato questa recensione più volte oggi. Riprova domani.",
      "0": "Non abbiamo potuto confermare l’invio della recensione. Nessun file è stato inviato. Copia la bozza prima di lasciare questa pagina.",
      other: "Impossibile inviare la tua recensione. Riprova.",
    },
    uploadErrors: {
      "400": "Impossibile leggere questo file.",
      "402": "Questo negozio non accetta video.",
      "409": "Non è più possibile aggiungere foto o video a questa recensione.",
      "413": "Questo file è troppo grande.",
      "415": "Questo tipo di file non è supportato.",
      "429": "Troppi caricamenti in questo momento. Attendi un minuto.",
      "0": "Il caricamento si è interrotto. Controlla la connessione.",
      other: "Impossibile aggiungere questo file.",
    },
    chooseRating: "Scegli una valutazione in stelle.",
    writeBody: "Scrivi qualche parola su questo articolo.",
    sending: "Invio della recensione…",
    writing: {
      show: "Mostra uno spunto",
      skip: "Salta lo spunto",
      feature: "Cosa hai notato sul funzionamento del prodotto?",
      duration: "Per quanto tempo o con quale frequenza lo hai usato?",
      durationTerms: ["minut", " ore", " ora", "giorn", "settiman", "mese", "mesi", "ann"],
    },
    tryAgain: "Riprova",
    checkReceipt: "Verifica lo stato della recensione",
    pendingReceipt:
      "Non possiamo ancora confermare la ricezione della recensione. Riprova più tardi.",
    recovered: "Questo controllo non carica file né ne conferma lo stato.",
    waiting: "In attesa…",
    uploading: "Caricamento…",
    added: "Aggiunto",
    stillSent: "La tua recensione è stata comunque inviata.",
    removeFile: "Rimuovi {name}",
    photosOnly: "Questo negozio accetta solo foto.",
    unsupportedType: "{name}: questo tipo di file non è supportato.",
    tooLarge: "{name} supera {size}.",
    limitPhotos: {
      one: "Puoi aggiungere fino a {count} foto.",
      other: "Puoi aggiungere fino a {count} foto.",
    },
    limitVideos: {
      one: "Puoi aggiungere fino a {count} video.",
      other: "Puoi aggiungere fino a {count} video.",
    },
  },
  unsubscribe: {
    confirmTitle: "Vuoi annullare l'iscrizione alle richieste di recensione?",
    confirmBody:
      "Non riceverai più email da questo negozio che ti chiedono di recensire i tuoi ordini.",
    doneTitle: "Iscrizione annullata",
    doneBody: "Non riceverai più email di richiesta recensione da questo negozio.",
    invalidTitle: "Questo link non funziona",
    invalidBody:
      "Il link per annullare l'iscrizione non è valido o è scaduto. Apri l'email più recente e riprova.",
    button: "Annulla iscrizione",
  },
};

const EMAIL_IT: EmailStrings = {
  subject: "Com'è andato il tuo ordine da {{storeName}}?",
  reminderSubject: "Un breve promemoria: condividi la tua recensione con {{storeName}}",
  lastReminderSubject: "Ultimo promemoria: com'è andato il tuo ordine da {{storeName}}?",
  heading: "Com'è andata?",
  intro: "Condividi la tua opinione sincera sul tuo ordine recente.",
  cta: "Scrivi una recensione",
  tapStar: "Tocca una stella per iniziare la tua recensione.",
  reviewItem: "Recensisci questo articolo",
  rewardTitle: "Informazioni sul nostro premio di ringraziamento",
  receivingBecause: "Ricevi questa email perché hai effettuato un ordine su {store}.",
  unsubscribe: "Annulla iscrizione",
  postalMissing: "Indirizzo postale non impostato",
  fallbackStore: "il nostro negozio",
  fallbackProduct: "il tuo ordine",
  starTitle: "{rating} su 5",
};

const FORM_SV: FormStrings = {
  shop: "Butik",
  help: "Hjälp",
  answers: FORM_ANSWERS_SV,
  pageTitleWithStore: "Recensera din beställning från {store}",
  pageTitle: "Recensera din beställning",
  logoAlt: "Butikens logotyp",
  brandFallback: "Din recension",
  previewLabel: "Förhandsvisning:",
  previewBanner: "det går inte att skicka in",
  heading: "Vad tyckte du om din beställning?",
  lede: "Dela med dig av din ärliga upplevelse och hjälp andra kunder.",
  chooseItem: "Välj en produkt att recensera",
  yourItem: "Din produkt",
  reviewed: "Recenserad",
  ratingLegend: "Ditt betyg",
  ratingPrompt: "Tryck på en stjärna för att betygsätta",
  ratingWords: ["Dålig", "Mindre bra", "Okej", "Bra", "Utmärkt"],
  starLabel: { one: "{count} stjärna, {word}", other: "{count} stjärnor, {word}" },
  headlineLabel: "Rubrik",
  optional: "(valfritt)",
  bodyLabel: "Din recension",
  bodyPlaceholder: "Beskriv din upplevelse med egna ord.",
  mediaLabelPhotosVideo: "Foton eller video",
  mediaLabelPhotos: "Foton",
  dropPhotosVideo: "Dra foton eller en video hit",
  dropPhotos: "Dra foton hit",
  chooseFiles: "Välj filer",
  photosHint: {
    one: "Upp till {count} foto (JPEG, PNG eller WebP, max {size} per fil)",
    other: "Upp till {count} foton (JPEG, PNG eller WebP, max {size} per fil)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM eller MOV, max {size})",
    other: "{count} videor (MP4, WebM eller MOV, max {size})",
  },
  mediaHintBoth: "{photos} och {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Valda filer",
  displayNameLabel: "Visningsnamn",
  displayNameHint: "Visas tillsammans med din recension.",
  rewardTitle: "Om vår belöning som tack",
  rewardNeedsMedia:
    "För att få belöningen behöver du lägga till ett foto eller en video i din recension.",
  filesOnly: "Lägg till filer utan att ändra min recension",
  attachFiles: "Lägg till filer",
  submit: "Skicka recension",
  noscript: "Aktivera JavaScript för att skicka din recension.",
  doneTitle: "Tack för din recension",
  doneBody: "Din recension av {product} har skickats.",
  uploadsLabel: "Uppladdning av foton och video",
  rewardSent:
    "Din belöning som tack skickas när din recension har gått igenom våra standardkontroller.",
  rewardMediaMissing:
    "Belöningen kräver ett foto eller en video, och inget har lagts till i den här recensionen.",
  nextItem: "Recensera nästa produkt: {title}",
  allDone: "Du har recenserat alla produkter i den här beställningen.",
  client: {
    submitErrors: {
      "400":
        "Kontrollera din recension: välj ett betyg och se till att varje fält håller sig inom gränsen.",
      "401": "Länken till recensionen är inte giltig. Öppna länken i ditt mejl igen.",
      "404": "Den här beställningen kan inte längre recenseras.",
      "410": "Länken till recensionen har gått ut.",
      "429": "Du har skickat den här recensionen flera gånger i dag. Försök igen i morgon.",
      "0": "Vi kunde inte bekräfta att ditt omdöme kom fram. Inga filer skickades. Kopiera utkastet innan du lämnar sidan.",
      other: "Vi kunde inte skicka din recension. Försök igen.",
    },
    uploadErrors: {
      "400": "Filen kunde inte läsas.",
      "402": "Den här butiken tar inte emot videor.",
      "409": "Det går inte längre att lägga till foton eller videor i den här recensionen.",
      "413": "Filen är för stor.",
      "415": "Filtypen stöds inte.",
      "429": "För många uppladdningar just nu. Vänta en minut.",
      "0": "Uppladdningen avbröts. Kontrollera din anslutning.",
      other: "Filen kunde inte läggas till.",
    },
    chooseRating: "Välj ett betyg med stjärnorna.",
    writeBody: "Skriv några ord om produkten.",
    sending: "Skickar din recension…",
    writing: {
      show: "Visa ett skrivtips",
      skip: "Hoppa över tipset",
      feature: "Vad lade du märke till när du använde produkten?",
      duration: "Hur länge eller hur ofta använde du den?",
      durationTerms: ["minut", "timm", "dag", "veck", "månad", "år"],
    },
    tryAgain: "Försök igen",
    checkReceipt: "Kontrollera omdömets status",
    pendingReceipt: "Vi kan inte bekräfta ditt omdöme än. Kontrollera igen senare.",
    recovered: "Kontrollen laddar inte upp filer och bekräftar inte deras status.",
    waiting: "Väntar…",
    uploading: "Laddar upp…",
    added: "Tillagd",
    stillSent: "Din recension skickades ändå.",
    removeFile: "Ta bort {name}",
    photosOnly: "Den här butiken tar bara emot foton.",
    unsupportedType: "{name}: filtypen stöds inte.",
    tooLarge: "{name} är större än {size}.",
    limitPhotos: {
      one: "Du kan lägga till upp till {count} foto.",
      other: "Du kan lägga till upp till {count} foton.",
    },
    limitVideos: {
      one: "Du kan lägga till upp till {count} video.",
      other: "Du kan lägga till upp till {count} videor.",
    },
  },
  unsubscribe: {
    confirmTitle: "Avsluta prenumerationen på recensionsförfrågningar?",
    confirmBody:
      "Du får inte längre mejl där vi ber dig recensera dina beställningar från den här butiken.",
    doneTitle: "Du har avslutat prenumerationen",
    doneBody: "Du får inga fler mejl med recensionsförfrågningar från den här butiken.",
    invalidTitle: "Länken fungerar inte",
    invalidBody:
      "Länken för att avsluta prenumerationen är ogiltig eller har gått ut. Öppna det senaste mejlet och försök igen.",
    button: "Avsluta prenumeration",
  },
};

const EMAIL_SV: EmailStrings = {
  subject: "Vad tyckte du om din beställning från {{storeName}}?",
  reminderSubject: "En kort påminnelse: dela din recension med {{storeName}}",
  lastReminderSubject: "Sista påminnelsen: vad tyckte du om din beställning från {{storeName}}?",
  heading: "Hur gjorde vi ifrån oss?",
  intro: "Dela din ärliga åsikt om din senaste beställning.",
  cta: "Skriv en recension",
  tapStar: "Tryck på en stjärna för att börja skriva din recension.",
  reviewItem: "Recensera produkten",
  rewardTitle: "Om vår belöning som tack",
  receivingBecause: "Du får det här mejlet eftersom du har beställt från {store}.",
  unsubscribe: "Avsluta prenumeration",
  postalMissing: "Postadress saknas",
  fallbackStore: "vår butik",
  fallbackProduct: "din beställning",
  starTitle: "{rating} av 5",
};

const FORM_DA: FormStrings = {
  shop: "Butik",
  help: "Hjælp",
  answers: FORM_ANSWERS_DA,
  pageTitleWithStore: "Anmeld din ordre fra {store}",
  pageTitle: "Anmeld din ordre",
  logoAlt: "Butikkens logo",
  brandFallback: "Din anmeldelse",
  previewLabel: "Forhåndsvisning:",
  previewBanner: "indsendelse er slået fra",
  heading: "Hvad syntes du om din ordre?",
  lede: "Del din ærlige oplevelse og hjælp andre kunder.",
  chooseItem: "Vælg en vare, du vil anmelde",
  yourItem: "Din vare",
  reviewed: "Anmeldt",
  ratingLegend: "Din bedømmelse",
  ratingPrompt: "Tryk på en stjerne for at bedømme",
  ratingWords: ["Dårlig", "Mindre god", "OK", "God", "Fremragende"],
  starLabel: { one: "{count} stjerne, {word}", other: "{count} stjerner, {word}" },
  headlineLabel: "Overskrift",
  optional: "(valgfrit)",
  bodyLabel: "Din anmeldelse",
  bodyPlaceholder: "Beskriv din oplevelse med dine egne ord.",
  mediaLabelPhotosVideo: "Billeder eller video",
  mediaLabelPhotos: "Billeder",
  dropPhotosVideo: "Træk billeder eller en video hertil",
  dropPhotos: "Træk billeder hertil",
  chooseFiles: "Vælg filer",
  photosHint: {
    one: "Op til {count} billede (JPEG, PNG eller WebP, maks. {size} pr. fil)",
    other: "Op til {count} billeder (JPEG, PNG eller WebP, maks. {size} pr. fil)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM eller MOV, maks. {size})",
    other: "{count} videoer (MP4, WebM eller MOV, maks. {size})",
  },
  mediaHintBoth: "{photos} og {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Valgte filer",
  displayNameLabel: "Visningsnavn",
  displayNameHint: "Vises sammen med din anmeldelse.",
  rewardTitle: "Om vores belønning som tak",
  rewardNeedsMedia:
    "For at få belønningen skal du tilføje et billede eller en video til din anmeldelse.",
  filesOnly: "Tilføj filer uden at ændre min anmeldelse",
  attachFiles: "Tilføj filer",
  submit: "Send anmeldelse",
  noscript: "Slå JavaScript til for at sende din anmeldelse.",
  doneTitle: "Tak for din anmeldelse",
  doneBody: "Din anmeldelse af {product} er sendt.",
  uploadsLabel: "Upload af billeder og video",
  rewardSent:
    "Din belønning som tak bliver sendt, når din anmeldelse har bestået vores standardkontrol.",
  rewardMediaMissing:
    "Belønningen kræver et billede eller en video, og der blev ikke tilføjet nogen til denne anmeldelse.",
  nextItem: "Anmeld den næste vare: {title}",
  allDone: "Du har anmeldt alle varer i denne ordre.",
  client: {
    submitErrors: {
      "400": "Tjek din anmeldelse: vælg en bedømmelse, og hold hvert felt inden for grænsen.",
      "401": "Dette anmeldelseslink er ikke gyldigt. Åbn linket i din e-mail igen.",
      "404": "Denne ordre kan ikke længere anmeldes.",
      "410": "Dette anmeldelseslink er udløbet.",
      "429": "Du har sendt denne anmeldelse flere gange i dag. Prøv igen i morgen.",
      "0": "Vi kunne ikke bekræfte, at din anmeldelse nåede frem. Ingen filer blev sendt. Kopiér din kladde, før du forlader siden.",
      other: "Vi kunne ikke sende din anmeldelse. Prøv igen.",
    },
    uploadErrors: {
      "400": "Filen kunne ikke læses.",
      "402": "Denne butik modtager ikke videoer.",
      "409": "Der kan ikke længere tilføjes billeder eller videoer til denne anmeldelse.",
      "413": "Filen er for stor.",
      "415": "Filtypen understøttes ikke.",
      "429": "For mange uploads lige nu. Vent et minut.",
      "0": "Uploaden stoppede. Tjek din internetforbindelse.",
      other: "Filen kunne ikke tilføjes.",
    },
    chooseRating: "Vælg et antal stjerner.",
    writeBody: "Skriv et par ord om varen.",
    sending: "Sender din anmeldelse…",
    writing: {
      show: "Vis et skrivetip",
      skip: "Spring tippet over",
      feature: "Hvad lagde du mærke til ved produktets funktion?",
      duration: "Hvor længe eller hvor ofte brugte du det?",
      durationTerms: ["minut", "time", "dag", "uge", "måned", "år"],
    },
    tryAgain: "Prøv igen",
    checkReceipt: "Tjek anmeldelsens status",
    pendingReceipt: "Vi kan endnu ikke bekræfte din anmeldelse. Tjek igen senere.",
    recovered: "Dette tjek uploader ikke filer og bekræfter ikke deres status.",
    waiting: "Venter…",
    uploading: "Uploader…",
    added: "Tilføjet",
    stillSent: "Din anmeldelse blev dog sendt.",
    removeFile: "Fjern {name}",
    photosOnly: "Denne butik modtager kun billeder.",
    unsupportedType: "{name}: filtypen understøttes ikke.",
    tooLarge: "{name} er større end {size}.",
    limitPhotos: {
      one: "Du kan tilføje op til {count} billede.",
      other: "Du kan tilføje op til {count} billeder.",
    },
    limitVideos: {
      one: "Du kan tilføje op til {count} video.",
      other: "Du kan tilføje op til {count} videoer.",
    },
  },
  unsubscribe: {
    confirmTitle: "Vil du afmelde anmodninger om anmeldelser?",
    confirmBody:
      "Du vil ikke længere få e-mails, hvor vi beder dig anmelde dine ordrer fra denne butik.",
    doneTitle: "Du er afmeldt",
    doneBody: "Du får ikke flere e-mails med anmodninger om anmeldelser fra denne butik.",
    invalidTitle: "Dette link virker ikke",
    invalidBody: "Afmeldingslinket er ugyldigt eller udløbet. Åbn den nyeste e-mail, og prøv igen.",
    button: "Afmeld",
  },
};

const EMAIL_DA: EmailStrings = {
  subject: "Hvad syntes du om din ordre fra {{storeName}}?",
  reminderSubject: "En lille påmindelse: del din anmeldelse med {{storeName}}",
  lastReminderSubject: "Sidste påmindelse: hvad syntes du om din ordre fra {{storeName}}?",
  heading: "Hvordan klarede vi os?",
  intro: "Del din ærlige mening om din seneste ordre.",
  cta: "Skriv en anmeldelse",
  tapStar: "Tryk på en stjerne for at komme i gang med din anmeldelse.",
  reviewItem: "Anmeld denne vare",
  rewardTitle: "Om vores belønning som tak",
  receivingBecause: "Du modtager denne e-mail, fordi du har bestilt hos {store}.",
  unsubscribe: "Afmeld",
  postalMissing: "Postadresse mangler",
  fallbackStore: "vores butik",
  fallbackProduct: "din ordre",
  starTitle: "{rating} ud af 5",
};

const FORM_NO: FormStrings = {
  shop: "Butikk",
  help: "Hjelp",
  answers: FORM_ANSWERS_NO,
  pageTitleWithStore: "Vurder bestillingen din fra {store}",
  pageTitle: "Vurder bestillingen din",
  logoAlt: "Butikkens logo",
  brandFallback: "Din omtale",
  previewLabel: "Forhåndsvisning:",
  previewBanner: "innsending er slått av",
  heading: "Hva syntes du om bestillingen?",
  lede: "Del din ærlige erfaring og hjelp andre kunder.",
  chooseItem: "Velg en vare du vil vurdere",
  yourItem: "Varen din",
  reviewed: "Vurdert",
  ratingLegend: "Din vurdering",
  ratingPrompt: "Trykk på en stjerne for å gi karakter",
  ratingWords: ["Dårlig", "Mindre bra", "Ok", "Bra", "Utmerket"],
  starLabel: { one: "{count} stjerne, {word}", other: "{count} stjerner, {word}" },
  headlineLabel: "Overskrift",
  optional: "(valgfritt)",
  bodyLabel: "Din omtale",
  bodyPlaceholder: "Beskriv opplevelsen med egne ord.",
  mediaLabelPhotosVideo: "Bilder eller video",
  mediaLabelPhotos: "Bilder",
  dropPhotosVideo: "Dra bilder eller en video hit",
  dropPhotos: "Dra bilder hit",
  chooseFiles: "Velg filer",
  photosHint: {
    one: "Opptil {count} bilde (JPEG, PNG eller WebP, maks. {size} per fil)",
    other: "Opptil {count} bilder (JPEG, PNG eller WebP, maks. {size} per fil)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM eller MOV, maks. {size})",
    other: "{count} videoer (MP4, WebM eller MOV, maks. {size})",
  },
  mediaHintBoth: "{photos} og {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Valgte filer",
  displayNameLabel: "Visningsnavn",
  displayNameHint: "Vises sammen med omtalen din.",
  rewardTitle: "Om belønningen vår som takk",
  rewardNeedsMedia: "For å få belønningen må du legge til et bilde eller en video i omtalen din.",
  filesOnly: "Legg til filer uten å endre omtalen min",
  attachFiles: "Legg til filer",
  submit: "Send omtale",
  noscript: "Slå på JavaScript for å sende omtalen din.",
  doneTitle: "Takk for omtalen din",
  doneBody: "Omtalen din av {product} er sendt.",
  uploadsLabel: "Opplasting av bilder og video",
  rewardSent:
    "Belønningen din som takk sendes når omtalen din har bestått standardkontrollene våre.",
  rewardMediaMissing:
    "Belønningen krever et bilde eller en video, og det ble ikke lagt til noe i denne omtalen.",
  nextItem: "Vurder neste vare: {title}",
  allDone: "Du har vurdert alle varene i denne bestillingen.",
  client: {
    submitErrors: {
      "400": "Sjekk omtalen din: velg en vurdering, og hold hvert felt innenfor grensen.",
      "401": "Lenken til omtalen er ikke gyldig. Åpne lenken i e-posten på nytt.",
      "404": "Denne bestillingen kan ikke lenger vurderes.",
      "410": "Lenken til omtalen har utløpt.",
      "429": "Du har sendt denne omtalen flere ganger i dag. Prøv igjen i morgen.",
      "0": "Vi kunne ikke bekrefte at omtalen kom frem. Ingen filer ble sendt. Kopier utkastet før du forlater siden.",
      other: "Vi kunne ikke sende omtalen din. Prøv igjen.",
    },
    uploadErrors: {
      "400": "Filen kunne ikke leses.",
      "402": "Denne butikken tar ikke imot videoer.",
      "409": "Du kan ikke lenger legge til bilder eller videoer i denne omtalen.",
      "413": "Filen er for stor.",
      "415": "Filtypen støttes ikke.",
      "429": "For mange opplastinger akkurat nå. Vent et minutt.",
      "0": "Opplastingen stoppet. Sjekk tilkoblingen.",
      other: "Filen kunne ikke legges til.",
    },
    chooseRating: "Velg antall stjerner.",
    writeBody: "Skriv noen ord om varen.",
    sending: "Sender omtalen din…",
    writing: {
      show: "Vis et skrivetips",
      skip: "Hopp over tipset",
      feature: "Hva la du merke til da du brukte produktet?",
      duration: "Hvor lenge eller hvor ofte brukte du det?",
      durationTerms: ["minutt", "time", "dag", "uke", "måned", "år"],
    },
    tryAgain: "Prøv igjen",
    checkReceipt: "Sjekk status for omtalen",
    pendingReceipt: "Vi kan ikke bekrefte omtalen ennå. Sjekk igjen senere.",
    recovered: "Denne sjekken laster ikke opp filer eller bekrefter statusen deres.",
    waiting: "Venter…",
    uploading: "Laster opp…",
    added: "Lagt til",
    stillSent: "Omtalen din ble likevel sendt.",
    removeFile: "Fjern {name}",
    photosOnly: "Denne butikken tar bare imot bilder.",
    unsupportedType: "{name}: filtypen støttes ikke.",
    tooLarge: "{name} er større enn {size}.",
    limitPhotos: {
      one: "Du kan legge til opptil {count} bilde.",
      other: "Du kan legge til opptil {count} bilder.",
    },
    limitVideos: {
      one: "Du kan legge til opptil {count} video.",
      other: "Du kan legge til opptil {count} videoer.",
    },
  },
  unsubscribe: {
    confirmTitle: "Vil du melde deg av forespørsler om omtaler?",
    confirmBody:
      "Du vil ikke lenger få e-poster der vi ber deg vurdere bestillingene dine fra denne butikken.",
    doneTitle: "Du er meldt av",
    doneBody: "Du får ikke flere e-poster med forespørsler om omtaler fra denne butikken.",
    invalidTitle: "Denne lenken fungerer ikke",
    invalidBody:
      "Avmeldingslenken er ugyldig eller har utløpt. Åpne den nyeste e-posten og prøv igjen.",
    button: "Meld av",
  },
};

const EMAIL_NO: EmailStrings = {
  subject: "Hva syntes du om bestillingen fra {{storeName}}?",
  reminderSubject: "En liten påminnelse: del omtalen din med {{storeName}}",
  lastReminderSubject: "Siste påminnelse: hva syntes du om bestillingen fra {{storeName}}?",
  heading: "Hvordan gjorde vi det?",
  intro: "Del din ærlige mening om den siste bestillingen din.",
  cta: "Skriv en omtale",
  tapStar: "Trykk på en stjerne for å begynne på omtalen din.",
  reviewItem: "Vurder denne varen",
  rewardTitle: "Om belønningen vår som takk",
  receivingBecause: "Du får denne e-posten fordi du har bestilt fra {store}.",
  unsubscribe: "Meld av",
  postalMissing: "Postadresse mangler",
  fallbackStore: "butikken vår",
  fallbackProduct: "bestillingen din",
  starTitle: "{rating} av 5",
};

const FORM_JA: FormStrings = {
  shop: "ショップ",
  help: "ヘルプ",
  answers: FORM_ANSWERS_JA,
  pageTitleWithStore: "{store}でのご注文をレビュー",
  pageTitle: "ご注文のレビュー",
  logoAlt: "ストアのロゴ",
  brandFallback: "お客様レビュー",
  previewLabel: "プレビュー：",
  previewBanner: "投稿は無効になっています",
  heading: "ご注文の商品はいかがでしたか？",
  lede: "ほかのお客様の参考になるよう、率直なご感想をお聞かせください。",
  chooseItem: "レビューする商品を選んでください",
  yourItem: "ご購入の商品",
  reviewed: "レビュー済み",
  ratingLegend: "評価",
  ratingPrompt: "星をタップして評価してください",
  ratingWords: ["悪い", "やや悪い", "普通", "良い", "とても良い"],
  starLabel: { other: "星{count}つ、{word}" },
  headlineLabel: "タイトル",
  optional: "（任意）",
  bodyLabel: "レビュー内容",
  bodyPlaceholder: "ご自身の言葉で使用感をお書きください。",
  mediaLabelPhotosVideo: "写真または動画",
  mediaLabelPhotos: "写真",
  dropPhotosVideo: "写真または動画をここにドラッグ",
  dropPhotos: "写真をここにドラッグ",
  chooseFiles: "ファイルを選択",
  photosHint: { other: "写真は{count}枚まで（JPEG、PNG、WebP、各{size}まで）" },
  videosHint: { other: "動画は{count}本まで（MP4、WebM、MOV、{size}まで）" },
  mediaHintBoth: "{photos}、{videos}。",
  mediaHintPhotos: "{photos}。",
  selectedFilesLabel: "選択したファイル",
  displayNameLabel: "表示名",
  displayNameHint: "レビューと一緒に表示されます。",
  rewardTitle: "お礼の特典について",
  rewardNeedsMedia: "特典を受け取るには、レビューに写真または動画を追加してください。",
  filesOnly: "レビューを変更せずにファイルを追加する",
  attachFiles: "ファイルを追加",
  submit: "レビューを送信",
  noscript: "レビューを送信するには、JavaScriptを有効にしてください。",
  doneTitle: "レビューありがとうございました",
  doneBody: "{product}のレビューを送信しました。",
  uploadsLabel: "写真・動画のアップロード",
  rewardSent: "お礼の特典は、レビューが当店の通常の確認を通過した後にお送りします。",
  rewardMediaMissing: "特典には写真または動画が必要ですが、このレビューには追加されていません。",
  nextItem: "次の商品をレビュー：{title}",
  allDone: "このご注文のすべての商品のレビューが完了しました。",
  client: {
    submitErrors: {
      "400": "レビュー内容をご確認ください。評価を選び、各項目を上限内で入力してください。",
      "401": "このレビューリンクは無効です。メールのリンクをもう一度開いてください。",
      "404": "このご注文はレビューできなくなりました。",
      "410": "このレビューリンクの有効期限が切れています。",
      "429": "本日このレビューは何度も送信されています。明日もう一度お試しください。",
      "0": "レビューの送信を確認できませんでした。ファイルは送信されていません。このページを離れる前に下書きをコピーしてください。",
      other: "レビューを送信できませんでした。もう一度お試しください。",
    },
    uploadErrors: {
      "400": "このファイルを読み込めませんでした。",
      "402": "このストアでは動画を受け付けていません。",
      "409": "このレビューには写真や動画を追加できなくなりました。",
      "413": "ファイルサイズが大きすぎます。",
      "415": "このファイル形式には対応していません。",
      "429": "アップロードが多すぎます。1分ほどお待ちください。",
      "0": "アップロードが中断されました。通信環境を確認してください。",
      other: "このファイルを追加できませんでした。",
    },
    chooseRating: "星評価を選んでください。",
    writeBody: "この商品について簡単にご感想をお書きください。",
    sending: "レビューを送信中…",
    writing: {
      show: "書くヒントを見る",
      skip: "ヒントをスキップ",
      feature: "商品の使い心地について、どんな点に気づきましたか？",
      duration: "どのくらいの期間、またはどのくらいの頻度で使いましたか？",
      durationTerms: ["分間", "時間", "日", "週", "か月", "ヶ月", "年", "毎"],
    },
    tryAgain: "もう一度試す",
    checkReceipt: "レビューの送信状況を確認",
    pendingReceipt: "レビューの受信をまだ確認できません。後でもう一度ご確認ください。",
    recovered: "この確認では、ファイルのアップロードや送信状況の確認は行いません。",
    waiting: "待機中…",
    uploading: "アップロード中…",
    added: "追加済み",
    stillSent: "なお、レビュー自体は送信されました。",
    removeFile: "{name}を削除",
    photosOnly: "このストアでは写真のみ受け付けています。",
    unsupportedType: "{name}：このファイル形式には対応していません。",
    tooLarge: "{name}は{size}を超えています。",
    limitPhotos: { other: "写真は{count}枚まで追加できます。" },
    limitVideos: { other: "動画は{count}本まで追加できます。" },
  },
  unsubscribe: {
    confirmTitle: "レビュー依頼メールの配信を停止しますか？",
    confirmBody: "このストアから、ご注文のレビューをお願いするメールが届かなくなります。",
    doneTitle: "配信を停止しました",
    doneBody: "今後、このストアからレビュー依頼メールは送信されません。",
    invalidTitle: "このリンクは使用できません",
    invalidBody:
      "配信停止リンクが無効か、有効期限が切れています。最新のメールを開いて、もう一度お試しください。",
    button: "配信を停止する",
  },
};

const EMAIL_JA: EmailStrings = {
  subject: "{{storeName}}でのご注文はいかがでしたか？",
  reminderSubject: "【リマインド】{{storeName}}へレビューをお寄せください",
  lastReminderSubject: "【最終のご案内】{{storeName}}でのご注文はいかがでしたか？",
  heading: "お買い物はいかがでしたか？",
  intro: "先日のご注文について、率直なご感想をお聞かせください。",
  cta: "レビューを書く",
  tapStar: "星をタップしてレビューを始めてください。",
  reviewItem: "この商品をレビューする",
  rewardTitle: "お礼の特典について",
  receivingBecause: "このメールは、{store}でご注文いただいたお客様にお送りしています。",
  unsubscribe: "配信停止",
  postalMissing: "所在地が設定されていません",
  fallbackStore: "当店",
  fallbackProduct: "ご注文の商品",
  starTitle: "5段階中{rating}",
};

const FORM_KO: FormStrings = {
  shop: "스토어",
  help: "도움말",
  answers: FORM_ANSWERS_KO,
  pageTitleWithStore: "{store} 주문 상품 리뷰",
  pageTitle: "주문 상품 리뷰",
  logoAlt: "스토어 로고",
  brandFallback: "리뷰 작성",
  previewLabel: "미리보기:",
  previewBanner: "리뷰 제출이 꺼져 있어요",
  heading: "주문하신 상품은 어떠셨나요?",
  lede: "다른 고객분들께 도움이 되도록 솔직한 경험을 들려주세요.",
  chooseItem: "리뷰할 상품을 선택해 주세요",
  yourItem: "주문 상품",
  reviewed: "리뷰 완료",
  ratingLegend: "별점",
  ratingPrompt: "별을 눌러 평가해 주세요",
  ratingWords: ["별로예요", "그저 그래요", "보통이에요", "좋아요", "아주 좋아요"],
  starLabel: { other: "별 {count}개, {word}" },
  headlineLabel: "제목",
  optional: "(선택)",
  bodyLabel: "리뷰 내용",
  bodyPlaceholder: "직접 사용한 경험을 자유롭게 적어 주세요.",
  mediaLabelPhotosVideo: "사진 또는 동영상",
  mediaLabelPhotos: "사진",
  dropPhotosVideo: "사진이나 동영상을 여기로 끌어다 놓으세요",
  dropPhotos: "사진을 여기로 끌어다 놓으세요",
  chooseFiles: "파일 선택",
  photosHint: { other: "사진 최대 {count}장 (JPEG, PNG, WebP, 장당 {size})" },
  videosHint: { other: "동영상 최대 {count}개 (MP4, WebM, MOV, 최대 {size})" },
  mediaHintBoth: "{photos}, {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "선택한 파일",
  displayNameLabel: "표시 이름",
  displayNameHint: "리뷰와 함께 표시돼요.",
  rewardTitle: "감사 혜택 안내",
  rewardNeedsMedia: "혜택을 받으려면 리뷰에 사진이나 동영상을 추가해 주세요.",
  filesOnly: "리뷰를 변경하지 않고 파일 추가",
  attachFiles: "파일 추가",
  submit: "리뷰 등록",
  noscript: "리뷰를 보내려면 JavaScript를 켜 주세요.",
  doneTitle: "리뷰를 남겨 주셔서 감사합니다",
  doneBody: "{product} 리뷰가 전송되었어요.",
  uploadsLabel: "사진 및 동영상 업로드",
  rewardSent: "감사 혜택은 리뷰가 저희의 기본 검수를 통과한 후에 지급돼요.",
  rewardMediaMissing: "혜택에는 사진이나 동영상이 필요하지만, 이 리뷰에는 추가되지 않았어요.",
  nextItem: "다음 상품 리뷰하기: {title}",
  allDone: "이 주문의 모든 상품을 리뷰하셨어요.",
  client: {
    submitErrors: {
      "400": "리뷰를 확인해 주세요. 별점을 선택하고 각 항목은 제한 범위 안에서 입력해 주세요.",
      "401": "유효하지 않은 리뷰 링크예요. 이메일의 링크를 다시 열어 주세요.",
      "404": "이 주문은 더 이상 리뷰할 수 없어요.",
      "410": "리뷰 링크가 만료되었어요.",
      "429": "오늘 이 리뷰를 여러 번 보내셨어요. 내일 다시 시도해 주세요.",
      "0": "리뷰가 접수됐는지 확인할 수 없어요. 파일은 전송되지 않았어요. 이 페이지를 떠나기 전에 초안을 복사해 주세요.",
      other: "리뷰를 보내지 못했어요. 다시 시도해 주세요.",
    },
    uploadErrors: {
      "400": "이 파일을 읽을 수 없어요.",
      "402": "이 스토어는 동영상을 받지 않아요.",
      "409": "이 리뷰에는 더 이상 사진이나 동영상을 추가할 수 없어요.",
      "413": "파일 용량이 너무 커요.",
      "415": "지원하지 않는 파일 형식이에요.",
      "429": "지금은 업로드가 너무 많아요. 1분 정도 기다려 주세요.",
      "0": "업로드가 중단되었어요. 인터넷 연결을 확인해 주세요.",
      other: "이 파일을 추가하지 못했어요.",
    },
    chooseRating: "별점을 선택해 주세요.",
    writeBody: "이 상품에 대한 후기를 간단히 적어 주세요.",
    sending: "리뷰를 보내는 중…",
    writing: {
      show: "작성 힌트 보기",
      skip: "힌트 건너뛰기",
      feature: "제품을 사용하면서 어떤 점을 알게 되었나요?",
      duration: "얼마나 오래 또는 얼마나 자주 사용했나요?",
      durationTerms: ["분간", "시간", "일간", "매일", "하루", "주일", "개월", "년"],
    },
    tryAgain: "다시 시도",
    checkReceipt: "리뷰 접수 상태 확인",
    pendingReceipt: "아직 리뷰 접수 여부를 확인할 수 없어요. 나중에 다시 확인해 주세요.",
    recovered: "이 확인 절차에서는 파일을 업로드하거나 파일 상태를 확인하지 않아요.",
    waiting: "대기 중…",
    uploading: "업로드 중…",
    added: "추가됨",
    stillSent: "리뷰는 정상적으로 전송되었어요.",
    removeFile: "{name} 삭제",
    photosOnly: "이 스토어는 사진만 받아요.",
    unsupportedType: "{name}: 지원하지 않는 파일 형식이에요.",
    tooLarge: "{name} 파일이 최대 용량({size})을 초과했어요.",
    limitPhotos: { other: "사진은 최대 {count}장까지 추가할 수 있어요." },
    limitVideos: { other: "동영상은 최대 {count}개까지 추가할 수 있어요." },
  },
  unsubscribe: {
    confirmTitle: "리뷰 요청 메일 수신을 거부할까요?",
    confirmBody: "이 스토어에서 보내는 주문 상품 리뷰 요청 메일을 더 이상 받지 않게 돼요.",
    doneTitle: "수신 거부되었어요",
    doneBody: "이 스토어에서 더 이상 리뷰 요청 메일을 보내지 않아요.",
    invalidTitle: "사용할 수 없는 링크예요",
    invalidBody:
      "수신 거부 링크가 유효하지 않거나 만료되었어요. 가장 최근 메일을 열어 다시 시도해 주세요.",
    button: "수신 거부",
  },
};

const EMAIL_KO: EmailStrings = {
  subject: "{{storeName}}에서 주문하신 상품은 어떠셨나요?",
  reminderSubject: "[리마인드] {{storeName}}에 리뷰를 남겨 주세요",
  lastReminderSubject: "[마지막 안내] {{storeName}}에서 주문하신 상품은 어떠셨나요?",
  heading: "쇼핑은 어떠셨나요?",
  intro: "최근 주문에 대한 솔직한 의견을 들려주세요.",
  cta: "리뷰 쓰기",
  tapStar: "별을 눌러 리뷰를 시작해 주세요.",
  reviewItem: "이 상품 리뷰하기",
  rewardTitle: "감사 혜택 안내",
  receivingBecause: "{store}에서 주문하셔서 이 메일을 받으셨어요.",
  unsubscribe: "수신 거부",
  postalMissing: "주소가 등록되지 않았어요",
  fallbackStore: "저희 스토어",
  fallbackProduct: "주문하신 상품",
  starTitle: "5점 중 {rating}점",
};

const FORM_ZH: FormStrings = {
  shop: "商店",
  help: "帮助",
  answers: FORM_ANSWERS_ZH,
  pageTitleWithStore: "评价您在{store}的订单",
  pageTitle: "评价您的订单",
  logoAlt: "店铺标志",
  brandFallback: "您的评价",
  previewLabel: "预览模式：",
  previewBanner: "提交功能已关闭",
  heading: "这次购物体验如何？",
  lede: "分享您的真实体验，为其他顾客提供参考。",
  chooseItem: "选择要评价的商品",
  yourItem: "已购商品",
  reviewed: "已评价",
  ratingLegend: "您的评分",
  ratingPrompt: "点击星星评分",
  ratingWords: ["非常差", "差", "一般", "好", "非常好"],
  starLabel: { other: "{count}星，{word}" },
  headlineLabel: "标题",
  optional: "（选填）",
  bodyLabel: "评价内容",
  bodyPlaceholder: "请用自己的话描述使用体验。",
  mediaLabelPhotosVideo: "照片或视频",
  mediaLabelPhotos: "照片",
  dropPhotosVideo: "将照片或视频拖到此处",
  dropPhotos: "将照片拖到此处",
  chooseFiles: "选择文件",
  photosHint: { other: "最多{count}张照片（JPEG、PNG或WebP，每张不超过{size}）" },
  videosHint: { other: "最多{count}个视频（MP4、WebM或MOV，不超过{size}）" },
  mediaHintBoth: "{photos}；{videos}。",
  mediaHintPhotos: "{photos}。",
  selectedFilesLabel: "已选文件",
  displayNameLabel: "昵称",
  displayNameHint: "将与您的评价一同显示。",
  rewardTitle: "关于感谢奖励",
  rewardNeedsMedia: "如需获得奖励，请在评价中添加照片或视频。",
  filesOnly: "添加文件，保留原评价",
  attachFiles: "添加文件",
  submit: "提交评价",
  noscript: "请启用JavaScript以提交评价。",
  doneTitle: "感谢您的评价",
  doneBody: "您对{product}的评价已提交。",
  uploadsLabel: "照片和视频上传",
  rewardSent: "您的评价通过我们的常规审核后，我们将发放感谢奖励。",
  rewardMediaMissing: "获得奖励需要照片或视频，但此评价未添加任何照片或视频。",
  nextItem: "评价下一件商品：{title}",
  allDone: "您已评价此订单中的所有商品。",
  client: {
    submitErrors: {
      "400": "请检查您的评价：选择评分，并确保各项内容不超出限制。",
      "401": "此评价链接无效。请重新打开邮件中的链接。",
      "404": "此订单已无法评价。",
      "410": "此评价链接已过期。",
      "429": "您今天已多次提交此评价，请明天再试。",
      "0": "无法确认评价是否提交成功。未发送任何文件。离开此页面前，请复制草稿。",
      other: "评价提交失败，请重试。",
    },
    uploadErrors: {
      "400": "无法读取此文件。",
      "402": "本店不接受视频。",
      "409": "此评价已无法再添加照片或视频。",
      "413": "文件过大。",
      "415": "不支持此文件类型。",
      "429": "当前上传次数过多，请稍等一分钟。",
      "0": "上传已中断，请检查网络连接。",
      other: "无法添加此文件。",
    },
    chooseRating: "请选择星级评分。",
    writeBody: "请简单写几句对此商品的评价。",
    sending: "正在提交评价…",
    writing: {
      show: "查看写作提示",
      skip: "跳过提示",
      feature: "使用这件商品时，您注意到了哪些特点？",
      duration: "您使用了多长时间，或多久使用一次？",
      durationTerms: ["分钟", "小时", "天", "日", "周", "星期", "月", "年", "每天"],
    },
    tryAgain: "重试",
    checkReceipt: "查看评价状态",
    pendingReceipt: "暂时无法确认是否已收到评价。请稍后再查看。",
    recovered: "此操作不会上传文件，也不会确认文件的上传状态。",
    waiting: "请稍候…",
    uploading: "正在上传…",
    added: "已添加",
    stillSent: "您的评价仍已成功提交。",
    removeFile: "移除{name}",
    photosOnly: "本店仅接受照片。",
    unsupportedType: "{name}：不支持此文件类型。",
    tooLarge: "{name}超过了{size}的大小限制。",
    limitPhotos: { other: "最多可添加{count}张照片。" },
    limitVideos: { other: "最多可添加{count}个视频。" },
  },
  unsubscribe: {
    confirmTitle: "要退订评价邀请邮件吗？",
    confirmBody: "您将不再收到本店邀请您评价订单的邮件。",
    doneTitle: "您已成功退订",
    doneBody: "您将不会再收到本店的评价邀请邮件。",
    invalidTitle: "此链接无效",
    invalidBody: "退订链接无效或已过期。请打开最新的邮件后重试。",
    button: "退订",
  },
};

const EMAIL_ZH: EmailStrings = {
  subject: "您在{{storeName}}的订单体验如何？",
  reminderSubject: "温馨提醒：欢迎为{{storeName}}留下评价",
  lastReminderSubject: "最后提醒：您在{{storeName}}的订单体验如何？",
  heading: "我们做得怎么样？",
  intro: "欢迎就您最近的订单分享真实反馈。",
  cta: "撰写评价",
  tapStar: "点击星星开始评价。",
  reviewItem: "评价此商品",
  rewardTitle: "关于感谢奖励",
  receivingBecause: "您收到此邮件，是因为您曾在{store}下单。",
  unsubscribe: "退订",
  postalMissing: "未设置邮寄地址",
  fallbackStore: "本店",
  fallbackProduct: "您的订单",
  starTitle: "{rating}星（满分5星）",
};

const FORM_DE: FormStrings = {
  shop: "Shop",
  help: "Hilfe",
  answers: FORM_ANSWERS_DE,
  pageTitleWithStore: "Bewerten Sie Ihre Bestellung bei {store}",
  pageTitle: "Bewerten Sie Ihre Bestellung",
  logoAlt: "Shop-Logo",
  brandFallback: "Ihre Bewertung",
  previewLabel: "Vorschau:",
  previewBanner: "Das Absenden ist deaktiviert",
  heading: "Wie war Ihre Bestellung?",
  lede: "Teilen Sie Ihre ehrliche Erfahrung und helfen Sie so anderen beim Einkauf.",
  chooseItem: "Wählen Sie einen Artikel zum Bewerten",
  yourItem: "Ihr Artikel",
  reviewed: "Bewertet",
  ratingLegend: "Gesamtbewertung",
  ratingPrompt: "Zum Bewerten auf einen Stern tippen",
  ratingWords: ["Schlecht", "Mäßig", "Okay", "Gut", "Ausgezeichnet"],
  starLabel: { one: "{count} Stern, {word}", other: "{count} Sterne, {word}" },
  headlineLabel: "Überschrift",
  optional: "(optional)",
  bodyLabel: "Ihre Bewertung",
  bodyPlaceholder: "Beschreiben Sie Ihre Erfahrung in eigenen Worten.",
  mediaLabelPhotosVideo: "Fotos oder Video",
  mediaLabelPhotos: "Fotos",
  dropPhotosVideo: "Fotos oder ein Video hierher ziehen",
  dropPhotos: "Fotos hierher ziehen",
  chooseFiles: "Dateien auswählen",
  photosHint: {
    one: "Bis zu {count} Foto (JPEG, PNG oder WebP, max. {size})",
    other: "Bis zu {count} Fotos (JPEG, PNG oder WebP, je max. {size})",
  },
  videosHint: {
    one: "{count} Video (MP4, WebM oder MOV, max. {size})",
    other: "{count} Videos (MP4, WebM oder MOV, max. {size})",
  },
  mediaHintBoth: "{photos} und {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Ausgewählte Dateien",
  displayNameLabel: "Anzeigename",
  displayNameHint: "Wird mit Ihrer Bewertung angezeigt.",
  rewardTitle: "Hinweis zu unserem Dankeschön",
  rewardNeedsMedia:
    "Um das Dankeschön zu erhalten, fügen Sie Ihrer Bewertung ein Foto oder Video hinzu.",
  filesOnly: "Dateien hinzufügen, ohne meine Bewertung zu ändern",
  attachFiles: "Dateien hinzufügen",
  submit: "Bewertung absenden",
  noscript: "Aktivieren Sie JavaScript, um Ihre Bewertung zu senden.",
  doneTitle: "Vielen Dank für Ihre Bewertung",
  doneBody: "Ihre Bewertung zu {product} wurde gesendet.",
  uploadsLabel: "Foto- und Video-Uploads",
  rewardSent:
    "Ihr Dankeschön wird gesendet, nachdem Ihre Bewertung unsere Standardprüfungen bestanden hat.",
  rewardMediaMissing:
    "Für das Dankeschön ist ein Foto oder Video nötig, und dieser Bewertung wurde keines hinzugefügt.",
  nextItem: "Nächsten Artikel bewerten: {title}",
  allDone: "Sie haben alle Artikel dieser Bestellung bewertet.",
  client: {
    submitErrors: {
      "400":
        "Bitte prüfen Sie Ihre Bewertung: Wählen Sie eine Sternebewertung und achten Sie auf die maximale Länge der Felder.",
      "401":
        "Dieser Bewertungslink ist ungültig. Bitte öffnen Sie den Link in Ihrer E-Mail erneut.",
      "404": "Diese Bestellung kann nicht mehr bewertet werden.",
      "410": "Dieser Bewertungslink ist abgelaufen.",
      "429":
        "Sie haben diese Bewertung heute schon mehrmals gesendet. Bitte versuchen Sie es morgen erneut.",
      "0": "Wir konnten den Eingang Ihrer Bewertung nicht bestätigen. Es wurden keine Dateien gesendet. Kopieren Sie Ihren Entwurf, bevor Sie diese Seite verlassen.",
      other: "Ihre Bewertung konnte nicht gesendet werden. Bitte versuchen Sie es erneut.",
    },
    uploadErrors: {
      "400": "Diese Datei konnte nicht gelesen werden.",
      "402": "Dieser Shop akzeptiert keine Videos.",
      "409": "Zu dieser Bewertung können keine Fotos oder Videos mehr hinzugefügt werden.",
      "413": "Diese Datei ist zu groß.",
      "415": "Dieser Dateityp wird nicht unterstützt.",
      "429": "Gerade zu viele Uploads. Bitte warten Sie eine Minute.",
      "0": "Der Upload wurde unterbrochen. Prüfen Sie Ihre Verbindung.",
      other: "Diese Datei konnte nicht hinzugefügt werden.",
    },
    chooseRating: "Wählen Sie eine Sternebewertung.",
    writeBody: "Schreiben Sie ein paar Worte zu diesem Artikel.",
    sending: "Ihre Bewertung wird gesendet…",
    writing: {
      show: "Schreibidee anzeigen",
      skip: "Idee überspringen",
      feature: "Was ist Ihnen bei der Verwendung des Produkts aufgefallen?",
      duration: "Wie lange oder wie oft haben Sie es verwendet?",
      durationTerms: ["minute", "stunde", "tag", "woche", "monat", "jahr", "täglich"],
    },
    tryAgain: "Erneut versuchen",
    checkReceipt: "Status der Bewertung prüfen",
    pendingReceipt:
      "Wir können den Eingang der Bewertung noch nicht bestätigen. Prüfen Sie den Status später erneut.",
    recovered: "Bei dieser Prüfung werden keine Dateien hochgeladen oder deren Status bestätigt.",
    waiting: "Bitte warten…",
    uploading: "Wird hochgeladen…",
    added: "Hinzugefügt",
    stillSent: "Ihre Bewertung wurde trotzdem gesendet.",
    removeFile: "{name} entfernen",
    photosOnly: "Dieser Shop akzeptiert nur Fotos.",
    unsupportedType: "{name}: Dieser Dateityp wird nicht unterstützt.",
    tooLarge: "{name} ist größer als {size}.",
    limitPhotos: {
      one: "Sie können bis zu {count} Foto hinzufügen.",
      other: "Sie können bis zu {count} Fotos hinzufügen.",
    },
    limitVideos: {
      one: "Sie können bis zu {count} Video hinzufügen.",
      other: "Sie können bis zu {count} Videos hinzufügen.",
    },
  },
  unsubscribe: {
    confirmTitle: "Bewertungsanfragen abbestellen?",
    confirmBody:
      "Sie erhalten dann keine E-Mails mehr, in denen Sie um eine Bewertung Ihrer Bestellungen bei diesem Shop gebeten werden.",
    doneTitle: "Sie haben sich abgemeldet",
    doneBody: "Sie erhalten keine weiteren E-Mails mit Bewertungsanfragen von diesem Shop.",
    invalidTitle: "Dieser Link funktioniert nicht",
    invalidBody:
      "Der Abmeldelink ist ungültig oder abgelaufen. Öffnen Sie die neueste E-Mail und versuchen Sie es erneut.",
    button: "Abbestellen",
  },
};

const EMAIL_DE: EmailStrings = {
  subject: "Wie war Ihre Bestellung bei {{storeName}}?",
  reminderSubject: "Kurze Erinnerung: Teilen Sie Ihre Erfahrung mit {{storeName}}",
  lastReminderSubject: "Letzte Erinnerung: Wie war Ihre Bestellung bei {{storeName}}?",
  heading: "Wie war Ihr Einkauf?",
  intro: "Teilen Sie uns Ihre ehrliche Meinung zu Ihrer letzten Bestellung mit.",
  cta: "Bewertung schreiben",
  tapStar: "Tippen Sie auf einen Stern, um Ihre Bewertung zu beginnen.",
  reviewItem: "Diesen Artikel bewerten",
  rewardTitle: "Hinweis zu unserem Dankeschön",
  receivingBecause: "Sie erhalten diese E-Mail, weil Sie bei {store} bestellt haben.",
  unsubscribe: "Abbestellen",
  postalMissing: "Postanschrift nicht hinterlegt",
  fallbackStore: "unserem Shop",
  fallbackProduct: "Ihre Bestellung",
  starTitle: "{rating} von 5",
};

const FORM_NL: FormStrings = {
  shop: "Winkel",
  help: "Hulp",
  answers: FORM_ANSWERS_NL,
  pageTitleWithStore: "Beoordeel je bestelling bij {store}",
  pageTitle: "Beoordeel je bestelling",
  logoAlt: "Logo van de winkel",
  brandFallback: "Jouw review",
  previewLabel: "Voorbeeld:",
  previewBanner: "versturen is uitgeschakeld",
  heading: "Hoe was je bestelling?",
  lede: "Deel je eerlijke ervaring en help andere klanten.",
  chooseItem: "Kies een artikel om te beoordelen",
  yourItem: "Jouw artikel",
  reviewed: "Beoordeeld",
  ratingLegend: "Jouw beoordeling",
  ratingPrompt: "Tik op een ster om te beoordelen",
  ratingWords: ["Slecht", "Matig", "Redelijk", "Goed", "Uitstekend"],
  starLabel: { one: "{count} ster, {word}", other: "{count} sterren, {word}" },
  headlineLabel: "Titel",
  optional: "(optioneel)",
  bodyLabel: "Jouw review",
  bodyPlaceholder: "Beschrijf je ervaring in je eigen woorden.",
  mediaLabelPhotosVideo: "Foto's of video",
  mediaLabelPhotos: "Foto's",
  dropPhotosVideo: "Sleep foto's of een video hierheen",
  dropPhotos: "Sleep foto's hierheen",
  chooseFiles: "Bestanden kiezen",
  photosHint: {
    one: "Maximaal {count} foto (JPEG, PNG of WebP, tot {size})",
    other: "Maximaal {count} foto's (JPEG, PNG of WebP, tot {size} per foto)",
  },
  videosHint: {
    one: "{count} video (MP4, WebM of MOV, tot {size})",
    other: "{count} video's (MP4, WebM of MOV, tot {size})",
  },
  mediaHintBoth: "{photos} en {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Geselecteerde bestanden",
  displayNameLabel: "Weergavenaam",
  displayNameHint: "Wordt bij je review getoond.",
  rewardTitle: "Over ons bedankje",
  rewardNeedsMedia: "Voeg een foto of video toe aan je review om het bedankje te krijgen.",
  filesOnly: "Bestanden toevoegen zonder mijn review te wijzigen",
  attachFiles: "Bestanden toevoegen",
  submit: "Review versturen",
  noscript: "Zet JavaScript aan om je review te versturen.",
  doneTitle: "Bedankt voor je review",
  doneBody: "Je review over {product} is verstuurd.",
  uploadsLabel: "Foto- en video-uploads",
  rewardSent:
    "Je bedankje wordt verstuurd nadat je review onze standaardcontroles heeft doorstaan.",
  rewardMediaMissing:
    "Voor het bedankje is een foto of video nodig, en aan deze review is er geen toegevoegd.",
  nextItem: "Beoordeel het volgende artikel: {title}",
  allDone: "Je hebt alle artikelen uit deze bestelling beoordeeld.",
  client: {
    submitErrors: {
      "400":
        "Controleer je review: kies een beoordeling en blijf binnen de maximale lengte van elk veld.",
      "401": "Deze reviewlink is niet geldig. Open de link in je e-mail opnieuw.",
      "404": "Deze bestelling kan niet meer worden beoordeeld.",
      "410": "Deze reviewlink is verlopen.",
      "429": "Je hebt deze review vandaag al meerdere keren verstuurd. Probeer het morgen opnieuw.",
      "0": "We konden de ontvangst van je review niet bevestigen. Er zijn geen bestanden verzonden. Kopieer je concept voordat je deze pagina verlaat.",
      other: "We konden je review niet versturen. Probeer het opnieuw.",
    },
    uploadErrors: {
      "400": "Dit bestand kan niet worden gelezen.",
      "402": "Deze winkel accepteert geen video's.",
      "409": "Aan deze review kunnen geen foto's of video's meer worden toegevoegd.",
      "413": "Dit bestand is te groot.",
      "415": "Dit bestandstype wordt niet ondersteund.",
      "429": "Te veel uploads op dit moment. Wacht een minuut.",
      "0": "Het uploaden is gestopt. Controleer je verbinding.",
      other: "Dit bestand kan niet worden toegevoegd.",
    },
    chooseRating: "Kies een aantal sterren.",
    writeBody: "Schrijf een paar woorden over dit artikel.",
    sending: "Je review wordt verstuurd…",
    writing: {
      show: "Schrijftip tonen",
      skip: "Tip overslaan",
      feature: "Wat viel je op aan de werking van het product?",
      duration: "Hoe lang of hoe vaak heb je het gebruikt?",
      durationTerms: ["minu", "uur", "uren", "dag", "week", "weken", "maand", "jaar"],
    },
    tryAgain: "Opnieuw proberen",
    checkReceipt: "Reviewstatus controleren",
    pendingReceipt:
      "We kunnen de ontvangst van je review nog niet bevestigen. Controleer het later opnieuw.",
    recovered: "Deze controle uploadt geen bestanden en bevestigt hun status niet.",
    waiting: "Wachten…",
    uploading: "Uploaden…",
    added: "Toegevoegd",
    stillSent: "Je review is wel verstuurd.",
    removeFile: "{name} verwijderen",
    photosOnly: "Deze winkel accepteert alleen foto's.",
    unsupportedType: "{name}: dit bestandstype wordt niet ondersteund.",
    tooLarge: "{name} is groter dan {size}.",
    limitPhotos: {
      one: "Je kunt maximaal {count} foto toevoegen.",
      other: "Je kunt maximaal {count} foto's toevoegen.",
    },
    limitVideos: {
      one: "Je kunt maximaal {count} video toevoegen.",
      other: "Je kunt maximaal {count} video's toevoegen.",
    },
  },
  unsubscribe: {
    confirmTitle: "Afmelden voor reviewverzoeken?",
    confirmBody:
      "Je krijgt dan geen e-mails meer met het verzoek om je bestellingen bij deze winkel te beoordelen.",
    doneTitle: "Je bent afgemeld",
    doneBody: "Je krijgt geen reviewverzoeken meer per e-mail van deze winkel.",
    invalidTitle: "Deze link werkt niet",
    invalidBody:
      "De afmeldlink is niet geldig of verlopen. Open de nieuwste e-mail en probeer het opnieuw.",
    button: "Afmelden",
  },
};

const EMAIL_NL: EmailStrings = {
  subject: "Hoe was je bestelling bij {{storeName}}?",
  reminderSubject: "Even een herinnering: deel je review met {{storeName}}",
  lastReminderSubject: "Laatste herinnering: hoe was je bestelling bij {{storeName}}?",
  heading: "Hoe hebben we het gedaan?",
  intro: "Deel je eerlijke mening over je recente bestelling.",
  cta: "Schrijf een review",
  tapStar: "Tik op een ster om je review te beginnen.",
  reviewItem: "Beoordeel dit artikel",
  rewardTitle: "Over ons bedankje",
  receivingBecause: "Je ontvangt deze e-mail omdat je hebt besteld bij {store}.",
  unsubscribe: "Afmelden",
  postalMissing: "Postadres niet ingesteld",
  fallbackStore: "onze winkel",
  fallbackProduct: "je bestelling",
  starTitle: "{rating} van 5",
};

const FORM_PT: FormStrings = {
  shop: "Loja",
  help: "Ajuda",
  answers: FORM_ANSWERS_PT,
  pageTitleWithStore: "Avalie seu pedido em {store}",
  pageTitle: "Avalie seu pedido",
  logoAlt: "Logo da loja",
  brandFallback: "Sua avaliação",
  previewLabel: "Pré-visualização:",
  previewBanner: "o envio está desativado",
  heading: "Como foi seu pedido?",
  lede: "Compartilhe sua opinião honesta e ajude outros clientes.",
  chooseItem: "Escolha um produto para avaliar",
  yourItem: "Seu produto",
  reviewed: "Avaliado",
  ratingLegend: "Sua nota",
  ratingPrompt: "Toque em uma estrela para avaliar",
  ratingWords: ["Péssimo", "Ruim", "Regular", "Bom", "Excelente"],
  starLabel: { one: "{count} estrela, {word}", other: "{count} estrelas, {word}" },
  headlineLabel: "Título",
  optional: "(opcional)",
  bodyLabel: "Sua avaliação",
  bodyPlaceholder: "Descreva sua experiência com suas palavras.",
  mediaLabelPhotosVideo: "Fotos ou vídeo",
  mediaLabelPhotos: "Fotos",
  dropPhotosVideo: "Arraste fotos ou um vídeo para cá",
  dropPhotos: "Arraste fotos para cá",
  chooseFiles: "Escolher arquivos",
  photosHint: {
    one: "Até {count} foto (JPEG, PNG ou WebP, até {size})",
    other: "Até {count} fotos (JPEG, PNG ou WebP, até {size} cada)",
  },
  videosHint: {
    one: "{count} vídeo (MP4, WebM ou MOV, até {size})",
    other: "{count} vídeos (MP4, WebM ou MOV, até {size})",
  },
  mediaHintBoth: "{photos} e {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Arquivos selecionados",
  displayNameLabel: "Nome de exibição",
  displayNameHint: "Aparece junto com sua avaliação.",
  rewardTitle: "Sobre nossa recompensa de agradecimento",
  rewardNeedsMedia: "Para receber a recompensa, adicione uma foto ou um vídeo à sua avaliação.",
  filesOnly: "Adicionar arquivos sem alterar minha avaliação",
  attachFiles: "Adicionar arquivos",
  submit: "Enviar avaliação",
  noscript: "Ative o JavaScript para enviar sua avaliação.",
  doneTitle: "Obrigado pela sua avaliação",
  doneBody: "Sua avaliação de {product} foi enviada.",
  uploadsLabel: "Envio de fotos e vídeos",
  rewardSent:
    "Sua recompensa de agradecimento é enviada depois que sua avaliação passa pelas nossas verificações padrão.",
  rewardMediaMissing:
    "A recompensa exige uma foto ou um vídeo, e nenhum foi adicionado a esta avaliação.",
  nextItem: "Avalie o próximo produto: {title}",
  allDone: "Você avaliou todos os produtos deste pedido.",
  client: {
    submitErrors: {
      "400": "Confira sua avaliação: escolha uma nota e respeite o limite de cada campo.",
      "401": "Este link de avaliação não é válido. Abra novamente o link do seu e-mail.",
      "404": "Este pedido não pode mais ser avaliado.",
      "410": "Este link de avaliação expirou.",
      "429": "Você já enviou esta avaliação várias vezes hoje. Tente novamente amanhã.",
      "0": "Não foi possível confirmar o envio da sua avaliação. Nenhum arquivo foi enviado. Copie o rascunho antes de sair desta página.",
      other: "Não foi possível enviar sua avaliação. Tente novamente.",
    },
    uploadErrors: {
      "400": "Não foi possível ler este arquivo.",
      "402": "Esta loja não aceita vídeos.",
      "409": "Esta avaliação não aceita mais fotos nem vídeos.",
      "413": "Este arquivo é grande demais.",
      "415": "Este tipo de arquivo não é compatível.",
      "429": "Muitos envios no momento. Aguarde um minuto.",
      "0": "O envio foi interrompido. Verifique sua conexão.",
      other: "Não foi possível adicionar este arquivo.",
    },
    chooseRating: "Escolha uma nota.",
    writeBody: "Escreva algumas palavras sobre este produto.",
    sending: "Enviando sua avaliação…",
    writing: {
      show: "Ver uma ideia para escrever",
      skip: "Pular esta ideia",
      feature: "O que você percebeu sobre o funcionamento do produto?",
      duration: "Por quanto tempo ou com que frequência você o usou?",
      durationTerms: ["minuto", "hora", "dia", "semana", "mês", "meses", "ano"],
    },
    tryAgain: "Tentar novamente",
    checkReceipt: "Verificar o status da avaliação",
    pendingReceipt:
      "Ainda não podemos confirmar o recebimento da avaliação. Verifique novamente mais tarde.",
    recovered: "Esta verificação não envia arquivos nem confirma o status deles.",
    waiting: "Aguardando…",
    uploading: "Enviando…",
    added: "Adicionado",
    stillSent: "Sua avaliação foi enviada mesmo assim.",
    removeFile: "Remover {name}",
    photosOnly: "Esta loja aceita apenas fotos.",
    unsupportedType: "{name}: este tipo de arquivo não é compatível.",
    tooLarge: "{name} tem mais de {size}.",
    limitPhotos: {
      one: "Você pode adicionar até {count} foto.",
      other: "Você pode adicionar até {count} fotos.",
    },
    limitVideos: {
      one: "Você pode adicionar até {count} vídeo.",
      other: "Você pode adicionar até {count} vídeos.",
    },
  },
  unsubscribe: {
    confirmTitle: "Deixar de receber solicitações de avaliação?",
    confirmBody: "Você não vai mais receber e-mails pedindo que avalie seus pedidos desta loja.",
    doneTitle: "Você cancelou a inscrição",
    doneBody: "Você não vai mais receber e-mails de solicitação de avaliação desta loja.",
    invalidTitle: "Este link não funciona",
    invalidBody:
      "O link de cancelamento não é válido ou expirou. Abra o e-mail mais recente e tente novamente.",
    button: "Cancelar inscrição",
  },
};

const EMAIL_PT: EmailStrings = {
  subject: "Como foi seu pedido em {{storeName}}?",
  reminderSubject: "Lembrete rápido: compartilhe sua avaliação com {{storeName}}",
  lastReminderSubject: "Último lembrete: como foi seu pedido em {{storeName}}?",
  heading: "Como nos saímos?",
  intro: "Compartilhe sua opinião honesta sobre seu pedido recente.",
  cta: "Escrever avaliação",
  tapStar: "Toque em uma estrela para começar sua avaliação.",
  reviewItem: "Avaliar este produto",
  rewardTitle: "Sobre nossa recompensa de agradecimento",
  receivingBecause: "Você está recebendo este e-mail porque fez um pedido em {store}.",
  unsubscribe: "Cancelar inscrição",
  postalMissing: "Endereço postal não informado",
  fallbackStore: "nossa loja",
  fallbackProduct: "seu pedido",
  starTitle: "{rating} de 5",
};

const FORM_AR: FormStrings = {
  shop: "المتجر",
  help: "مساعدة",
  answers: FORM_ANSWERS_AR,
  pageTitleWithStore: "قيّم طلبك من {store}",
  pageTitle: "قيّم طلبك",
  logoAlt: "شعار المتجر",
  brandFallback: "مراجعتك",
  previewLabel: "معاينة:",
  previewBanner: "إرسال المراجعات متوقف",
  heading: "كيف كان طلبك؟",
  lede: "شارك تجربتك الصادقة لمساعدة المتسوقين الآخرين.",
  chooseItem: "اختر منتجًا لتقييمه",
  yourItem: "منتجك",
  reviewed: "تم التقييم",
  ratingLegend: "تقييمك",
  ratingPrompt: "اضغط على نجمة للتقييم",
  ratingWords: ["سيئ", "ضعيف", "مقبول", "جيد", "ممتاز"],
  starLabel: {
    zero: "{count} نجمة، {word}",
    one: "{count} نجمة، {word}",
    two: "{count} نجمتان، {word}",
    few: "{count} نجوم، {word}",
    many: "{count} نجمة، {word}",
    other: "{count} نجمة، {word}",
  },
  headlineLabel: "العنوان",
  optional: "(اختياري)",
  bodyLabel: "مراجعتك",
  bodyPlaceholder: "صف تجربتك بكلماتك الخاصة.",
  mediaLabelPhotosVideo: "صور أو فيديو",
  mediaLabelPhotos: "صور",
  dropPhotosVideo: "اسحب الصور أو مقطع فيديو إلى هنا",
  dropPhotos: "اسحب الصور إلى هنا",
  chooseFiles: "اختر ملفات",
  photosHint: {
    zero: "حتى {count} صورة (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
    one: "حتى {count} صورة (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
    two: "حتى {count} صورتين (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
    few: "حتى {count} صور (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
    many: "حتى {count} صورة (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
    other: "حتى {count} صورة (JPEG أو PNG أو WebP، بحد أقصى {size} لكل صورة)",
  },
  videosHint: {
    zero: "{count} مقطع فيديو (MP4 أو WebM أو MOV، حتى {size})",
    one: "{count} مقطع فيديو (MP4 أو WebM أو MOV، حتى {size})",
    two: "{count} مقطعا فيديو (MP4 أو WebM أو MOV، حتى {size})",
    few: "{count} مقاطع فيديو (MP4 أو WebM أو MOV، حتى {size})",
    many: "{count} مقطع فيديو (MP4 أو WebM أو MOV، حتى {size})",
    other: "{count} مقطع فيديو (MP4 أو WebM أو MOV، حتى {size})",
  },
  mediaHintBoth: "{photos} و{videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "الملفات المختارة",
  displayNameLabel: "الاسم المعروض",
  displayNameHint: "يظهر مع مراجعتك.",
  rewardTitle: "عن مكافأة الشكر",
  rewardNeedsMedia: "للحصول على المكافأة، أضف صورة أو فيديو إلى مراجعتك.",
  filesOnly: "إضافة ملفات دون تغيير مراجعتي",
  attachFiles: "إضافة ملفات",
  submit: "إرسال المراجعة",
  noscript: "فعّل JavaScript لإرسال مراجعتك.",
  doneTitle: "شكرًا لك على مراجعتك",
  doneBody: "تم إرسال مراجعتك عن {product}.",
  uploadsLabel: "رفع الصور ومقاطع الفيديو",
  rewardSent: "تُرسل إليك مكافأة الشكر بعد أن تجتاز مراجعتك عمليات التحقق القياسية لدينا.",
  rewardMediaMissing: "تتطلب المكافأة صورة أو فيديو، ولم يُضف أي منهما إلى هذه المراجعة.",
  nextItem: "قيّم المنتج التالي: {title}",
  allDone: "لقد قيّمت جميع المنتجات في هذا الطلب.",
  client: {
    submitErrors: {
      "400": "يرجى التحقق من مراجعتك: اختر تقييمًا والتزم بالحد المسموح لكل حقل.",
      "401": "رابط المراجعة هذا غير صالح. يرجى فتح الرابط من بريدك الإلكتروني مرة أخرى.",
      "404": "لم يعد بالإمكان تقييم هذا الطلب.",
      "410": "انتهت صلاحية رابط المراجعة هذا.",
      "429": "لقد أرسلت هذه المراجعة عدة مرات اليوم. يرجى المحاولة مرة أخرى غدًا.",
      "0": "تعذّر تأكيد استلام مراجعتك. لم تُرسل أي ملفات. انسخ مسودتك قبل مغادرة هذه الصفحة.",
      other: "تعذّر إرسال مراجعتك. يرجى المحاولة مرة أخرى.",
    },
    uploadErrors: {
      "400": "تعذّرت قراءة هذا الملف.",
      "402": "هذا المتجر لا يقبل مقاطع الفيديو.",
      "409": "لم يعد بالإمكان إضافة صور أو مقاطع فيديو إلى هذه المراجعة.",
      "413": "هذا الملف كبير جدًا.",
      "415": "نوع هذا الملف غير مدعوم.",
      "429": "عدد كبير جدًا من عمليات الرفع حاليًا. يرجى الانتظار دقيقة.",
      "0": "توقف الرفع. تحقق من اتصالك.",
      other: "تعذّرت إضافة هذا الملف.",
    },
    chooseRating: "اختر تقييمًا بالنجوم.",
    writeBody: "اكتب بضع كلمات عن هذا المنتج.",
    sending: "جارٍ إرسال مراجعتك…",
    writing: {
      show: "عرض فكرة للكتابة",
      skip: "تخطّي الفكرة",
      feature: "ماذا لاحظت عند استخدام المنتج؟",
      duration: "كم من الوقت استخدمته أو كم مرة استخدمته؟",
      durationTerms: [
        "دقيقة",
        "دقائق",
        "ساعة",
        "ساعات",
        "يوم",
        "أيام",
        "أسبوع",
        "أسابيع",
        "شهر",
        "أشهر",
        "سنة",
        "سنوات",
      ],
    },
    tryAgain: "حاول مرة أخرى",
    checkReceipt: "التحقق من حالة المراجعة",
    pendingReceipt: "لم نتمكن بعد من تأكيد استلام مراجعتك. تحقق مرة أخرى لاحقًا.",
    recovered: "لا يؤدي هذا التحقق إلى رفع ملفات أو تأكيد حالتها.",
    waiting: "في الانتظار…",
    uploading: "جارٍ الرفع…",
    added: "تمت الإضافة",
    stillSent: "تم إرسال مراجعتك رغم ذلك.",
    removeFile: "إزالة {name}",
    photosOnly: "هذا المتجر يقبل الصور فقط.",
    unsupportedType: "{name}: نوع هذا الملف غير مدعوم.",
    tooLarge: "حجم {name} أكبر من {size}.",
    limitPhotos: {
      zero: "يمكنك إضافة {count} صورة كحد أقصى.",
      one: "يمكنك إضافة {count} صورة كحد أقصى.",
      two: "يمكنك إضافة {count} صورتين كحد أقصى.",
      few: "يمكنك إضافة {count} صور كحد أقصى.",
      many: "يمكنك إضافة {count} صورة كحد أقصى.",
      other: "يمكنك إضافة {count} صورة كحد أقصى.",
    },
    limitVideos: {
      zero: "يمكنك إضافة {count} مقطع فيديو كحد أقصى.",
      one: "يمكنك إضافة {count} مقطع فيديو كحد أقصى.",
      two: "يمكنك إضافة {count} مقطعي فيديو كحد أقصى.",
      few: "يمكنك إضافة {count} مقاطع فيديو كحد أقصى.",
      many: "يمكنك إضافة {count} مقطع فيديو كحد أقصى.",
      other: "يمكنك إضافة {count} مقطع فيديو كحد أقصى.",
    },
  },
  unsubscribe: {
    confirmTitle: "إلغاء الاشتراك في طلبات التقييم؟",
    confirmBody: "لن تصلك بعد الآن رسائل بريد إلكتروني تطلب منك تقييم طلباتك من هذا المتجر.",
    doneTitle: "تم إلغاء اشتراكك",
    doneBody: "لن تصلك رسائل أخرى لطلب التقييم من هذا المتجر.",
    invalidTitle: "هذا الرابط لا يعمل",
    invalidBody: "رابط إلغاء الاشتراك غير صالح أو انتهت صلاحيته. افتح أحدث رسالة وحاول مرة أخرى.",
    button: "إلغاء الاشتراك",
  },
};

const EMAIL_AR: EmailStrings = {
  subject: "كيف كان طلبك من {{storeName}}؟",
  reminderSubject: "تذكير سريع: شارك مراجعتك مع {{storeName}}",
  lastReminderSubject: "تذكير أخير: كيف كان طلبك من {{storeName}}؟",
  heading: "كيف كانت تجربتك معنا؟",
  intro: "شاركنا رأيك الصادق في طلبك الأخير.",
  cta: "اكتب مراجعة",
  tapStar: "اضغط على نجمة لبدء مراجعتك.",
  reviewItem: "قيّم هذا المنتج",
  rewardTitle: "عن مكافأة الشكر",
  receivingBecause: "تصلك هذه الرسالة لأنك قدّمت طلبًا من {store}.",
  unsubscribe: "إلغاء الاشتراك",
  postalMissing: "العنوان البريدي غير محدد",
  fallbackStore: "متجرنا",
  fallbackProduct: "طلبك",
  starTitle: "{rating} من 5",
};

const FORM_HE: FormStrings = {
  shop: "חנות",
  help: "עזרה",
  answers: FORM_ANSWERS_HE,
  pageTitleWithStore: "חוות דעת על ההזמנה שלכם מ-{store}",
  pageTitle: "חוות דעת על ההזמנה שלכם",
  logoAlt: "לוגו החנות",
  brandFallback: "חוות הדעת שלכם",
  previewLabel: "תצוגה מקדימה:",
  previewBanner: "השליחה מושבתת",
  heading: "איך הייתה ההזמנה שלכם?",
  lede: "שתפו בכנות את החוויה שלכם ועזרו לקונים אחרים.",
  chooseItem: "בחרו מוצר לכתיבת חוות דעת",
  yourItem: "המוצר שלכם",
  reviewed: "נשלחה חוות דעת",
  ratingLegend: "הדירוג שלכם",
  ratingPrompt: "הקישו על כוכב כדי לדרג",
  ratingWords: ["גרוע", "חלש", "בינוני", "טוב", "מצוין"],
  starLabel: {
    one: "{count} כוכב, {word}",
    two: "{count} כוכבים, {word}",
    other: "{count} כוכבים, {word}",
  },
  headlineLabel: "כותרת",
  optional: "(לא חובה)",
  bodyLabel: "חוות הדעת שלכם",
  bodyPlaceholder: "תארו את החוויה במילים שלכם.",
  mediaLabelPhotosVideo: "תמונות או סרטון",
  mediaLabelPhotos: "תמונות",
  dropPhotosVideo: "גררו לכאן תמונות או סרטון",
  dropPhotos: "גררו לכאן תמונות",
  chooseFiles: "בחירת קבצים",
  photosHint: {
    one: "עד {count} תמונה (JPEG, PNG או WebP, עד {size} לכל תמונה)",
    two: "עד {count} תמונות (JPEG, PNG או WebP, עד {size} לכל תמונה)",
    other: "עד {count} תמונות (JPEG, PNG או WebP, עד {size} לכל תמונה)",
  },
  videosHint: {
    one: "{count} סרטון (MP4, WebM או MOV, עד {size})",
    two: "{count} סרטונים (MP4, WebM או MOV, עד {size})",
    other: "{count} סרטונים (MP4, WebM או MOV, עד {size})",
  },
  mediaHintBoth: "{photos} ו-{videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "קבצים שנבחרו",
  displayNameLabel: "שם לתצוגה",
  displayNameHint: "יוצג לצד חוות הדעת שלכם.",
  rewardTitle: "על תגמול התודה שלנו",
  rewardNeedsMedia: "כדי לקבל את התגמול, צרפו תמונה או סרטון לחוות הדעת שלכם.",
  filesOnly: "הוספת קבצים בלי לשנות את חוות הדעת שלי",
  attachFiles: "הוספת קבצים",
  submit: "שליחת חוות הדעת",
  noscript: "הפעילו JavaScript כדי לשלוח את חוות הדעת שלכם.",
  doneTitle: "תודה על חוות הדעת שלכם",
  doneBody: "חוות הדעת שלכם על {product} נשלחה.",
  uploadsLabel: "העלאת תמונות וסרטונים",
  rewardSent: "תגמול התודה יישלח אליכם לאחר שחוות הדעת שלכם תעבור את הבדיקות הסטנדרטיות שלנו.",
  rewardMediaMissing: "לקבלת התגמול יש לצרף תמונה או סרטון, ולא צורפו כאלה לחוות הדעת הזו.",
  nextItem: "כתבו חוות דעת על המוצר הבא: {title}",
  allDone: "כתבתם חוות דעת על כל המוצרים בהזמנה הזו.",
  client: {
    submitErrors: {
      "400": "בדקו את חוות הדעת: בחרו דירוג ושמרו על כל שדה בגבולות האורך המותר.",
      "401": "הקישור לחוות הדעת אינו תקין. פתחו שוב את הקישור מהמייל.",
      "404": "כבר לא ניתן לכתוב חוות דעת על ההזמנה הזו.",
      "410": "תוקף הקישור לחוות הדעת פג.",
      "429": "שלחתם את חוות הדעת הזו כמה פעמים היום. נסו שוב מחר.",
      "0": "לא הצלחנו לאשר שהביקורת התקבלה. לא נשלחו קבצים. העתיקו את הטיוטה לפני שתעזבו את הדף.",
      other: "לא הצלחנו לשלוח את חוות הדעת. נסו שוב.",
    },
    uploadErrors: {
      "400": "לא ניתן לקרוא את הקובץ הזה.",
      "402": "החנות הזו אינה מקבלת סרטונים.",
      "409": "כבר לא ניתן להוסיף תמונות או סרטונים לחוות הדעת הזו.",
      "413": "הקובץ הזה גדול מדי.",
      "415": "סוג הקובץ הזה אינו נתמך.",
      "429": "יותר מדי העלאות כרגע. המתינו דקה.",
      "0": "ההעלאה נעצרה. בדקו את החיבור.",
      other: "לא ניתן להוסיף את הקובץ הזה.",
    },
    chooseRating: "בחרו דירוג כוכבים.",
    writeBody: "כתבו כמה מילים על המוצר.",
    sending: "שולחים את חוות הדעת…",
    writing: {
      show: "הצגת רעיון לכתיבה",
      skip: "דילוג על הרעיון",
      feature: "במה הבחנתם בעת השימוש במוצר?",
      duration: "למשך כמה זמן או באיזו תדירות השתמשתם בו?",
      durationTerms: ["דקה", "דקות", "שעה", "שעות", "יום", "ימים", "שבוע", "חודש", "שנה", "שנים"],
    },
    tryAgain: "נסו שוב",
    checkReceipt: "בדיקת מצב הביקורת",
    pendingReceipt: "עדיין לא ניתן לאשר את קבלת הביקורת. בדקו שוב מאוחר יותר.",
    recovered: "הבדיקה אינה מעלה קבצים או מאשרת את מצבם.",
    waiting: "ממתינים…",
    uploading: "מעלים…",
    added: "נוסף",
    stillSent: "חוות הדעת שלכם נשלחה בכל זאת.",
    removeFile: "הסרת {name}",
    photosOnly: "החנות הזו מקבלת תמונות בלבד.",
    unsupportedType: "{name}: סוג הקובץ אינו נתמך.",
    tooLarge: "הקובץ {name} גדול מ-{size}.",
    limitPhotos: {
      one: "אפשר להוסיף עד {count} תמונה.",
      two: "אפשר להוסיף עד {count} תמונות.",
      other: "אפשר להוסיף עד {count} תמונות.",
    },
    limitVideos: {
      one: "אפשר להוסיף עד {count} סרטון.",
      two: "אפשר להוסיף עד {count} סרטונים.",
      other: "אפשר להוסיף עד {count} סרטונים.",
    },
  },
  unsubscribe: {
    confirmTitle: "לבטל את ההרשמה לבקשות לחוות דעת?",
    confirmBody: "לא תקבלו עוד מיילים עם בקשה לכתוב חוות דעת על הזמנות מהחנות הזו.",
    doneTitle: "ההרשמה בוטלה",
    doneBody: "לא יישלחו אליכם עוד מיילים עם בקשות לחוות דעת מהחנות הזו.",
    invalidTitle: "הקישור הזה לא עובד",
    invalidBody:
      "הקישור לביטול ההרשמה אינו תקין או שפג תוקפו. פתחו את המייל העדכני ביותר ונסו שוב.",
    button: "ביטול הרשמה",
  },
};

const EMAIL_HE: EmailStrings = {
  subject: "איך הייתה ההזמנה שלכם מ-{{storeName}}?",
  reminderSubject: "תזכורת קצרה: שתפו את חוות הדעת שלכם עם {{storeName}}",
  lastReminderSubject: "תזכורת אחרונה: איך הייתה ההזמנה שלכם מ-{{storeName}}?",
  heading: "איך היינו?",
  intro: "שתפו אותנו בדעתכם הכנה על ההזמנה האחרונה שלכם.",
  cta: "כתיבת חוות דעת",
  tapStar: "הקישו על כוכב כדי להתחיל לכתוב חוות דעת.",
  reviewItem: "כתבו חוות דעת על המוצר",
  rewardTitle: "על תגמול התודה שלנו",
  receivingBecause: "קיבלתם מייל זה כי ביצעתם הזמנה מ-{store}.",
  unsubscribe: "ביטול הרשמה",
  postalMissing: "לא הוגדרה כתובת דואר",
  fallbackStore: "החנות שלנו",
  fallbackProduct: "ההזמנה שלכם",
  starTitle: "{rating} מתוך 5",
};

const FORM_FI: FormStrings = {
  shop: "Kauppa",
  help: "Ohje",
  answers: FORM_ANSWERS_FI,
  pageTitleWithStore: "Arvioi tilauksesi kaupasta {store}",
  pageTitle: "Arvioi tilauksesi",
  logoAlt: "Kaupan logo",
  brandFallback: "Arviosi",
  previewLabel: "Esikatselu:",
  previewBanner: "lähettäminen ei ole käytössä",
  heading: "Mitä pidit tilauksestasi?",
  lede: "Kerro rehellinen kokemuksesi ja auta muita ostajia.",
  chooseItem: "Valitse arvioitava tuote",
  yourItem: "Tuotteesi",
  reviewed: "Arvioitu",
  ratingLegend: "Arvosanasi",
  ratingPrompt: "Anna arvosana napauttamalla tähteä",
  ratingWords: ["Huono", "Välttävä", "Kohtalainen", "Hyvä", "Erinomainen"],
  starLabel: { one: "{count} tähti, {word}", other: "{count} tähteä, {word}" },
  headlineLabel: "Otsikko",
  optional: "(valinnainen)",
  bodyLabel: "Arviosi",
  bodyPlaceholder: "Kerro kokemuksestasi omin sanoin.",
  mediaLabelPhotosVideo: "Kuvat tai video",
  mediaLabelPhotos: "Kuvat",
  dropPhotosVideo: "Vedä kuvat tai video tähän",
  dropPhotos: "Vedä kuvat tähän",
  chooseFiles: "Valitse tiedostot",
  photosHint: {
    one: "Enintään {count} kuva (JPEG, PNG tai WebP, enintään {size})",
    other: "Enintään {count} kuvaa (JPEG, PNG tai WebP, kukin enintään {size})",
  },
  videosHint: {
    one: "{count} video (MP4, WebM tai MOV, enintään {size})",
    other: "{count} videota (MP4, WebM tai MOV, enintään {size})",
  },
  mediaHintBoth: "{photos} ja {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Valitut tiedostot",
  displayNameLabel: "Näytettävä nimi",
  displayNameHint: "Näkyy arviosi yhteydessä.",
  rewardTitle: "Tietoa kiitoslahjastamme",
  rewardNeedsMedia: "Saadaksesi kiitoslahjan lisää arvioosi kuva tai video.",
  filesOnly: "Lisää tiedostoja muuttamatta arviotani",
  attachFiles: "Lisää tiedostoja",
  submit: "Lähetä arvio",
  noscript: "Ota JavaScript käyttöön, jotta voit lähettää arviosi.",
  doneTitle: "Kiitos arviostasi",
  doneBody: "Arviosi tuotteesta {product} on lähetetty.",
  uploadsLabel: "Kuvien ja videoiden lataukset",
  rewardSent: "Kiitoslahjasi lähetetään, kun arviosi on läpäissyt tavanomaiset tarkistuksemme.",
  rewardMediaMissing:
    "Kiitoslahja edellyttää kuvaa tai videota, eikä tähän arvioon lisätty kumpaakaan.",
  nextItem: "Arvioi seuraava tuote: {title}",
  allDone: "Olet arvioinut kaikki tämän tilauksen tuotteet.",
  client: {
    submitErrors: {
      "400":
        "Tarkista arviosi: valitse arvosana ja varmista, ettei mikään kenttä ylitä enimmäispituuttaan.",
      "401": "Tämä arviolinkki ei ole voimassa. Avaa sähköpostissa oleva linkki uudelleen.",
      "404": "Tätä tilausta ei voi enää arvioida.",
      "410": "Tämä arviolinkki on vanhentunut.",
      "429": "Olet lähettänyt tämän arvion jo useita kertoja tänään. Yritä uudelleen huomenna.",
      "0": "Emme voineet vahvistaa arvostelusi vastaanottoa. Tiedostoja ei lähetetty. Kopioi luonnos ennen kuin poistut tältä sivulta.",
      other: "Arviota ei voitu lähettää. Yritä uudelleen.",
    },
    uploadErrors: {
      "400": "Tiedostoa ei voitu lukea.",
      "402": "Tämä kauppa ei ota vastaan videoita.",
      "409": "Tähän arvioon ei voi enää lisätä kuvia tai videoita.",
      "413": "Tiedosto on liian suuri.",
      "415": "Tiedostotyyppiä ei tueta.",
      "429": "Liian monta latausta juuri nyt. Odota minuutti.",
      "0": "Lataus keskeytyi. Tarkista verkkoyhteytesi.",
      other: "Tiedostoa ei voitu lisätä.",
    },
    chooseRating: "Valitse tähtiarvosana.",
    writeBody: "Kirjoita muutama sana tästä tuotteesta.",
    sending: "Lähetetään arviota…",
    writing: {
      show: "Näytä kirjoitusvinkki",
      skip: "Ohita vinkki",
      feature: "Mitä huomasit tuotteen toiminnasta?",
      duration: "Kuinka pitkään tai kuinka usein käytit sitä?",
      durationTerms: ["minuut", "tunti", "tuntia", "päiv", "viik", "kuukau", "vuot"],
    },
    tryAgain: "Yritä uudelleen",
    checkReceipt: "Tarkista arvostelun tila",
    pendingReceipt:
      "Emme voi vielä vahvistaa arvostelun vastaanottoa. Tarkista myöhemmin uudelleen.",
    recovered: "Tämä tarkistus ei lähetä tiedostoja eikä vahvista niiden tilaa.",
    waiting: "Odotetaan…",
    uploading: "Ladataan…",
    added: "Lisätty",
    stillSent: "Arviosi lähetettiin silti.",
    removeFile: "Poista {name}",
    photosOnly: "Tämä kauppa ottaa vastaan vain kuvia.",
    unsupportedType: "{name}: tiedostotyyppiä ei tueta.",
    tooLarge: "{name} on suurempi kuin {size}.",
    limitPhotos: {
      one: "Voit lisätä enintään {count} kuvan.",
      other: "Voit lisätä enintään {count} kuvaa.",
    },
    limitVideos: {
      one: "Voit lisätä enintään {count} videon.",
      other: "Voit lisätä enintään {count} videota.",
    },
  },
  unsubscribe: {
    confirmTitle: "Lopetetaanko arviopyynnöt?",
    confirmBody:
      "Et saa enää sähköposteja, joissa sinua pyydetään arvioimaan tästä kaupasta tekemiäsi tilauksia.",
    doneTitle: "Arviopyynnöt on lopetettu",
    doneBody: "Et saa enää arviopyyntöjä sähköpostitse tästä kaupasta.",
    invalidTitle: "Tämä linkki ei toimi",
    invalidBody:
      "Linkki ei ole voimassa tai se on vanhentunut. Avaa uusin sähköposti ja yritä uudelleen.",
    button: "Lopeta arviopyynnöt",
  },
};

const EMAIL_FI: EmailStrings = {
  subject: "Millainen oli tilauksesi kaupasta {{storeName}}?",
  reminderSubject: "Pieni muistutus: kerro arviosi kaupalle {{storeName}}",
  lastReminderSubject: "Viimeinen muistutus: millainen oli tilauksesi kaupasta {{storeName}}?",
  heading: "Miten onnistuimme?",
  intro: "Kerro rehellinen palautteesi viimeisimmästä tilauksestasi.",
  cta: "Kirjoita arvio",
  tapStar: "Aloita arvio napauttamalla tähteä.",
  reviewItem: "Arvioi tämä tuote",
  rewardTitle: "Tietoa kiitoslahjastamme",
  receivingBecause: "Saat tämän viestin, koska olet tilannut kaupasta {store}.",
  unsubscribe: "Lopeta arviopyynnöt",
  postalMissing: "Postiosoitetta ei ole määritetty",
  fallbackStore: "kauppamme",
  fallbackProduct: "tilauksesi",
  starTitle: "{rating}/5",
};

const FORM_PL: FormStrings = {
  shop: "Sklep",
  help: "Pomoc",
  answers: FORM_ANSWERS_PL,
  pageTitleWithStore: "Oceń zamówienie ze sklepu {store}",
  pageTitle: "Oceń zamówienie",
  logoAlt: "Logo sklepu",
  brandFallback: "Twoja opinia",
  previewLabel: "Podgląd:",
  previewBanner: "wysyłanie opinii jest wyłączone",
  heading: "Jak oceniasz zamówienie?",
  lede: "Podziel się szczerą opinią i pomóż innym kupującym.",
  chooseItem: "Wybierz produkt do oceny",
  yourItem: "Twój produkt",
  reviewed: "Oceniono",
  ratingLegend: "Twoja ocena",
  ratingPrompt: "Dotknij gwiazdki, aby ocenić",
  ratingWords: ["Słabo", "Przeciętnie", "W porządku", "Dobrze", "Doskonale"],
  starLabel: {
    one: "{count} gwiazdka, {word}",
    few: "{count} gwiazdki, {word}",
    many: "{count} gwiazdek, {word}",
    other: "{count} gwiazdki, {word}",
  },
  headlineLabel: "Tytuł",
  optional: "(opcjonalnie)",
  bodyLabel: "Twoja opinia",
  bodyPlaceholder: "Opisz swoje doświadczenie własnymi słowami.",
  mediaLabelPhotosVideo: "Zdjęcia lub film",
  mediaLabelPhotos: "Zdjęcia",
  dropPhotosVideo: "Przeciągnij tutaj zdjęcia lub film",
  dropPhotos: "Przeciągnij tutaj zdjęcia",
  chooseFiles: "Wybierz pliki",
  photosHint: {
    one: "Maksymalnie {count} zdjęcie (JPEG, PNG lub WebP, do {size})",
    few: "Maksymalnie {count} zdjęcia (JPEG, PNG lub WebP, do {size} każde)",
    many: "Maksymalnie {count} zdjęć (JPEG, PNG lub WebP, do {size} każde)",
    other: "Maksymalnie {count} zdjęcia (JPEG, PNG lub WebP, do {size} każde)",
  },
  videosHint: {
    one: "{count} film (MP4, WebM lub MOV, do {size})",
    few: "{count} filmy (MP4, WebM lub MOV, do {size})",
    many: "{count} filmów (MP4, WebM lub MOV, do {size})",
    other: "{count} filmu (MP4, WebM lub MOV, do {size})",
  },
  mediaHintBoth: "{photos} i {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Wybrane pliki",
  displayNameLabel: "Wyświetlana nazwa",
  displayNameHint: "Będzie widoczna przy Twojej opinii.",
  rewardTitle: "Informacje o nagrodzie w podziękowaniu",
  rewardNeedsMedia: "Aby otrzymać nagrodę, dodaj do opinii zdjęcie lub film.",
  filesOnly: "Dodaj pliki bez zmiany mojej opinii",
  attachFiles: "Dodaj pliki",
  submit: "Wyślij opinię",
  noscript: "Włącz JavaScript, aby wysłać opinię.",
  doneTitle: "Dziękujemy za opinię",
  doneBody: "Twoja opinia o produkcie {product} została wysłana.",
  uploadsLabel: "Przesyłanie zdjęć i filmów",
  rewardSent:
    "Nagrodę w podziękowaniu wyślemy, gdy Twoja opinia przejdzie naszą standardową weryfikację.",
  rewardMediaMissing:
    "Nagroda wymaga zdjęcia lub filmu, a do tej opinii nie dodano żadnego z nich.",
  nextItem: "Oceń kolejny produkt: {title}",
  allDone: "Wszystkie produkty z tego zamówienia zostały już ocenione.",
  client: {
    submitErrors: {
      "400": "Sprawdź opinię: wybierz ocenę i nie przekraczaj limitu znaków w żadnym polu.",
      "401": "Ten link do opinii jest nieprawidłowy. Otwórz ponownie link z wiadomości e-mail.",
      "404": "Tego zamówienia nie można już ocenić.",
      "410": "Ten link do opinii wygasł.",
      "429": "Ta opinia została dziś wysłana już kilka razy. Spróbuj ponownie jutro.",
      "0": "Nie udało się potwierdzić odbioru opinii. Nie wysłano żadnych plików. Skopiuj wersję roboczą przed opuszczeniem strony.",
      other: "Nie udało się wysłać opinii. Spróbuj ponownie.",
    },
    uploadErrors: {
      "400": "Nie udało się odczytać tego pliku.",
      "402": "Ten sklep nie przyjmuje filmów.",
      "409": "Do tej opinii nie można już dodawać zdjęć ani filmów.",
      "413": "Ten plik jest za duży.",
      "415": "Ten typ pliku nie jest obsługiwany.",
      "429": "Zbyt wiele przesyłanych plików naraz. Odczekaj minutę.",
      "0": "Przesyłanie zostało przerwane. Sprawdź połączenie.",
      other: "Nie udało się dodać tego pliku.",
    },
    chooseRating: "Wybierz liczbę gwiazdek.",
    writeBody: "Napisz kilka słów o tym produkcie.",
    sending: "Wysyłanie opinii…",
    writing: {
      show: "Pokaż podpowiedź",
      skip: "Pomiń podpowiedź",
      feature: "Co zwróciło Twoją uwagę podczas używania produktu?",
      duration: "Jak długo lub jak często korzystasz z produktu?",
      durationTerms: [
        "minut",
        "godzin",
        "dzień",
        "dni",
        "tygod",
        "miesią",
        "miesię",
        "rok",
        "lata",
      ],
    },
    tryAgain: "Spróbuj ponownie",
    checkReceipt: "Sprawdź status opinii",
    pendingReceipt: "Nie możemy jeszcze potwierdzić odbioru opinii. Sprawdź ponownie później.",
    recovered: "To sprawdzenie nie przesyła plików ani nie potwierdza ich stanu.",
    waiting: "Oczekiwanie…",
    uploading: "Przesyłanie…",
    added: "Dodano",
    stillSent: "Twoja opinia i tak została wysłana.",
    removeFile: "Usuń {name}",
    photosOnly: "Ten sklep przyjmuje tylko zdjęcia.",
    unsupportedType: "{name}: ten typ pliku nie jest obsługiwany.",
    tooLarge: "Plik {name} jest większy niż {size}.",
    limitPhotos: {
      one: "Możesz dodać maksymalnie {count} zdjęcie.",
      few: "Możesz dodać maksymalnie {count} zdjęcia.",
      many: "Możesz dodać maksymalnie {count} zdjęć.",
      other: "Możesz dodać maksymalnie {count} zdjęcia.",
    },
    limitVideos: {
      one: "Możesz dodać maksymalnie {count} film.",
      few: "Możesz dodać maksymalnie {count} filmy.",
      many: "Możesz dodać maksymalnie {count} filmów.",
      other: "Możesz dodać maksymalnie {count} filmu.",
    },
  },
  unsubscribe: {
    confirmTitle: "Zrezygnować z próśb o opinię?",
    confirmBody: "Przestaniesz otrzymywać e-maile z prośbą o ocenę zamówień z tego sklepu.",
    doneTitle: "Wypisano Cię z listy",
    doneBody: "Nie będziesz już otrzymywać od tego sklepu e-maili z prośbą o opinię.",
    invalidTitle: "Ten link nie działa",
    invalidBody:
      "Link do rezygnacji jest nieprawidłowy lub wygasł. Otwórz najnowszą wiadomość e-mail i spróbuj ponownie.",
    button: "Wypisz się",
  },
};

const EMAIL_PL: EmailStrings = {
  subject: "Jak oceniasz zamówienie ze sklepu {{storeName}}?",
  reminderSubject: "Krótkie przypomnienie: podziel się opinią ze sklepem {{storeName}}",
  lastReminderSubject: "Ostatnie przypomnienie: jak oceniasz zamówienie ze sklepu {{storeName}}?",
  heading: "Jak nam poszło?",
  intro: "Podziel się szczerą opinią o swoim ostatnim zamówieniu.",
  cta: "Napisz opinię",
  tapStar: "Dotknij gwiazdki, aby zacząć pisać opinię.",
  reviewItem: "Oceń ten produkt",
  rewardTitle: "Informacje o nagrodzie w podziękowaniu",
  receivingBecause: "Otrzymujesz tę wiadomość w związku z zamówieniem w sklepie {store}.",
  unsubscribe: "Wypisz się",
  postalMissing: "Nie podano adresu pocztowego",
  fallbackStore: "nasz sklep",
  fallbackProduct: "Twoje zamówienie",
  starTitle: "{rating} z 5",
};

const FORM_TR: FormStrings = {
  shop: "Mağaza",
  help: "Yardım",
  answers: FORM_ANSWERS_TR,
  pageTitleWithStore: "{store} siparişinizi değerlendirin",
  pageTitle: "Siparişinizi değerlendirin",
  logoAlt: "Mağaza logosu",
  brandFallback: "Değerlendirmeniz",
  previewLabel: "Önizleme:",
  previewBanner: "gönderim kapalı",
  heading: "Siparişiniz nasıldı?",
  lede: "Diğer alışveriş yapanlara yardımcı olmak için dürüst deneyiminizi paylaşın.",
  chooseItem: "Değerlendirmek için bir ürün seçin",
  yourItem: "Ürününüz",
  reviewed: "Değerlendirildi",
  ratingLegend: "Puanınız",
  ratingPrompt: "Puan vermek için bir yıldıza dokunun",
  ratingWords: ["Kötü", "Vasat", "Orta", "İyi", "Mükemmel"],
  starLabel: { one: "{count} yıldız, {word}", other: "{count} yıldız, {word}" },
  headlineLabel: "Başlık",
  optional: "(isteğe bağlı)",
  bodyLabel: "Değerlendirmeniz",
  bodyPlaceholder: "Deneyiminizi kendi sözlerinizle anlatın.",
  mediaLabelPhotosVideo: "Fotoğraf veya video",
  mediaLabelPhotos: "Fotoğraflar",
  dropPhotosVideo: "Fotoğrafları veya bir videoyu buraya sürükleyin",
  dropPhotos: "Fotoğrafları buraya sürükleyin",
  chooseFiles: "Dosya seçin",
  photosHint: {
    one: "En fazla {count} fotoğraf (JPEG, PNG veya WebP, en fazla {size})",
    other: "En fazla {count} fotoğraf (JPEG, PNG veya WebP, her biri en fazla {size})",
  },
  videosHint: {
    one: "{count} video (MP4, WebM veya MOV, en fazla {size})",
    other: "{count} video (MP4, WebM veya MOV, en fazla {size})",
  },
  mediaHintBoth: "{photos} ve {videos}.",
  mediaHintPhotos: "{photos}.",
  selectedFilesLabel: "Seçilen dosyalar",
  displayNameLabel: "Görünen ad",
  displayNameHint: "Değerlendirmenizle birlikte gösterilir.",
  rewardTitle: "Teşekkür hediyemiz hakkında",
  rewardNeedsMedia: "Hediyeyi almak için değerlendirmenize bir fotoğraf veya video ekleyin.",
  filesOnly: "Değerlendirmemi değiştirmeden dosya ekle",
  attachFiles: "Dosya ekle",
  submit: "Değerlendirmeyi gönder",
  noscript: "Değerlendirmenizi göndermek için JavaScript'i etkinleştirin.",
  doneTitle: "Değerlendirmeniz için teşekkür ederiz",
  doneBody: "{product} için değerlendirmeniz gönderildi.",
  uploadsLabel: "Fotoğraf ve video yüklemeleri",
  rewardSent:
    "Teşekkür hediyeniz, değerlendirmeniz standart kontrollerimizden geçtikten sonra gönderilir.",
  rewardMediaMissing:
    "Hediye için fotoğraf veya video gerekir ve bu değerlendirmeye hiçbiri eklenmedi.",
  nextItem: "Sıradaki ürünü değerlendirin: {title}",
  allDone: "Bu siparişteki tüm ürünleri değerlendirdiniz.",
  client: {
    submitErrors: {
      "400":
        "Lütfen değerlendirmenizi kontrol edin: bir puan seçin ve hiçbir alanda karakter sınırını aşmayın.",
      "401":
        "Bu değerlendirme bağlantısı geçerli değil. Lütfen e-postanızdaki bağlantıyı yeniden açın.",
      "404": "Bu sipariş artık değerlendirilemez.",
      "410": "Bu değerlendirme bağlantısının süresi doldu.",
      "429": "Bu değerlendirmeyi bugün birkaç kez gönderdiniz. Lütfen yarın tekrar deneyin.",
      "0": "Yorumunuzun alındığını doğrulayamadık. Hiçbir dosya gönderilmedi. Bu sayfadan ayrılmadan önce taslağınızı kopyalayın.",
      other: "Değerlendirmeniz gönderilemedi. Lütfen tekrar deneyin.",
    },
    uploadErrors: {
      "400": "Bu dosya okunamadı.",
      "402": "Bu mağaza video kabul etmiyor.",
      "409": "Bu değerlendirmeye artık fotoğraf veya video eklenemez.",
      "413": "Bu dosya çok büyük.",
      "415": "Bu dosya türü desteklenmiyor.",
      "429": "Şu anda çok fazla yükleme var. Lütfen bir dakika bekleyin.",
      "0": "Yükleme durdu. Bağlantınızı kontrol edin.",
      other: "Bu dosya eklenemedi.",
    },
    chooseRating: "Bir yıldız puanı seçin.",
    writeBody: "Bu ürün hakkında birkaç kelime yazın.",
    sending: "Değerlendirmeniz gönderiliyor…",
    writing: {
      show: "Yazma ipucu göster",
      skip: "İpucunu atla",
      feature: "Ürünü kullanırken neler fark ettiniz?",
      duration: "Ne kadar süreyle veya ne sıklıkta kullandınız?",
      durationTerms: ["dakika", "saat", "gün", "hafta", " ay", "yıl"],
    },
    tryAgain: "Tekrar dene",
    checkReceipt: "Yorumun durumunu kontrol et",
    pendingReceipt: "Yorumun alındığını henüz doğrulayamıyoruz. Daha sonra tekrar kontrol edin.",
    recovered: "Bu kontrol dosya yüklemez veya dosyaların durumunu doğrulamaz.",
    waiting: "Bekleniyor…",
    uploading: "Yükleniyor…",
    added: "Eklendi",
    stillSent: "Değerlendirmeniz yine de gönderildi.",
    removeFile: "{name} dosyasını kaldır",
    photosOnly: "Bu mağaza yalnızca fotoğraf kabul ediyor.",
    unsupportedType: "{name}: bu dosya türü desteklenmiyor.",
    tooLarge: "{name} dosyası {size} sınırından büyük.",
    limitPhotos: {
      one: "En fazla {count} fotoğraf ekleyebilirsiniz.",
      other: "En fazla {count} fotoğraf ekleyebilirsiniz.",
    },
    limitVideos: {
      one: "En fazla {count} video ekleyebilirsiniz.",
      other: "En fazla {count} video ekleyebilirsiniz.",
    },
  },
  unsubscribe: {
    confirmTitle: "Değerlendirme isteği e-postalarından çıkmak istiyor musunuz?",
    confirmBody:
      "Bu mağazadan verdiğiniz siparişleri değerlendirmenizi isteyen e-postalar artık size gönderilmeyecek.",
    doneTitle: "Abonelikten çıktınız",
    doneBody: "Bu mağazadan artık değerlendirme isteği e-postası almayacaksınız.",
    invalidTitle: "Bu bağlantı çalışmıyor",
    invalidBody:
      "Abonelikten çıkma bağlantısı geçerli değil veya süresi dolmuş. En yeni e-postayı açıp tekrar deneyin.",
    button: "Abonelikten çık",
  },
};

const EMAIL_TR: EmailStrings = {
  subject: "{{storeName}} siparişiniz nasıldı?",
  reminderSubject: "Küçük bir hatırlatma: değerlendirmenizi {{storeName}} ile paylaşın",
  lastReminderSubject: "Son hatırlatma: {{storeName}} siparişiniz nasıldı?",
  heading: "Bizi nasıl buldunuz?",
  intro: "Son siparişinizle ilgili dürüst görüşlerinizi paylaşın.",
  cta: "Değerlendirme yazın",
  tapStar: "Değerlendirmenize başlamak için bir yıldıza dokunun.",
  reviewItem: "Bu ürünü değerlendirin",
  rewardTitle: "Teşekkür hediyemiz hakkında",
  receivingBecause: "Bu e-postayı {store} mağazasından sipariş verdiğiniz için alıyorsunuz.",
  unsubscribe: "Abonelikten çık",
  postalMissing: "Posta adresi belirtilmemiş",
  fallbackStore: "mağazamız",
  fallbackProduct: "siparişiniz",
  starTitle: "5 üzerinden {rating}",
};

/** Every user-visible string of the hosted form, its script messages and the unsubscribe page. */
export const FORM_STRINGS: Readonly<Record<Locale, FormStrings>> = {
  en: FORM_EN,
  es: FORM_ES,
  fr: FORM_FR,
  de: FORM_DE,
  it: FORM_IT,
  pt: FORM_PT,
  nl: FORM_NL,
  sv: FORM_SV,
  da: FORM_DA,
  no: FORM_NO,
  fi: FORM_FI,
  pl: FORM_PL,
  ja: FORM_JA,
  ko: FORM_KO,
  zh: FORM_ZH,
  ar: FORM_AR,
  he: FORM_HE,
  tr: FORM_TR,
};

/** Default copy and fixed chrome of the review-request email. */
export const EMAIL_STRINGS: Readonly<Record<Locale, EmailStrings>> = {
  en: EMAIL_EN,
  es: EMAIL_ES,
  fr: EMAIL_FR,
  de: EMAIL_DE,
  it: EMAIL_IT,
  pt: EMAIL_PT,
  nl: EMAIL_NL,
  sv: EMAIL_SV,
  da: EMAIL_DA,
  no: EMAIL_NO,
  fi: EMAIL_FI,
  pl: EMAIL_PL,
  ja: EMAIL_JA,
  ko: EMAIL_KO,
  zh: EMAIL_ZH,
  ar: EMAIL_AR,
  he: EMAIL_HE,
  tr: EMAIL_TR,
};
