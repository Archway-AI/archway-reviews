import type { FitSignal } from "./fit-evidence.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";

// A correction anywhere in a review can invalidate an otherwise complete sentence.
const correction =
  /\b(?:me equivoqu[eé]|me confund[ií]|me retracto|retiro lo dicho|me corrijo|rectifico|correcci[oó]n|quise decir|mentira|broma|fue un error|no es (?:as[ií]|cierto|verdad)|no lo (?:es|son)|en realidad no|no estoy (?:de acuerdo|segur[oa])|tal vez|quiz[aá]s?)(?![\p{L}\p{M}\p{N}])/iu;
const differentProduct =
  /\b(?:otr[oa]s? (?:par|calzado|zapatos?|botas?|sandalias?|zapatillas?|deportivas?|tenis|producto|modelo)|(?:calzado|zapatos?|botas?|sandalias?|zapatillas?|deportivas?|tenis|par|modelo|producto) anterior(?:es)?|(?:talla|par|modelo|producto) equivocad[oa]|no corresponde (?:a|al))(?![\p{L}\p{M}\p{N}])/iu;
const footwear =
  /^(?:(?:el|este|mi) (?:zapato|calzado)|(?:los|estos|mis) (?:zapatos|tenis)|(?:la|esta|mi) (?:bota|zapatilla|sandalia|deportiva)|(?:las|estas|mis) (?:botas|zapatillas|sandalias|deportivas))(?= |$)/;
const fitArea = /^(?:la|esta|mi) (?:horma|puntera|parte delantera)(?= |$)/;
const normalWidth =
  /^(?:el ancho|la anchura) es (?:perfect[oa]|normal|est[aá]ndar|(?:el|la) habitual)$/;
const relativeWidth = /^(?:el ancho|la anchura) es (menor|mayor) de lo normal$/;

function signalFor(sentence: string): FitSignal | null {
  if (normalWidth.test(sentence)) return "standard";
  const comparison = relativeWidth.exec(sentence);
  if (comparison) return comparison[1] === "menor" ? "narrow" : "wide";

  const exclamation = /^qu[eé] (estrech|angost|anch)[oa]s? (?:es|son) (.+)$/.exec(sentence);
  if (exclamation) {
    const subject = exclamation[2]!;
    if (footwear.exec(subject)?.[0] !== subject && fitArea.exec(subject)?.[0] !== subject)
      return null;
    return exclamation[1] === "anch" ? "wide" : "narrow";
  }
  const area = fitArea.exec(sentence);
  const subject = area ?? footwear.exec(sentence);
  if (!subject) return null;
  const predicate = sentence.slice(subject[0].length + 1);
  if (!area && /^me aprietan (?:los dedos|en los laterales del pie)$/.test(predicate))
    return "narrow";
  const verb = /^(?:es|son|me quedan?|tienen? una horma) /.exec(predicate);
  if (!verb) return null;
  const description = predicate.slice(verb[0].length);
  if (/^de ancho (?:normal|est[aá]ndar)$/.test(description)) return "standard";
  const width =
    /^(?:de horma )?(?:(?:muy|algo|bastante|demasiado|un poco) )?(estrech|angost|anch|ampli)[oa]s?(?: para m[ií]| de ancho)?$/.exec(
      description,
    );
  if (!width) return null;
  if (width[1] === "ampli" && !area && !sentence.includes(" horma ")) return null;
  return width[1] === "estrech" || width[1] === "angost" ? "narrow" : "wide";
}

export function spanishFitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  if (!/(?:estrech|angost|anch|ampli|aprietan)/i.test(body)) return found;
  const context = body.normalize("NFC").replace(/\s+/gu, " ");
  if (correction.test(context) || differentProduct.test(context)) return found;
  for (const sentence of body.split(/(?<=[.!?])\s+/u)) {
    const quote = sentence.trim();
    if (!quote || quote.length > 240) continue;
    // Only cite complete affirmative statements. Never include arbitrary trailing text.
    const statement = quote.toLowerCase().replace(/^¡/, "").replace(/[.!]$/, "");
    const direction = signalFor(statement);
    if (direction && !found.has(direction) && isSafeAiExcerpt(quote)) found.set(direction, quote);
  }
  return found;
}
