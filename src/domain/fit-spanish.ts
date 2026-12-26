import type { FitSignal } from "./fit-evidence.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";

// A nearby retraction or a reference to a different pair can change a complete sentence.
const differentContext =
  /\b(?:me equivoqu[eé]|me retracto|es mentira|no estoy segur[oa]|tal vez|quiz[aá]s?|en realidad no|quise decir|me corrijo|no es (?:cierto|verdad)|otr[oa]s? (?:par|zapatos?|botas?|sandalias?|zapatillas?|producto)|(?:zapatos?|botas?|sandalias?|zapatillas?|par) anterior(?:es)?|(?:talla|par|producto) equivocad[oa])(?:\s|[.,;:!?]|$)/i;
const product =
  /^(?:(?:el|este|mi) zapato (?:es|me queda)|(?:los|estos|mis) zapatos (?:son|me quedan)|(?:la|esta|mi) (?:bota|zapatilla|sandalia|horma|puntera) (?:es|me queda)|(?:las|estas|mis) (?:botas|zapatillas|sandalias) (?:son|me quedan)) /;
const toePressure =
  /^(?:los zapatos|estos zapatos|(?:las|estas) (?:botas|zapatillas|sandalias)) me aprietan los dedos$/;
const normalWidth = /^(?:el ancho|la anchura) es (?:perfect[oa]|normal|est[aá]ndar)$/;

function signalFor(sentence: string): FitSignal | null {
  if (normalWidth.test(sentence)) return "standard";
  if (toePressure.test(sentence)) return "narrow";
  const subject = product.exec(sentence);
  if (!subject) return null;
  const description = sentence.slice(subject[0].length);
  if (/^de ancho (?:normal|est[aá]ndar)$/.test(description)) return "standard";
  const width =
    /^(?:(?:muy|algo|bastante|demasiado|un poco) )?(estrech|anch|ampli)[oa]s?(?: para m[ií]| de ancho)?$/.exec(
      description,
    );
  if (!width) return null;
  if (width[1] === "ampli" && !/ (?:horma|puntera) /.test(sentence)) return null;
  return width[1] === "estrech" ? "narrow" : "wide";
}

export function spanishFitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  if (!/(?:estrech|anch|ampli|aprietan)/i.test(body) || differentContext.test(body)) return found;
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
