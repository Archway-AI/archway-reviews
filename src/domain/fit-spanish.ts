import type { FitSignal } from "./fit-evidence.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";

const footwear =
  /^(?:(?:el|este|mi) (?:zapato|calzado)|(?:los|estos|mis) (?:zapatos|tenis)|(?:la|esta|mi) (?:bota|zapatilla|sandalia|deportiva)|(?:las|estas|mis) (?:botas|zapatillas|sandalias|deportivas))(?= |$)/;
const fitArea = /^(?:la|esta|mi) (?:horma|puntera|parte delantera)(?= |$)/;
const normalWidth =
  /^(?:el ancho|la anchura) es (?:perfect[oa]|normal|est[aá]ndar|(?:el|la) habitual)$/;
const relativeWidth = /^(?:el ancho|la anchura) es (menor|mayor) de lo normal$/;

function signalFor(clause: string): FitSignal | null {
  if (normalWidth.test(clause)) return "standard";
  const comparison = relativeWidth.exec(clause);
  if (comparison) return comparison[1] === "menor" ? "narrow" : "wide";

  const exclamation = /^qu[eé] (estrech|angost|anch)[oa]s? (?:es|son) (.+)$/.exec(clause);
  if (exclamation) {
    const subject = exclamation[2]!;
    if (footwear.exec(subject)?.[0] !== subject && fitArea.exec(subject)?.[0] !== subject)
      return null;
    return exclamation[1] === "anch" ? "wide" : "narrow";
  }
  const area = fitArea.exec(clause);
  const subject = area ?? footwear.exec(clause);
  if (!subject) return null;
  const predicate = clause.slice(subject[0].length + 1);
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
  if (width[1] === "ampli" && !area && !clause.includes(" horma ")) return null;
  return width[1] === "estrech" || width[1] === "angost" ? "narrow" : "wide";
}

export function spanishFitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  if (!/(?:estrech|angost|anch|ampli|aprietan)/i.test(body)) return found;
  // A detached claim can omit its own retraction. Require direct evidence throughout.
  for (const quote of body.trim().split(/(?<=[.!?])\s+/u)) {
    if (quote.length > 240) return new Map<FitSignal, string>();
    const statement = quote.toLowerCase().replace(/^¡/, "").replace(/[.!]$/, "");
    for (const clause of statement.split(/,? (?:pero|y) |[,;] /)) {
      const direction = signalFor(clause);
      if (!direction) return new Map<FitSignal, string>();
      if (!found.has(direction)) found.set(direction, quote);
    }
    if (!isSafeAiExcerpt(quote)) return new Map<FitSignal, string>();
  }
  return found;
}
