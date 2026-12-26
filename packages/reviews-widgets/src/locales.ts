// Widget strings for the 18 storefront locales. Self-contained on purpose: this package is packed
// and installed on its own, so it mirrors the core locale primitives (src/domain/locales.ts)
// instead of importing them. A test keeps the two lists in step.

export const WIDGET_LOCALES = [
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

export type WidgetLocale = (typeof WIDGET_LOCALES)[number];

const LOCALE_SET: ReadonlySet<string> = new Set(WIDGET_LOCALES);

export function isWidgetLocale(value: unknown): value is WidgetLocale {
  return typeof value === "string" && LOCALE_SET.has(value);
}

// Deprecated or macro-language subtags that BCP-47 input still carries in the wild.
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = { nb: "no", nn: "no", iw: "he" };

/**
 * Normalizes a BCP-47 tag ("pt-BR", "nb", "iw", "zh-Hant", "zh_TW") to a supported widget locale.
 * Anything unsupported or malformed resolves to "en".
 */
export function resolveWidgetLocale(tag: unknown): WidgetLocale {
  if (typeof tag !== "string") return "en";
  const clean = tag.trim().replaceAll("_", "-");
  if (!/^[A-Za-z]{2}(?:-[A-Za-z0-9]{1,8})*$/.test(clean) || clean.length > 35) return "en";
  const primary = clean.slice(0, 2).toLowerCase();
  const language = LANGUAGE_ALIASES[primary] ?? primary;
  return isWidgetLocale(language) ? language : "en";
}

export type WidgetDirection = "ltr" | "rtl";

export function widgetDirection(locale: string): WidgetDirection {
  return locale === "ar" || locale === "he" ? "rtl" : "ltr";
}

/**
 * Keys of the storefront chrome strings the theme writes as `data-archway-i18n`
 * (`archway_reviews.widget.*` in the theme locale files). `t()` in elements/i18n.ts reads only these.
 */
export const I18N_KEYS = [
  "reviews",
  "questions",
  "write_review",
  "ask_question",
  "verified_buyer",
  "helpful",
  "report",
  "report_load_error",
  "report_prompt",
  "report_submit",
  "report_group",
  "report_sent",
  "report_error",
  "report_spam",
  "report_abusive",
  "report_personal_info",
  "report_fake",
  "report_unrelated",
  "show_original",
  "translate",
  "ai_topics",
  "ai_summary",
  "show_more",
  "search_placeholder",
  "with_media",
  "verified_only",
  "all_variants",
  "all",
  "clear_filters",
  "no_matches",
  "attribute_limit",
  "remove_filter",
  "filter_by",
  "free_product",
  "store_response",
  "no_reviews",
] as const;

export type I18nKey = (typeof I18N_KEYS)[number];

/** Text for each CLDR plural category. `other` is required and is the fallback. */
export interface PluralForms {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

/**
 * Every user-visible string the widgets render. `{count}`, `{rating}` and `{language}` are
 * placeholders. JSON-LD prefixes are deliberately absent: they are machine-read and stay English.
 */
export interface WidgetStrings {
  readonly noReviewsYet: string;
  /** Placeholder `{rating}`. */
  readonly starsLabel: string;
  readonly reviewCount: PluralForms;
  readonly noPublishedReviews: string;
  readonly anonymous: string;
  readonly verifiedBuyer: string;
  readonly incentivizedReview: string;
  readonly customerReviewPhoto: string;
  readonly aiSummaryHeading: string;
  /** Falls back to `reviewCount`. Only English overrides it, to keep its legacy output. */
  readonly aiSummaryReviews?: PluralForms;
  readonly positiveThemes: string;
  readonly criticalThemes: string;
  readonly buyerAttributes: string;
  readonly questionsAndAnswers: string;
  readonly merchant: string;
  readonly loadMoreReviews: string;
  /** Label of the insider disclosure note (FTC 16 CFR 465 "material connection"). */
  readonly materialConnection: string;
  /** Joins a disclosure label to its note. */
  readonly labelSeparator: string;
  readonly noteVerifiedBuyer: string;
  readonly noteMaterialConnection: string;
  readonly noteIncentivized: string;
  readonly acrossVariants: PluralForms;
  readonly verifiedCount: PluralForms;
  readonly sharedFromOtherStores: string;
  /** Placeholder `{language}`. */
  readonly translatedFrom: string;
  readonly viewOriginal: string;
  readonly machineTranslated: string;
}

export const WIDGET_STRINGS: Record<WidgetLocale, WidgetStrings> = {
  en: {
    noReviewsYet: "No reviews yet",
    starsLabel: "{rating} out of 5 stars",
    reviewCount: { one: "{count} review", other: "{count} reviews" },
    noPublishedReviews: "No published reviews yet.",
    anonymous: "Anonymous",
    verifiedBuyer: "Verified Buyer",
    incentivizedReview: "Incentivized Review",
    customerReviewPhoto: "Customer review photo",
    aiSummaryHeading: "AI review summary",
    aiSummaryReviews: { other: "{count} reviews" },
    positiveThemes: "Positive themes",
    criticalThemes: "Critical themes",
    buyerAttributes: "Buyer attributes",
    questionsAndAnswers: "Questions and answers",
    merchant: "Merchant",
    loadMoreReviews: "Load more reviews",
    materialConnection: "Material connection",
    labelSeparator: ": ",
    noteVerifiedBuyer: "the reviewer bought this item from this store.",
    noteMaterialConnection:
      "labelled reviews come from employees or others connected to the brand (FTC 16 CFR 465).",
    noteIncentivized: "the reviewer received an incentive that did not depend on their rating.",
    acrossVariants: { one: "across {count} variant", other: "across {count} variants" },
    verifiedCount: { other: "{count} verified" },
    sharedFromOtherStores: "Includes reviews shared from our other stores",
    translatedFrom: "Translated from {language}",
    viewOriginal: "View original",
    machineTranslated: "Machine-translated by AI",
  },
  es: {
    noReviewsYet: "Aún no hay reseñas",
    starsLabel: "{rating} de 5 estrellas",
    reviewCount: { one: "{count} reseña", other: "{count} reseñas" },
    noPublishedReviews: "Todavía no hay reseñas publicadas.",
    anonymous: "Anónimo",
    verifiedBuyer: "Comprador verificado",
    incentivizedReview: "Reseña con incentivo",
    customerReviewPhoto: "Foto de la reseña del cliente",
    aiSummaryHeading: "Resumen de reseñas con IA",
    positiveThemes: "Temas positivos",
    criticalThemes: "Temas críticos",
    buyerAttributes: "Atributos de los compradores",
    questionsAndAnswers: "Preguntas y respuestas",
    merchant: "Vendedor",
    loadMoreReviews: "Cargar más reseñas",
    materialConnection: "Vínculo material",
    labelSeparator: ": ",
    noteVerifiedBuyer: "el autor de la reseña compró este artículo en esta tienda.",
    noteMaterialConnection:
      "las reseñas etiquetadas proceden de empleados u otras personas vinculadas a la marca (FTC 16 CFR 465).",
    noteIncentivized:
      "el autor de la reseña recibió un incentivo que no dependía de su valoración.",
    acrossVariants: { one: "en {count} variante", other: "en {count} variantes" },
    verifiedCount: { one: "{count} verificada", other: "{count} verificadas" },
    sharedFromOtherStores: "Incluye reseñas compartidas de nuestras otras tiendas",
    translatedFrom: "Traducido del {language}",
    viewOriginal: "Ver original",
    machineTranslated: "Traducido automáticamente por IA",
  },
  fr: {
    noReviewsYet: "Aucun avis pour le moment",
    starsLabel: "{rating} sur 5 étoiles",
    reviewCount: { one: "{count} avis", other: "{count} avis" },
    noPublishedReviews: "Aucun avis publié pour le moment.",
    anonymous: "Anonyme",
    verifiedBuyer: "Acheteur vérifié",
    incentivizedReview: "Avis avec contrepartie",
    customerReviewPhoto: "Photo jointe à l’avis client",
    aiSummaryHeading: "Synthèse des avis par IA",
    positiveThemes: "Thèmes positifs",
    criticalThemes: "Thèmes critiques",
    buyerAttributes: "Attributs des acheteurs",
    questionsAndAnswers: "Questions et réponses",
    merchant: "Vendeur",
    loadMoreReviews: "Charger plus d’avis",
    materialConnection: "Lien d’intérêt",
    labelSeparator: " : ",
    noteVerifiedBuyer: "l’auteur de l’avis a acheté cet article dans cette boutique.",
    noteMaterialConnection:
      "les avis signalés proviennent d’employés ou d’autres personnes liées à la marque (FTC 16 CFR 465).",
    noteIncentivized: "l’auteur de l’avis a reçu une contrepartie qui ne dépendait pas de sa note.",
    acrossVariants: { one: "sur {count} variante", other: "sur {count} variantes" },
    verifiedCount: { one: "{count} vérifié", other: "{count} vérifiés" },
    sharedFromOtherStores: "Inclut des avis partagés par nos autres boutiques",
    translatedFrom: "Traduit (langue d’origine : {language})",
    viewOriginal: "Voir l’original",
    machineTranslated: "Traduit automatiquement par IA",
  },
  de: {
    noReviewsYet: "Noch keine Bewertungen",
    starsLabel: "{rating} von 5 Sternen",
    reviewCount: { one: "{count} Bewertung", other: "{count} Bewertungen" },
    noPublishedReviews: "Noch keine veröffentlichten Bewertungen.",
    anonymous: "Anonym",
    verifiedBuyer: "Verifizierter Käufer",
    incentivizedReview: "Bewertung mit Gegenleistung",
    customerReviewPhoto: "Foto aus der Kundenbewertung",
    aiSummaryHeading: "KI-Zusammenfassung der Bewertungen",
    positiveThemes: "Positive Themen",
    criticalThemes: "Kritische Themen",
    buyerAttributes: "Käufermerkmale",
    questionsAndAnswers: "Fragen und Antworten",
    merchant: "Händler",
    loadMoreReviews: "Weitere Bewertungen laden",
    materialConnection: "Wesentliche Verbindung",
    labelSeparator: ": ",
    noteVerifiedBuyer: "Die bewertende Person hat diesen Artikel in diesem Shop gekauft.",
    noteMaterialConnection:
      "Gekennzeichnete Bewertungen stammen von Mitarbeitenden oder anderen Personen mit Verbindung zur Marke (FTC 16 CFR 465).",
    noteIncentivized:
      "Die bewertende Person hat eine Gegenleistung erhalten, die nicht von ihrer Bewertung abhing.",
    acrossVariants: { one: "über {count} Variante", other: "über {count} Varianten" },
    verifiedCount: { other: "{count} verifiziert" },
    sharedFromOtherStores: "Enthält Bewertungen, die aus unseren anderen Shops übernommen wurden",
    translatedFrom: "Übersetzt aus: {language}",
    viewOriginal: "Original anzeigen",
    machineTranslated: "Maschinell von KI übersetzt",
  },
  it: {
    noReviewsYet: "Ancora nessuna recensione",
    starsLabel: "{rating} stelle su 5",
    reviewCount: { one: "{count} recensione", other: "{count} recensioni" },
    noPublishedReviews: "Non ci sono ancora recensioni pubblicate.",
    anonymous: "Anonimo",
    verifiedBuyer: "Acquirente verificato",
    incentivizedReview: "Recensione incentivata",
    customerReviewPhoto: "Foto della recensione del cliente",
    aiSummaryHeading: "Riepilogo delle recensioni generato dall’IA",
    positiveThemes: "Temi positivi",
    criticalThemes: "Temi critici",
    buyerAttributes: "Caratteristiche degli acquirenti",
    questionsAndAnswers: "Domande e risposte",
    merchant: "Venditore",
    loadMoreReviews: "Carica altre recensioni",
    materialConnection: "Legame rilevante",
    labelSeparator: ": ",
    noteVerifiedBuyer: "l’autore della recensione ha acquistato questo articolo in questo negozio.",
    noteMaterialConnection:
      "le recensioni contrassegnate provengono da dipendenti o da altre persone legate al marchio (FTC 16 CFR 465).",
    noteIncentivized:
      "l’autore della recensione ha ricevuto un incentivo che non dipendeva dalla sua valutazione.",
    acrossVariants: { one: "su {count} variante", other: "su {count} varianti" },
    verifiedCount: { one: "{count} verificata", other: "{count} verificate" },
    sharedFromOtherStores: "Include recensioni condivise dai nostri altri negozi",
    translatedFrom: "Tradotto dalla lingua originale: {language}",
    viewOriginal: "Mostra originale",
    machineTranslated: "Tradotto automaticamente dall’IA",
  },
  pt: {
    noReviewsYet: "Ainda não há avaliações",
    starsLabel: "{rating} de 5 estrelas",
    reviewCount: { one: "{count} avaliação", other: "{count} avaliações" },
    noPublishedReviews: "Ainda não há avaliações publicadas.",
    anonymous: "Anônimo",
    verifiedBuyer: "Comprador verificado",
    incentivizedReview: "Avaliação com incentivo",
    customerReviewPhoto: "Foto da avaliação do cliente",
    aiSummaryHeading: "Resumo das avaliações por IA",
    positiveThemes: "Temas positivos",
    criticalThemes: "Temas críticos",
    buyerAttributes: "Atributos dos compradores",
    questionsAndAnswers: "Perguntas e respostas",
    merchant: "Lojista",
    loadMoreReviews: "Carregar mais avaliações",
    materialConnection: "Vínculo material",
    labelSeparator: ": ",
    noteVerifiedBuyer: "o autor da avaliação comprou este item nesta loja.",
    noteMaterialConnection:
      "as avaliações identificadas vêm de funcionários ou de outras pessoas ligadas à marca (FTC 16 CFR 465).",
    noteIncentivized: "o autor da avaliação recebeu um incentivo que não dependia da sua nota.",
    acrossVariants: { one: "em {count} variante", other: "em {count} variantes" },
    verifiedCount: { one: "{count} verificada", other: "{count} verificadas" },
    sharedFromOtherStores: "Inclui avaliações compartilhadas de nossas outras lojas",
    translatedFrom: "Traduzido do {language}",
    viewOriginal: "Ver original",
    machineTranslated: "Traduzido automaticamente por IA",
  },
  nl: {
    noReviewsYet: "Nog geen beoordelingen",
    starsLabel: "{rating} van de 5 sterren",
    reviewCount: { one: "{count} beoordeling", other: "{count} beoordelingen" },
    noPublishedReviews: "Er zijn nog geen gepubliceerde beoordelingen.",
    anonymous: "Anoniem",
    verifiedBuyer: "Geverifieerde koper",
    incentivizedReview: "Beoordeling met tegenprestatie",
    customerReviewPhoto: "Foto bij klantbeoordeling",
    aiSummaryHeading: "AI-samenvatting van beoordelingen",
    positiveThemes: "Positieve thema’s",
    criticalThemes: "Kritische thema’s",
    buyerAttributes: "Kenmerken van kopers",
    questionsAndAnswers: "Vragen en antwoorden",
    merchant: "Verkoper",
    loadMoreReviews: "Meer beoordelingen laden",
    materialConnection: "Materiële band",
    labelSeparator: ": ",
    noteVerifiedBuyer: "de beoordelaar heeft dit artikel in deze winkel gekocht.",
    noteMaterialConnection:
      "gelabelde beoordelingen zijn afkomstig van medewerkers of anderen die verbonden zijn aan het merk (FTC 16 CFR 465).",
    noteIncentivized:
      "de beoordelaar ontving een tegenprestatie die niet afhing van de gegeven beoordeling.",
    acrossVariants: { one: "voor {count} variant", other: "voor {count} varianten" },
    verifiedCount: { other: "{count} geverifieerd" },
    sharedFromOtherStores: "Bevat beoordelingen die zijn gedeeld vanuit onze andere winkels",
    translatedFrom: "Vertaald uit het {language}",
    viewOriginal: "Origineel bekijken",
    machineTranslated: "Automatisch vertaald door AI",
  },
  sv: {
    noReviewsYet: "Inga recensioner än",
    starsLabel: "{rating} av 5 stjärnor",
    reviewCount: { one: "{count} recension", other: "{count} recensioner" },
    noPublishedReviews: "Inga publicerade recensioner än.",
    anonymous: "Anonym",
    verifiedBuyer: "Verifierad köpare",
    incentivizedReview: "Recension mot belöning",
    customerReviewPhoto: "Kundens recensionsbild",
    aiSummaryHeading: "AI-sammanfattning av recensioner",
    positiveThemes: "Positiva teman",
    criticalThemes: "Kritiska teman",
    buyerAttributes: "Köparattribut",
    questionsAndAnswers: "Frågor och svar",
    merchant: "Säljare",
    loadMoreReviews: "Visa fler recensioner",
    materialConnection: "Väsentlig koppling",
    labelSeparator: ": ",
    noteVerifiedBuyer: "recensenten köpte den här varan i den här butiken.",
    noteMaterialConnection:
      "märkta recensioner kommer från anställda eller andra som har en koppling till varumärket (FTC 16 CFR 465).",
    noteIncentivized: "recensenten fick en förmån som inte berodde på betyget.",
    acrossVariants: { one: "för {count} variant", other: "för {count} varianter" },
    verifiedCount: { one: "{count} verifierad", other: "{count} verifierade" },
    sharedFromOtherStores: "Inkluderar recensioner som delas från våra andra butiker",
    translatedFrom: "Översatt från {language}",
    viewOriginal: "Visa original",
    machineTranslated: "Maskinöversatt av AI",
  },
  da: {
    noReviewsYet: "Ingen anmeldelser endnu",
    starsLabel: "{rating} ud af 5 stjerner",
    reviewCount: { one: "{count} anmeldelse", other: "{count} anmeldelser" },
    noPublishedReviews: "Der er endnu ingen offentliggjorte anmeldelser.",
    anonymous: "Anonym",
    verifiedBuyer: "Verificeret køber",
    incentivizedReview: "Anmeldelse mod belønning",
    customerReviewPhoto: "Kundens anmeldelsesbillede",
    aiSummaryHeading: "AI-resumé af anmeldelser",
    positiveThemes: "Positive temaer",
    criticalThemes: "Kritiske temaer",
    buyerAttributes: "Køberattributter",
    questionsAndAnswers: "Spørgsmål og svar",
    merchant: "Forhandler",
    loadMoreReviews: "Indlæs flere anmeldelser",
    materialConnection: "Væsentlig forbindelse",
    labelSeparator: ": ",
    noteVerifiedBuyer: "anmelderen har købt varen i denne butik.",
    noteMaterialConnection:
      "mærkede anmeldelser kommer fra ansatte eller andre med tilknytning til mærket (FTC 16 CFR 465).",
    noteIncentivized: "anmelderen modtog en fordel, som ikke afhang af vurderingen.",
    acrossVariants: { one: "på tværs af {count} variant", other: "på tværs af {count} varianter" },
    verifiedCount: { other: "{count} verificerede" },
    sharedFromOtherStores: "Inkluderer anmeldelser delt fra vores andre butikker",
    translatedFrom: "Oversat fra {language}",
    viewOriginal: "Se original",
    machineTranslated: "Maskinoversat af AI",
  },
  no: {
    noReviewsYet: "Ingen anmeldelser ennå",
    starsLabel: "{rating} av 5 stjerner",
    reviewCount: { one: "{count} anmeldelse", other: "{count} anmeldelser" },
    noPublishedReviews: "Ingen publiserte anmeldelser ennå.",
    anonymous: "Anonym",
    verifiedBuyer: "Verifisert kjøper",
    incentivizedReview: "Anmeldelse mot belønning",
    customerReviewPhoto: "Kundens anmeldelsesbilde",
    aiSummaryHeading: "AI-oppsummering av anmeldelser",
    positiveThemes: "Positive temaer",
    criticalThemes: "Kritiske temaer",
    buyerAttributes: "Kjøperegenskaper",
    questionsAndAnswers: "Spørsmål og svar",
    merchant: "Selger",
    loadMoreReviews: "Last inn flere anmeldelser",
    materialConnection: "Vesentlig tilknytning",
    labelSeparator: ": ",
    noteVerifiedBuyer: "anmelderen kjøpte denne varen i denne butikken.",
    noteMaterialConnection:
      "merkede anmeldelser kommer fra ansatte eller andre med tilknytning til merkevaren (FTC 16 CFR 465).",
    noteIncentivized: "anmelderen mottok en fordel som ikke var avhengig av vurderingen.",
    acrossVariants: { one: "på tvers av {count} variant", other: "på tvers av {count} varianter" },
    verifiedCount: { other: "{count} verifiserte" },
    sharedFromOtherStores: "Inkluderer anmeldelser delt fra våre andre butikker",
    translatedFrom: "Oversatt fra {language}",
    viewOriginal: "Se original",
    machineTranslated: "Maskinoversatt av AI",
  },
  fi: {
    noReviewsYet: "Ei vielä arvosteluja",
    starsLabel: "{rating} tähteä viidestä",
    reviewCount: { one: "{count} arvostelu", other: "{count} arvostelua" },
    noPublishedReviews: "Julkaistuja arvosteluja ei vielä ole.",
    anonymous: "Nimetön",
    verifiedBuyer: "Vahvistettu ostaja",
    incentivizedReview: "Palkkiota vastaan annettu arvostelu",
    customerReviewPhoto: "Asiakkaan arvostelukuva",
    aiSummaryHeading: "Tekoälyn tekemä yhteenveto arvosteluista",
    positiveThemes: "Myönteiset teemat",
    criticalThemes: "Kriittiset teemat",
    buyerAttributes: "Ostajien ominaisuudet",
    questionsAndAnswers: "Kysymykset ja vastaukset",
    merchant: "Myyjä",
    loadMoreReviews: "Lataa lisää arvosteluja",
    materialConnection: "Olennainen yhteys",
    labelSeparator: ": ",
    noteVerifiedBuyer: "arvostelija osti tuotteen tästä kaupasta.",
    noteMaterialConnection:
      "merkityt arvostelut ovat peräisin työntekijöiltä tai muilta tuotemerkkiin liittyviltä henkilöiltä (FTC 16 CFR 465).",
    noteIncentivized: "arvostelija sai edun, joka ei riippunut annetusta arvosanasta.",
    acrossVariants: { other: "{count} variantista" },
    verifiedCount: { one: "{count} vahvistettu", other: "{count} vahvistettua" },
    sharedFromOtherStores: "Sisältää muista myymälöistämme jaettuja arvosteluja",
    translatedFrom: "Käännetty (alkuperäinen kieli: {language})",
    viewOriginal: "Näytä alkuperäinen",
    machineTranslated: "Tekoälyn konekääntämä",
  },
  pl: {
    noReviewsYet: "Brak opinii",
    starsLabel: "{rating} na 5 gwiazdek",
    reviewCount: {
      one: "{count} opinia",
      few: "{count} opinie",
      many: "{count} opinii",
      other: "{count} opinii",
    },
    noPublishedReviews: "Brak opublikowanych opinii.",
    anonymous: "Anonim",
    verifiedBuyer: "Zweryfikowany kupujący",
    incentivizedReview: "Opinia w zamian za korzyść",
    customerReviewPhoto: "Zdjęcie z opinii klienta",
    aiSummaryHeading: "Podsumowanie opinii wygenerowane przez AI",
    positiveThemes: "Pozytywne motywy",
    criticalThemes: "Krytyczne motywy",
    buyerAttributes: "Cechy kupujących",
    questionsAndAnswers: "Pytania i odpowiedzi",
    merchant: "Sprzedawca",
    loadMoreReviews: "Wczytaj więcej opinii",
    materialConnection: "Istotny związek",
    labelSeparator: ": ",
    noteVerifiedBuyer: "autor opinii kupił ten produkt w tym sklepie.",
    noteMaterialConnection:
      "oznaczone opinie pochodzą od pracowników lub innych osób związanych z marką (FTC 16 CFR 465).",
    noteIncentivized: "autor opinii otrzymał korzyść, która nie zależała od wystawionej oceny.",
    acrossVariants: {
      one: "w {count} wariancie",
      few: "w {count} wariantach",
      many: "w {count} wariantach",
      other: "w {count} wariantach",
    },
    verifiedCount: {
      one: "{count} zweryfikowana",
      few: "{count} zweryfikowane",
      many: "{count} zweryfikowanych",
      other: "{count} zweryfikowanych",
    },
    sharedFromOtherStores: "Zawiera opinie udostępnione z naszych innych sklepów",
    translatedFrom: "Przetłumaczono (język oryginału: {language})",
    viewOriginal: "Pokaż oryginał",
    machineTranslated: "Przetłumaczone automatycznie przez AI",
  },
  ja: {
    noReviewsYet: "レビューはまだありません",
    starsLabel: "5つ星中{rating}",
    reviewCount: { other: "{count}件のレビュー" },
    noPublishedReviews: "公開されているレビューはまだありません。",
    anonymous: "匿名",
    verifiedBuyer: "購入確認済み",
    incentivizedReview: "インセンティブを受けたレビュー",
    customerReviewPhoto: "お客様のレビュー写真",
    aiSummaryHeading: "AIによるレビューの要約",
    positiveThemes: "好意的なテーマ",
    criticalThemes: "批判的なテーマ",
    buyerAttributes: "購入者の属性",
    questionsAndAnswers: "質問と回答",
    merchant: "販売者",
    loadMoreReviews: "さらにレビューを読み込む",
    materialConnection: "重要な利害関係",
    labelSeparator: "：",
    noteVerifiedBuyer: "レビュー投稿者がこのストアでこの商品を購入しました。",
    noteMaterialConnection:
      "ラベル付きのレビューは、従業員またはブランドと関係のある方によるものです（FTC 16 CFR 465）。",
    noteIncentivized: "レビュー投稿者は、評価に左右されないインセンティブを受け取りました。",
    acrossVariants: { other: "{count}種類のバリエーション全体" },
    verifiedCount: { other: "{count}件が購入確認済み" },
    sharedFromOtherStores: "他のストアから共有されたレビューを含みます",
    translatedFrom: "{language}から翻訳",
    viewOriginal: "原文を表示",
    machineTranslated: "AIによる機械翻訳",
  },
  ko: {
    noReviewsYet: "아직 리뷰가 없습니다",
    starsLabel: "5점 만점에 {rating}점",
    reviewCount: { other: "리뷰 {count}개" },
    noPublishedReviews: "게시된 리뷰가 아직 없습니다.",
    anonymous: "익명",
    verifiedBuyer: "구매 인증",
    incentivizedReview: "혜택을 받고 작성한 리뷰",
    customerReviewPhoto: "고객 리뷰 사진",
    aiSummaryHeading: "AI 리뷰 요약",
    positiveThemes: "긍정적인 주제",
    criticalThemes: "부정적인 주제",
    buyerAttributes: "구매자 특성",
    questionsAndAnswers: "질문과 답변",
    merchant: "판매자",
    loadMoreReviews: "리뷰 더 보기",
    materialConnection: "중대한 이해관계",
    labelSeparator: ": ",
    noteVerifiedBuyer: "리뷰 작성자가 이 스토어에서 이 상품을 구매했습니다.",
    noteMaterialConnection:
      "라벨이 표시된 리뷰는 직원 또는 브랜드와 관련된 사람이 작성한 것입니다(FTC 16 CFR 465).",
    noteIncentivized: "리뷰 작성자는 평점과 무관한 혜택을 받았습니다.",
    acrossVariants: { other: "{count}개 옵션 전체" },
    verifiedCount: { other: "{count}개 구매 인증" },
    sharedFromOtherStores: "다른 스토어에서 공유된 리뷰가 포함되어 있습니다",
    translatedFrom: "{language}에서 번역됨",
    viewOriginal: "원문 보기",
    machineTranslated: "AI 기계 번역",
  },
  zh: {
    noReviewsYet: "暂无评价",
    starsLabel: "满分 5 星，{rating} 星",
    reviewCount: { other: "{count} 条评价" },
    noPublishedReviews: "暂无已发布的评价。",
    anonymous: "匿名",
    verifiedBuyer: "已验证买家",
    incentivizedReview: "获得激励的评价",
    customerReviewPhoto: "买家评价图片",
    aiSummaryHeading: "AI 评价摘要",
    positiveThemes: "正面主题",
    criticalThemes: "负面主题",
    buyerAttributes: "买家属性",
    questionsAndAnswers: "问答",
    merchant: "商家",
    loadMoreReviews: "加载更多评价",
    materialConnection: "重大利益关系",
    labelSeparator: "：",
    noteVerifiedBuyer: "评价者在本店购买了该商品。",
    noteMaterialConnection: "带标签的评价来自员工或与品牌有关联的人员（FTC 16 CFR 465）。",
    noteIncentivized: "评价者获得了与其评分无关的激励。",
    acrossVariants: { other: "涵盖 {count} 个款式" },
    verifiedCount: { other: "{count} 条已验证" },
    sharedFromOtherStores: "包含来自我们其他店铺的共享评价",
    translatedFrom: "译自{language}",
    viewOriginal: "查看原文",
    machineTranslated: "由 AI 机器翻译",
  },
  ar: {
    noReviewsYet: "لا توجد تقييمات بعد",
    starsLabel: "{rating} من 5 نجوم",
    reviewCount: {
      zero: "{count} تقييم",
      one: "تقييم واحد",
      two: "تقييمان",
      few: "{count} تقييمات",
      many: "{count} تقييمًا",
      other: "{count} تقييم",
    },
    noPublishedReviews: "لا توجد تقييمات منشورة بعد.",
    anonymous: "مجهول",
    verifiedBuyer: "مشترٍ موثّق",
    incentivizedReview: "تقييم مقابل حافز",
    customerReviewPhoto: "صورة من تقييم العميل",
    aiSummaryHeading: "ملخص التقييمات بالذكاء الاصطناعي",
    positiveThemes: "المواضيع الإيجابية",
    criticalThemes: "المواضيع السلبية",
    buyerAttributes: "سمات المشترين",
    questionsAndAnswers: "الأسئلة والأجوبة",
    merchant: "التاجر",
    loadMoreReviews: "تحميل المزيد من التقييمات",
    materialConnection: "صلة جوهرية",
    labelSeparator: ": ",
    noteVerifiedBuyer: "اشترى صاحب التقييم هذا المنتج من هذا المتجر.",
    noteMaterialConnection:
      "التقييمات الموسومة صادرة عن موظفين أو أشخاص تربطهم صلة بالعلامة التجارية (FTC 16 CFR 465).",
    noteIncentivized: "تلقّى صاحب التقييم حافزًا لا يعتمد على تقييمه.",
    acrossVariants: {
      zero: "عبر {count} متغير",
      one: "عبر متغير واحد",
      two: "عبر متغيّرين",
      few: "عبر {count} متغيرات",
      many: "عبر {count} متغيرًا",
      other: "عبر {count} متغير",
    },
    verifiedCount: {
      zero: "{count} تقييم موثّق",
      one: "تقييم واحد موثّق",
      two: "تقييمان موثّقان",
      few: "{count} تقييمات موثّقة",
      many: "{count} تقييمًا موثّقًا",
      other: "{count} تقييم موثّق",
    },
    sharedFromOtherStores: "يتضمن تقييمات مشتركة من متاجرنا الأخرى",
    translatedFrom: "تُرجم من {language}",
    viewOriginal: "عرض النص الأصلي",
    machineTranslated: "ترجمة آلية بالذكاء الاصطناعي",
  },
  he: {
    noReviewsYet: "אין ביקורות עדיין",
    starsLabel: "{rating} מתוך 5 כוכבים",
    reviewCount: {
      one: "ביקורת אחת",
      two: "{count} ביקורות",
      many: "{count} ביקורות",
      other: "{count} ביקורות",
    },
    noPublishedReviews: "אין עדיין ביקורות שפורסמו.",
    anonymous: "אנונימי",
    verifiedBuyer: "קונה מאומת",
    incentivizedReview: "ביקורת בתמורה להטבה",
    customerReviewPhoto: "תמונה מביקורת של לקוח",
    aiSummaryHeading: "סיכום ביקורות באמצעות בינה מלאכותית",
    positiveThemes: "נושאים חיוביים",
    criticalThemes: "נושאים ביקורתיים",
    buyerAttributes: "מאפייני קונים",
    questionsAndAnswers: "שאלות ותשובות",
    merchant: "מוכר",
    loadMoreReviews: "טעינת ביקורות נוספות",
    materialConnection: "קשר מהותי",
    labelSeparator: ": ",
    noteVerifiedBuyer: "הביקורת נכתבה על ידי מי שרכש את הפריט הזה בחנות זו.",
    noteMaterialConnection:
      "ביקורות מסומנות מגיעות מעובדים או מאחרים הקשורים למותג (FTC 16 CFR 465).",
    noteIncentivized: "הביקורת נכתבה על ידי מי שקיבל הטבה שאינה תלויה בדירוג שנתן.",
    acrossVariants: { other: "על פני {count} גרסאות" },
    verifiedCount: { one: "ביקורת אחת מאומתת", other: "{count} מאומתות" },
    sharedFromOtherStores: "כולל ביקורות ששותפו מהחנויות האחרות שלנו",
    translatedFrom: "תורגם מ־{language}",
    viewOriginal: "הצגת המקור",
    machineTranslated: "תרגום מכונה באמצעות בינה מלאכותית",
  },
  tr: {
    noReviewsYet: "Henüz yorum yok",
    starsLabel: "5 üzerinden {rating} yıldız",
    reviewCount: { other: "{count} yorum" },
    noPublishedReviews: "Henüz yayınlanmış yorum yok.",
    anonymous: "Anonim",
    verifiedBuyer: "Doğrulanmış alıcı",
    incentivizedReview: "Teşvikli yorum",
    customerReviewPhoto: "Müşteri yorumu fotoğrafı",
    aiSummaryHeading: "Yapay zekâ yorum özeti",
    positiveThemes: "Olumlu temalar",
    criticalThemes: "Eleştirel temalar",
    buyerAttributes: "Alıcı özellikleri",
    questionsAndAnswers: "Sorular ve cevaplar",
    merchant: "Satıcı",
    loadMoreReviews: "Daha fazla yorum yükle",
    materialConnection: "Maddi bağlantı",
    labelSeparator: ": ",
    noteVerifiedBuyer: "yorumu yazan kişi bu ürünü bu mağazadan satın aldı.",
    noteMaterialConnection:
      "etiketli yorumlar çalışanlardan veya markayla bağlantılı diğer kişilerden gelir (FTC 16 CFR 465).",
    noteIncentivized: "yorumu yazan kişi, verdiği puana bağlı olmayan bir teşvik aldı.",
    acrossVariants: { other: "{count} varyant genelinde" },
    verifiedCount: { other: "{count} doğrulanmış" },
    sharedFromOtherStores: "Diğer mağazalarımızdan paylaşılan yorumları içerir",
    translatedFrom: "{language} dilinden çevrildi",
    viewOriginal: "Orijinali göster",
    machineTranslated: "Yapay zekâ ile makine çevirisi",
  },
};

// The BCP-47 tag Intl uses for each locale. English keeps "en-US" so its numbers never change.
// Arabic is pinned to Latin digits so displayed numbers match the data attributes.
const INTL_TAGS: Readonly<Record<WidgetLocale, string>> = {
  en: "en-US",
  es: "es",
  fr: "fr",
  de: "de",
  it: "it",
  pt: "pt-BR",
  nl: "nl",
  sv: "sv",
  da: "da",
  no: "nb",
  fi: "fi",
  pl: "pl",
  ja: "ja",
  ko: "ko",
  zh: "zh-CN",
  ar: "ar-u-nu-latn",
  he: "he",
  tr: "tr",
};

/** Whole number, grouped for the locale ("9,412" in en, "9.412" in de). */
export function formatWidgetNumber(value: number, locale: WidgetLocale): string {
  return value.toLocaleString(INTL_TAGS[locale]);
}

/** One decimal place ("4.5" in en, "4,5" in de). English keeps `toFixed(1)` exactly. */
export function formatWidgetDecimal(value: number, locale: WidgetLocale): string {
  if (locale === "en") return value.toFixed(1);
  return value.toLocaleString(INTL_TAGS[locale], {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/** Replaces `{name}` placeholders. Values are inserted as-is; the caller escapes the result. */
export function fillWidgetTemplate(template: string, values: Readonly<Record<string, string>>) {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

const PLURAL_RULES = new Map<WidgetLocale, Intl.PluralRules>();

/**
 * Picks the plural form for `count` with `Intl.PluralRules` and fills `{count}` with `display`.
 * A category the locale lacks falls back to `other`.
 */
export function pluralizeWidget(
  forms: PluralForms,
  count: number,
  locale: WidgetLocale,
  display: string,
): string {
  let rules = PLURAL_RULES.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(INTL_TAGS[locale]);
    PLURAL_RULES.set(locale, rules);
  }
  const category = rules.select(count);
  return fillWidgetTemplate(forms[category] ?? forms.other, { count: display });
}

/** A language's name in the widget locale ("es" in "de" -> "Spanisch"); the uppercase code if unknown. */
export function widgetLanguageName(language: string, locale: WidgetLocale): string {
  try {
    const name = new Intl.DisplayNames([INTL_TAGS[locale]], { type: "language" }).of(language);
    if (name && name.toLowerCase() !== language.toLowerCase()) return name;
  } catch {
    // Malformed code or no ICU data for the locale: fall through to the code.
  }
  return language.toUpperCase();
}
