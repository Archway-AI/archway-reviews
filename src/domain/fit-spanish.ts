import type { FitSignal } from "./fit-evidence.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";

const footwear =
  /^(?:(?:el|este|mi) (?:zapato|calzado)|(?:los|estos|mis) (?:zapatos|tenis)|(?:la|esta|mi) (?:bota|zapatilla|sandalia|deportiva)|(?:las|estas|mis) (?:botas|zapatillas|sandalias|deportivas))(?= |$)/;
const fitArea =
  /^(?:(?:(?:la|esta|mi) )?(?:horma|puntera|parte delantera|zona de los dedos)|de ancho|en (?:la puntera|el antepi[eé]|la zona de los dedos))(?= |$)/;
const normalWidth =
  /^(?:(?:(?:el|de) )?ancho|la anchura) (?:(?:es|son|me quedan?|me van?) )?(?:bien|perfect[oa]s?|correct[oa]s?|normal(?:es)?|est[aá]ndar|regular|medio|(?:el|la) (?:habitual|de siempre))$/;
const directLength =
  /^(?:(?:de largo|el largo|la longitud) (?:es |son |me quedan? )?(?:bien|perfect[oa]s?|correct[oa]s?|normal)|me quedan? bien de largo)$/;
const pressure =
  /^me aprietan? (?:(?:en )?los dedos|en los laterales del pie|a los lados|a la altura de los dedos|en la puntera|en el antepi[eé]|en la zona de los dedos)$/;
const widthLocation =
  / (?:de ancho|de horma|en la puntera|en el antepi[eé]|en la zona de los dedos|a la altura de los dedos|por delante)$/;
const relativeWidth = /^(?:el ancho|la anchura) es (menor|mayor) de lo normal$/;

function signalFor(clause: string): FitSignal | null {
  if (normalWidth.test(clause)) return "standard";
  if (/^de ancho me aprietan?$/.test(clause)) return "narrow";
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
  const predicate = subject ? clause.slice(subject[0].length + 1) : clause;
  if (!area && pressure.test(predicate)) return "narrow";
  if (/^me (?:quedan?|van?) (?:bien|perfect[oa]s?) de ancho$/.test(predicate)) return "standard";
  if (subject && /^tienen? un ancho (?:normal|est[aá]ndar|medio|regular)$/.test(predicate))
    return "standard";

  // An omitted shoe noun needs an explicit fit area, as in "me quedan anchas de horma".
  const location = widthLocation.exec(predicate);
  if (!subject && !location) return null;
  const verb = /^(?:es|son|vienen?|(?:me )?(?:quedan?|resultan?)|tienen? (?:una|la) horma) /.exec(
    predicate,
  );
  if (!area && !verb) return null;
  const description = predicate.slice(verb?.[0].length ?? 0, location?.index);
  if (/^de ancho (?:normal|est[aá]ndar|medio|regular)$/.test(description)) return "standard";
  const width =
    /^(?:de horma )?(?:(?:muy|algo|bastante|demasiado|un poco) )?(estrech|angost|anch|ampli)[oa]s?(?: para (?:m[ií]|mis pies))?$/.exec(
      description,
    );
  if (!width) return null;
  if (width[1] === "ampli" && !area && !location && !clause.includes(" horma ")) return null;
  return width[1] === "estrech" || width[1] === "angost" ? "narrow" : "wide";
}

export function spanishFitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  if (!/(?:estrech|angost|anch|ampli|aprieta)/i.test(body)) return found;
  // A detached claim can omit its own retraction. Require direct evidence throughout.
  for (const quote of body.trim().split(/(?<=[.!?])\s+/u)) {
    if (quote.length > 240) return new Map<FitSignal, string>();
    const statement = quote.toLowerCase().replace(/^¡/, "").replace(/[.!]$/, "");
    for (const clause of statement.split(/,? (?:pero|y) |[,;] /)) {
      if (directLength.test(clause)) continue;
      const direction = signalFor(clause);
      if (!direction) return new Map<FitSignal, string>();
      if (!found.has(direction)) found.set(direction, quote);
    }
    if (!isSafeAiExcerpt(quote)) return new Map<FitSignal, string>();
  }
  return found;
}
