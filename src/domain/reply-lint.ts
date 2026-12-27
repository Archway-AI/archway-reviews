// FTC 16 CFR 465.7(a) merchant reply lint (DESIGN-reviews.md §5.1, §5.3).
// Applies equally to public and private replies. A hit requires explicit lead override.
import { foldForChecks } from "./text-fold.ts";

export type ReplyLintRule = "legal_threat" | "public_accusation" | "conditional_incentive";

export interface ReplyLintHit {
  readonly rule: ReplyLintRule;
  readonly match: string;
}

export interface ReplyLintResult {
  readonly clean: boolean;
  readonly hits: readonly ReplyLintHit[];
}

const MODIFY = String.raw`(?:remove|delete|change|update|edit|take\s+down|retract)`;
const STAR = String.raw`[\u2605\u2606\u2b50]`;
const RATING_SCALE = String.raw`\s?(?:\/|out\sof)\s?(?:5|five)`;
const RATING_STARS = String.raw`\s?(?:[-\u2012-\u2014\u2212]\s?)?stars?|\s?${STAR}`;
const RATING = String.raw`(?:(?:[1-5](?:\.[0-9]+)?|one|two|three|four|five)(?:${RATING_SCALE}(?:${RATING_STARS})?|${RATING_STARS})|${STAR}{1,5})`;
const FILLER = String.raw`(?:(?:${RATING}|[a-z0-9](?:[a-z0-9'-]*[a-z0-9])?)\s+){0,2}?`;

const RULES: readonly { readonly rule: ReplyLintRule; readonly re: RegExp }[] = [
  {
    rule: "legal_threat",
    re: /\b(lawsuit\w*|su(?:e|ing)\s+you|legal\s+action|attorney\w*|lawyer\w*|cease\s+and\s+desist|defamation|court\s+action|take\s+legal)/i,
  },
  {
    rule: "public_accusation",
    re: /\b(you\s+are\s+lying|this\s+is\s+a\s+lie|you'?re\s+a\s+liar|you\s+lied|liar\w*|fraudster\w*|scammer\w*|fake\s+review\w*|fabricat\w*\s+review\w*)/i,
  },
  {
    rule: "conditional_incentive",
    re: new RegExp(
      String.raw`\b(${MODIFY}\s+(?:your|the|this|that)\s+(?:review|rating)|(?:if|once|when|after)\s+you\s+${MODIFY}\s+(?:your|the|this|that|an?)\s+${FILLER}(?:reviews?|ratings?|stars?|feedback|scores?)|in\s+exchange\s+for\s+(?:a\s+)?(?:refund|coupon|discount|gift|credit|replacement))\b`,
      "i",
    ),
  },
];

const REVIEW_CHANGE = new RegExp(
  String.raw`\b${MODIFY}\w*\s+(?:to\s+)?(?:your|their|the|this|that|an?)\s+${FILLER}(?:review|rating)s?\b`,
  "i",
);
const REMEDY = /\b(?:refund|coupon|discount|gift|credit|replacement|voucher|cashback)s?\b/i;

// foldForChecks removes accents and readings collapses runs of whitespace.
// Match phrases directed at the reviewer. "Demanda" can just mean demand.
function spanishPhrases(...phrases: string[]) {
  return new RegExp("\\b(?:" + phrases.join("|") + ")\\b", "gi");
}

const SPANISH: Record<ReplyLintRule, RegExp> = {
  legal_threat: spanishPhrases(
    "(?:te|le|lo|la|les|os) (?:demandare(?:mos)?|denunciare(?:mos)?|(?:voy|vamos) a (?:demandar|denunciar))",
    "(?:voy|vamos) a (?:demandar|denunciar)(?:te|le|lo|la|les|os)",
    "(?:te|le|lo|la|les|os) llevare(?:mos)? (?:a juicio|a los tribunales)",
    "(?:iniciar|emprender|tomar|ejercer)e(?:mos)? (?:acciones|medidas) legales",
    "(?:voy|vamos) a (?:iniciar|emprender|tomar|ejercer) (?:acciones|medidas) legales",
    "(?:presentare|interpondre|pondre)(?:mos)? (?:una )?(?:demanda|denuncia)",
    "(?:voy|vamos) a (?:presentar|interponer|poner) (?:una )?(?:demanda|denuncia)",
    "nos veremos en (?:los tribunales|el juzgado)",
    "(?:nuestr[oa]s?|mis?) abogad[oa]s? (?:se pondran? en contacto (?:contigo|con usted)|(?:te|le) contactaran?)",
  ),
  public_accusation: spanishPhrases(
    "(?:eres|usted es|es usted|sois|ustedes son) (?:un(?:a|os|as)? )?(?:mentiros[oa]s?|estafador(?:a|es|as)?)",
    "(?:estas|usted (?:nos )?esta|esta usted|estais|ustedes estan) mintiendo",
    "mientes|usted miente|mentiste|has mentido|deja de mentir",
    "(?:esto|eso|(?:tu|su) (?:resena|comentario|opinion)) es una mentira",
    "(?:tu|su|esta) (?:resena|opinion|valoracion|critica) es (?:completamente |totalmente )?(?:falsa|inventada|fabricada|fraudulenta)",
    "(?:esta|esa) es una resena falsa",
    "(?:tu|su|este) comentario es (?:falso|inventado|fabricado|fraudulento)",
  ),
  conditional_incentive: spanishPhrases(
    "(?:(?:cambi|borr|retir|elimin|quit|edit|mejor)(?:a[rsnd]?|e[ns]?)|(?:actualiz|modific)a[rsnd]?|(?:actualic|modifiqu)e[ns]?|sub(?:ir|e[sn]?|a[sn]?)) " +
      "(?:tu|su|la|esta|esa|una|el|este|ese|un) (?:(?:mala|mal|negativa|negativo) )?" +
      "(?:resena|opinion|valoracion|calificacion|puntuacion|comentario|critica)",
  ),
};
const SPANISH_BENEFIT =
  /\b(?:reembols(?:os?|amos|are(?:mos)?)|devolucion(?:es)?|descuentos?|cupon(?:es)?|regalos?|creditos?|reemplazos?|vale de compra|devolv(?:emos|ere(?:mos)?) (?:el|tu|su) dinero)\b/i;
const DENIAL = /\b(?:no|nunca|jamas|tampoco) (?:nos |decimos que |creemos que )?$/i;
const NO_CHANGE_REQUIRED = new RegExp(
  "\\b(?:no|nunca|jamas) (?:(?:te|le|les|se) )?" +
    "(?:exig(?:imos|iremos|e)|ped(?:imos|iremos)|solicit(?:amos|aremos)|oblig(?:amos|aremos) a|" +
    "necesita[sn]?|debe[sn]?|tiene[sn]? (?:por )?que|hay que|hace falta|es necesario|es obligatorio|" +
    "depende de|esta condicionad[oa] a|requiere) (?:que )?$",
  "i",
);
const UNCONDITIONAL_BENEFIT =
  /\b(?:aunque|(?:incluso|aun) si|independientemente de (?:que|si)) (?:no )?(?:pued[ae][sn]? )?$/i;

function optionalEdit(before: string, after: string) {
  if (NO_CHANGE_REQUIRED.test(before) || UNCONDITIONAL_BENEFIT.test(before)) return true;
  // "Sin retirar" may waive a requirement or withhold the benefit.
  if (/\bsin (?:que |tener que |necesidad de )?$/i.test(before)) {
    return !/\bno (?:[a-z]+ ){1,6}sin /i.test(before) && !/^,? no /i.test(after);
  }
  if (
    /\bsi puede[sn]? $/i.test(before) ||
    /^ (?:a cambio de|para recibir|para obtener) /i.test(after)
  )
    return false;
  return /\b(?:puede[sn]?|libre de|si (?:quiere|desea|decide)s?) $/i.test(before);
}

function spanishMatch(rule: ReplyLintRule, text: string): string | undefined {
  for (const match of text.matchAll(SPANISH[rule])) {
    const before = text.slice(Math.max(0, match.index - 80), match.index);
    if (rule !== "conditional_incentive") {
      if (!DENIAL.test(before)) return match[0];
      continue;
    }
    // A refund and an optional edit can appear together. Require a nearby
    // benefit, and never return the intervening customer text in a hit.
    const end = match.index + match[0].length;
    const after = text.slice(end, end + 120);
    if (optionalEdit(before, after)) continue;
    const benefit = SPANISH_BENEFIT.exec(before) ?? SPANISH_BENEFIT.exec(after);
    if (benefit) return match[0] + " … " + benefit[0];
  }
}

const SEPARATOR_BETWEEN_LETTERS = /(?<=\p{L})[-._/\\]+(?=\p{L})/gu;
const SPACE_RUN = /\s+/g;

function readings(body: string): readonly string[] {
  const folded = foldForChecks(body).replace(SPACE_RUN, " ");
  const spaced = folded.replace(SEPARATOR_BETWEEN_LETTERS, " ");
  return spaced === folded ? [folded] : [spaced, folded.replace(SEPARATOR_BETWEEN_LETTERS, "")];
}

export function lintMerchantReply(body: string): ReplyLintResult {
  const hits: ReplyLintHit[] = [];
  const texts = readings(body);
  for (const { rule, re } of RULES) {
    const match =
      texts.map((text) => re.exec(text)?.[0]).find(Boolean) ??
      texts.map((text) => spanishMatch(rule, text)).find(Boolean);
    if (match) hits.push({ rule, match });
  }
  if (!hits.some((hit) => hit.rule === "conditional_incentive")) {
    for (const text of texts) {
      const change = REVIEW_CHANGE.exec(text)?.[0];
      const remedy = REMEDY.exec(text)?.[0];
      if (change && remedy) {
        hits.push({ rule: "conditional_incentive", match: `${change} … ${remedy}` });
        break;
      }
    }
  }
  return { clean: hits.length === 0, hits };
}
