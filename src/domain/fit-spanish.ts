import type { FitSignal } from "./fit-evidence.ts";
import { isSafeAiExcerpt } from "./qa-and-ai.ts";

const footwear =
  /^(?:(?:(?:el|este|mi) )?(?:zapato|calzado|mocasín|botín|zueco)|(?:(?:los|estos|mis) )?(?:zapatos|tenis|mocasines|botines|zuecos)|(?:(?:la|esta|mi) )?(?:bota|zapatilla|sandalia|deportiva|bailarina|alpargata)|(?:(?:las|estas|mis) )?(?:botas|zapatillas|sandalias|deportivas|bailarinas|alpargatas))(?= |$)/;
const fitArea =
  /^(?:(?:(?:la|esta|mi) )?(?:horma|puntera|parte delantera|zona de los dedos)|de ancho|en (?:la puntera|el antepi[eé]|la zona de los dedos))(?= |$)/;
const normalWidth =
  /^(?:(?:(?:el|de) )?ancho|la anchura) (?:(?:es|son|me quedan?|me van?) )?(?:bien|perfect[oa]s?|correct[oa]s?|normal(?:es)?|est[aá]ndar|regular|medio|(?:el|la) (?:habitual|de siempre))$/;
const directLength =
  /^(?:(?:de largo|el largo|la longitud) (?:es |son |me quedan? |me van? )?(?:bien|perfect[oa]s?|correct[oa]s?|normal)|me quedan? bien de largo)$/;
const pressure =
  /^me aprietan? (?:(?:en )?los dedos|en los laterales del pie|por (?:los|ambos) lados|a los lados|a la altura de los dedos|en la puntera|en el antepi[eé]|en la zona de los dedos)$/;
const widthLocation =
  / (?:de ancho|de horma|en la puntera|en el antepi[eé]|en la zona de los dedos|en la parte central|en la punta|a la altura de los dedos|por delante|a los lados|a mitad del pie)$/;
const relativeWidth = /^(?:el ancho|la anchura) es (menor|mayor) de lo normal$/;

// A neighboring sentence is safe to omit only when its entire meaning is known.
const appearance =
  /^(?:(?:me gust[aó]|me encant[aó])(?: mucho)? (?:el (?:diseño|color|material|acabado)|la (?:suela|calidad|piel))|(?:el (?:color|diseño|material|acabado)|la (?:suela|piel|calidad)) es (?:muy )?(?:bonit[oa]|precios[oa]|flexible|suave|buen[oa]|excelente))$/;
const delivery =
  /^(?:(?:el envío|la entrega) (?:fue|ha sido) (?:muy )?(?:rápid[oa]|puntual)|(?:el paquete |el pedido )?(?:llegó|llegaron) (?:ayer|hoy|a tiempo|(?:muy )?(?:rápido|bien)))$/;
const wear =
  /^(?:(?:los|las) (?:estrené|usé|probé) (?:ayer|hoy|esta mañana|todo el día)|son (?:muy )?cómod[oa]s)$/;

function isContext(text: string) {
  return appearance.test(text) || delivery.test(text) || wear.test(text);
}

function signalFor(clause: string, pairedArea = false): FitSignal | null {
  // A compact description can name the shoe and its last without a verb.
  const last = /^(?:(?:son|es) )?(.+?) de horma (.+)$/.exec(clause);
  if (last && footwear.exec(last[1]!)?.[0] === last[1]) clause = "son de horma " + last[2];
  const areaOf = /^(la puntera|la horma|el ancho|la anchura) de (.+)$/.exec(clause);
  if (areaOf) {
    const object = areaOf[2]!;
    const shoe = footwear.exec(object);
    if (shoe) clause = areaOf[1] + object.slice(shoe[0].length);
  }
  if (/^me sobra (?:mucho |bastante |un poco de )?espacio a los lados del pie$/.test(clause))
    return "wide";
  if (normalWidth.test(clause)) return "standard";
  if (/^de ancho me aprietan?(?: mucho| bastante| demasiado)?$/.test(clause)) return "narrow";
  if (
    /^me sobra (?:mucho |bastante |un poco )?de ancho en (?:los|ambos|los dos) (?:zapatos|tenis)$/.test(
      clause,
    )
  )
    return "wide";
  const comparison = relativeWidth.exec(clause);
  if (comparison) return comparison[1] === "menor" ? "narrow" : "wide";

  const exclamation = /^qu[eé] (estrech|angost|anch)[oa]s? (?:es|son|vienen?) (.+)$/.exec(clause);
  if (exclamation) {
    const subject = exclamation[2]!;
    if (footwear.exec(subject)?.[0] !== subject && fitArea.exec(subject)?.[0] !== subject)
      return null;
    return exclamation[1] === "anch" ? "wide" : "narrow";
  }
  const area = fitArea.exec(clause) ?? (pairedArea ? /^(?:en )?el talón(?= )/.exec(clause) : null);
  const subject = area ?? footwear.exec(clause);
  const predicate = subject ? clause.slice(subject[0].length + 1) : clause;
  if (area?.[0].startsWith("en ") && /^me aprietan?$/.test(predicate)) return "narrow";
  if (!area && pressure.test(predicate)) return "narrow";
  if (/^me (?:quedan?|van?) (?:bien|perfect[oa]s?) de ancho$/.test(predicate)) return "standard";
  if (
    subject &&
    /^tienen? (?:un ancho|una horma) (?:normal|est[aá]ndar|medio|regular)$/.test(predicate)
  )
    return "standard";

  // An omitted shoe noun needs an explicit fit area, as in "me quedan anchas de horma".
  const location =
    widthLocation.exec(predicate) ??
    (subject || pairedArea ? / en el talón$/.exec(predicate) : null);
  if (!subject && !location && !/^(?:son|es|me quedan?) de (?:horma|ancho) /.test(predicate))
    return null;
  const verb = /^(?:es|son|(?:me )?(?:vienen?|quedan?|resultan?)|tienen? (?:una|la) horma) /.exec(
    predicate,
  );
  if (!area && !verb && !(pairedArea && location)) return null;
  const description = predicate.slice(verb?.[0].length ?? 0, location?.index);
  if (/^de (?:ancho|horma) (?:normal|est[aá]ndar|medio|regular)$/.test(description))
    return "standard";
  const width =
    /^(?:de horma )?(?:(?:muy|bien|algo|bastante|demasiado|un poco) )?(estrech|angost|anch|ampli)[oa]s?(?: para (?:m[ií]|mis pies))?$/.exec(
      description,
    );
  if (!width) return null;
  if (width[1] === "ampli" && !area && !location && !clause.includes(" horma ")) return null;
  return width[1] === "estrech" || width[1] === "angost" ? "narrow" : "wide";
}

export function spanishFitExcerpts(body: string) {
  const found = new Map<FitSignal, string>();
  if (!/(?:estrech|angost|anch|ampli|aprieta|horma|sobra)/i.test(body)) return found;
  let hasContext = false;
  let packageMentioned = false;
  let separateObject = false;
  for (const quote of body.trim().split(/(?<=[.!?])\s+/u)) {
    if (quote.length > 240) return new Map<FitSignal, string>();
    const parts = quote.split(/,? (?:pero|y) |[,;] /i);
    const clauses = parts.map((part) =>
      part
        .toLowerCase()
        .replace(/^¡/, "")
        .replace(/[.!]$/, "")
        .replace(/^(?:para|a) m[ií] /, "")
        .replace(/^(la puntera|la horma|el ancho|la anchura) del /, "$1 de el "),
    );
    const contextIndex = clauses.length <= 2 ? clauses.findIndex(isContext) : -1;
    if (contextIndex >= 0) hasContext = true;
    const first = clauses[0]!;
    const tried = first.replace(/^me probé /, "").replace(/ (?:esta mañana|ayer|hoy)$/, "");
    const triedShoes = first.startsWith("me probé ") && footwear.exec(tried)?.[0] === tried;
    const shoe = footwear.exec(first)?.[0];
    if (clauses.length > 1) {
      // A shoe can be named before or after the fit claim. Never combine different products.
      let subject: string | undefined;
      for (const clause of clauses) {
        for (const word of clause.split(" ")) {
          if (!footwear.test(word)) continue;
          if (subject && subject !== word) return new Map<FitSignal, string>();
          subject = word;
        }
      }
    }
    const side = shoe && /^ (izquierd|derech)([oa]) /.exec(first.slice(shoe.length));
    const pairedArea =
      clauses.length === 2 && (!!shoe || fitArea.test(first) || widthLocation.test(first));
    for (const [index, clause] of clauses.entries()) {
      if (index === contextIndex) {
        // A later subjectless adjective can refer to the package or a separate component.
        if (/^el (?:paquete|pedido) /.test(clause)) packageMentioned = true;
        if (appearance.test(clause) || delivery.test(clause)) separateObject = true;
        continue;
      }
      if (directLength.test(clause)) continue;
      if (separateObject && /^(?:(?:para|a) m[ií] )?(?:es|viene|queda|resulta) /.test(clause))
        return new Map<FitSignal, string>();
      if (
        packageMentioned &&
        !footwear.test(clause) &&
        !/(?:^| )(?:me|puntera|horma|antepi[eé]|dedos)(?: |$)/.test(clause)
      )
        return new Map<FitSignal, string>();
      if (triedShoes && index === 0 && clauses.length === 2) continue;
      let observation = clause;
      if (triedShoes && index === 1 && /^me quedan? /.test(clause))
        observation = tried + " " + clause;
      if (shoe && side && index === 0) observation = clause.replace(side[0], " ");
      if (shoe && side && index === 1) {
        const opposite = (side[1] === "derech" ? "izquierd" : "derech") + side[2];
        const article = side[2] === "o" ? "el" : "la";
        const prefix = (footwear.exec(clause)?.[0] ?? article) + " " + opposite + " ";
        if (clause.startsWith(prefix)) observation = shoe + " " + clause.slice(prefix.length);
      }
      if (
        index === 1 &&
        /^puedo mover (?:bien )?los dedos$/.test(clause) &&
        signalFor(first) === "wide"
      )
        continue;
      const pairedHeel =
        index === 0 && first.startsWith("el talón ") && /^(?:la )?puntera /.test(clauses[1] ?? "");
      const direction = signalFor(observation, pairedHeel || (index === 1 && pairedArea));
      if (!direction) return new Map<FitSignal, string>();
      if (!found.has(direction)) found.set(direction, contextIndex >= 0 ? parts[index]! : quote);
    }
    if (!isSafeAiExcerpt(quote)) return new Map<FitSignal, string>();
  }
  // Never turn mixed feedback into a one-sided citation.
  if (hasContext && found.size > 1) return new Map<FitSignal, string>();
  return found;
}
