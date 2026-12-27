import { expect, it } from "vitest";
import { FIT_PERIOD, fitExcerpts, merchantFitReport } from "../../src/domain/fit-evidence.ts";
import { spanishWidthLabels, spanishCompoundLabels } from "../support/fit-spanish-labels.ts";

it.each(spanishWidthLabels)("checks the complete Spanish statement %s", (body, signal) => {
  expect([...fitExcerpts(body, "es")]).toEqual(signal ? [[signal, body]] : []);
});

it.each(spanishCompoundLabels)("keeps the full context of %s", (body, signals) => {
  expect([...fitExcerpts(body, "es")]).toEqual(signals.map((signal) => [signal, body]));
});

it("withholds earlier evidence when a later compound sentence is too long", () => {
  const long = "La horma es estrecha y ".repeat(12) + "la puntera es ancha.";
  expect([...fitExcerpts("El ancho es normal. " + long, "es")]).toEqual([]);
});

it.each([
  "La horma es estrecha. Perdón, me refería al modelo anterior.",
  "Las botas son estrechas. Rectifico, no lo son.",
  "El zapato es estrecho. No es así, fue un error.",
  "La horma es estrecha. Hablaba de otro calzado.",
  "La horma es estrecha. Me confundí de modelo.",
  "La horma es estrecha. Retiro lo dicho.",
  "La horma es estrecha. Corrección: me quedan bien.",
  "La horma es estrecha. Me equivoqué…",
  "Las botas son estrechas. Me equivoque\u0301…",
  "El zapato es ancho. No estoy segura…",
  "La puntera es estrecha. No estoy   de acuerdo.",
  "La puntera es amplia. ¡Era una broma!",
  "La horma es estrecha. Me refería a otro modelo.",
  "Los zapatos son anchos. Esta reseña no corresponde a este producto.",
  "Las botas son estrechas. Me equivoqué de producto.",
  "La horma es estrecha. Hablaba de otro par.",
  "La puntera es estrecha. Me retracto.",
  "La horma es estrecha. Es mentira.",
  "Estas botas son estrechas. No estoy segura.",
  "El zapato es estrecho. Tal vez.",
  "La puntera es amplia. Quizás.",
  "Me refiero al par anterior. La horma es estrecha.",
  "Hablo de otras sandalias. Las sandalias son anchas.",
  "Compré la talla equivocada. Las botas son estrechas.",
  "Las botas son estrechas. En realidad no.",
  "Me refiero a los zapatos anteriores. La horma es estrecha.",
])("abstains when a correction changes the context in %s", (body) => {
  expect([...fitExcerpts(body, "es")]).toEqual([]);
});

it.each([
  "Mi dirección es calle Sol. La puntera es muy estrecha. La horma es ancha.",
  "El zapato es ancho. No hagan caso a lo de antes.",
  "La horma es estrecha. ¡Error de talla! Era otro envío.",
  "La horma es estrecha. La puntera es amplia. El color es precioso.",
  "El ancho es normal. Escribe a persona@example.org. Las sandalias son estrechas.",
  "La puntera es estrecha. ¿La horma es ancha?",
  "La horma es estrecha. " + "a".repeat(241),
])("withholds all Spanish claims if another sentence is inconclusive in %s", (body) => {
  expect([...fitExcerpts(body, "es")]).toEqual([]);
});

it("retains verbatim opposing observations once per signal when every sentence is direct", () => {
  const narrow = "La puntera es muy estrecha.";
  const wide = "La horma es ancha.";
  const body = `  ${narrow} La horma es estrecha. ${wide}  `;
  expect([...fitExcerpts(body, "es")]).toEqual([
    ["narrow", narrow],
    ["wide", wide],
  ]);
  expect([...fitExcerpts(body)]).toEqual([]);
});

it("excludes retracted statements from product and variant alerts across both periods", () => {
  const corrections = [
    "La horma es estrecha. Dejo sin efecto mi opinión anterior.",
    "Las botas son estrechas. Anulo todo el comentario.",
    "El zapato es estrecho. Ignoren la primera frase.",
  ];
  const period = (offset: number) =>
    Array.from({ length: 10 }, (_, index) => ({
      id: String(offset + index),
      revision: 1,
      variantId: "azul",
      body: corrections[index] ?? "Me gusta el color.",
    }));
  const report = merchantFitReport(period(0), period(10), FIT_PERIOD * 3, "es");
  expect(report.recurringNarrowFit).toBe(false);
  expect(report.recurringVariants).toEqual([]);
  for (const window of [report.current, report.previous]) {
    expect(window).toMatchObject({ sampled: 10, matched: 0, citations: [] });
  }
});

it.each([
  ["Los tenis son angostos.", "narrow"],
  ["Estos tenis me aprietan en los laterales del pie.", "narrow"],
  ["¡Qué anchas son estas sandalias!", "wide"],
  ["¡Qué angosta es la puntera!", "narrow"],
  ["Mis botas son angostas de ancho.", "narrow"],
  ["El calzado tiene una horma estrecha.", "narrow"],
  ["El zapato tiene una horma ancha.", "wide"],
  ["Estas deportivas son de horma amplia.", "wide"],
  ["La parte delantera es ancha.", "wide"],
  ["La anchura es la habitual.", "standard"],
  ["El ancho es menor de lo normal.", "narrow"],
  ["La anchura es mayor de lo normal.", "wide"],
] as const)("reports direct footwear descriptions verbatim in %s", (body, signal) => {
  expect([...fitExcerpts(body, "es")]).toEqual([[signal, body]]);
});

it.each([
  "¡Qué ancha es la caja!",
  "¡Qué anchas son estas sandalias según mi amiga!",
  "Los tenis no son angostos.",
  "El zapato tiene una horma ancha según el fabricante.",
  "La parte delantera de la caja es ancha.",
  "La caja tiene una horma estrecha.",
  "Estas deportivas son amplias.",
  "El calzado es angosto de talón.",
])("rejects indirect or ambiguous descriptions in %s", (body) => {
  expect([...fitExcerpts(body, "es")]).toEqual([]);
});

it.each([
  ["La horma me resulta un poco estrecha.", "narrow"],
  ["Las zapatillas me quedan estrechas por delante.", "narrow"],
  ["Estos zapatos me aprietan a los lados.", "narrow"],
  ["Me aprietan los dedos.", "narrow"],
  ["La bota me aprieta en el antepié.", "narrow"],
  ["Las botas me aprietan en los dedos.", "narrow"],
  ["Los zapatos son demasiado estrechos para mis pies.", "narrow"],
  ["Me quedan demasiado angostas en la puntera.", "narrow"],
  ["La puntera me queda muy estrecha.", "narrow"],
  ["Horma estrecha.", "narrow"],
  ["Las botas vienen estrechas de horma.", "narrow"],
  ["El zapato tiene la horma angosta.", "narrow"],
  ["De ancho me aprietan.", "narrow"],
  ["Me aprietan a la altura de los dedos.", "narrow"],
  ["La zona de los dedos es amplia.", "wide"],
  ["Los zapatos me quedan anchos a la altura de los dedos.", "wide"],
  ["Me quedan muy anchas de horma.", "wide"],
  ["En el antepié son demasiado anchas.", "wide"],
  ["Puntera muy amplia.", "wide"],
  ["El ancho me queda bien.", "standard"],
  ["De ancho me quedan perfectas.", "standard"],
  ["Los zapatos me quedan bien de ancho.", "standard"],
  ["Ancho normal.", "standard"],
  ["El ancho es correcto.", "standard"],
  ["Ancho regular.", "standard"],
  ["Las sandalias son de ancho medio.", "standard"],
  ["Me van bien de ancho.", "standard"],
  ["De ancho me van bien.", "standard"],
  ["Me quedan bien de largo pero de ancho me aprietan.", "narrow"],
  ["La anchura es la de siempre.", "standard"],
  ["Las botas tienen un ancho normal.", "standard"],
  ["Horma de ancho estándar.", "standard"],
  ["De largo me quedan bien, pero de ancho son muy estrechas.", "narrow"],
  ["El largo es correcto y el ancho es normal.", "standard"],
] as const)("returns verbatim Spanish fit evidence for %s", (body, direction) => {
  expect([...fitExcerpts(body, "es")]).toEqual([[direction, body]]);
  expect([...fitExcerpts(body)]).toEqual([]);
  expect([...fitExcerpts(body + " Rectifico lo que dije.", "es")]).toEqual([]);
});

it("preserves both directions across direct observations of width and length", () => {
  const body = "La horma me resulta ancha, pero me aprietan los dedos.";
  expect([...fitExcerpts(body, "es")]).toEqual([
    ["wide", body],
    ["narrow", body],
  ]);
  expect([...fitExcerpts("De largo me quedan bien.", "es")]).toEqual([]);
});

it.each([
  "Por delante son bonitos.",
  "La puntera me queda corta.",
  "Me aprietan los cordones.",
  "Me aprietan los dedos del guante.",
  "Me aprietan en el empeine.",
  "Me quedan muy estrechos.",
  "Me quedarían estrechos en la puntera.",
  "Me quedan anchos en el talón.",
  "De ancho tengo el pie normal.",
  "Me queda bien el color.",
  "Mis pies son de ancho normal.",
  "Ancho estándar según el anuncio.",
  "Mis zapatos anteriores eran de ancho medio.",
  "El ancho es correcto para otros compradores.",
  "No me aprietan en los dedos.",
  "Me van bien de ancho pero en otro modelo.",
  "Los zapatos vienen en dos anchos.",
  "El zapato tiene la horma angosta de mi par anterior.",
  "Las botas vienen con una caja estrecha.",
  "En el antepié quizá son anchas.",
  "El largo es correcto, pero no de ancho.",
  "La horma de mis otros zapatos es ancha.",
  "Horma ancha según la etiqueta.",
  "El ancho es el de siempre. Era otra talla.",
  "Me aprietan los dedos. Error de modelo.",
  "Me quedan anchas de horma, según mi pareja.",
  "Puntera amplia. Mi correo es prueba@example.invalid.",
  "De ancho me quedan bien. La dirección es calle Sol.",
  "La horma me resulta estrecha, pedido 123456.",
  "La bota me aprieta en el antepié. ¡Era una broma!",
])("requires direct Spanish fit evidence throughout %s", (body) => {
  expect([...fitExcerpts(body, "es")]).toEqual([]);
});

it.each([
  ["Me probé las botas y me quedan muy estrechas.", ["narrow"]],
  ["Me probé estos zapatos y me quedan anchos de horma.", ["wide"]],
  ["De largo me va bien, pero de ancho me aprieta mucho.", ["narrow"]],
  ["Me sobra un poco de ancho en los zapatos.", ["wide"]],
  ["La horma es amplia y puedo mover los dedos.", ["wide"]],
  ["Las zapatillas tienen una horma normal.", ["standard"]],
  ["El zapato izquierdo me queda estrecho y el derecho me queda ancho.", ["narrow", "wide"]],
  ["Me probé el vestido y me queda estrecho.", []],
  ["Me probé otras botas y me quedan estrechas.", []],
  ["Me sobran tres centímetros de largo.", []],
  ["Puedo mover los dedos.", []],
  ["El guante izquierdo me queda estrecho y el derecho me queda ancho.", []],
  ["Las botas tienen una horma normal según la tienda.", []],
  ["Me probé las botas y me quedan estrechas. Rectifico.", []],
  ["La horma es amplia y puedo mover bien los dedos. Teléfono 555-0123.", []],
  ["La horma es amplia y apenas puedo mover los dedos.", []],
] as const)("requires an unambiguous observation about the footwear in %s", (body, expected) => {
  const signals = fitExcerpts(body, "es");
  expect([...signals.keys()]).toEqual(expected);
  expect([...signals.values()].every((q) => q === body)).toBe(true);
});

it.each([
  ["El envío fue rápido.", "La puntera es estrecha.", "narrow"],
  ["Me encanta el diseño.", "Los zapatos me aprietan en los dedos.", "narrow"],
  ["Las estrené ayer.", "Estas botas me quedan algo anchas.", "wide"],
  ["La suela es flexible.", "Las zapatillas son de ancho normal.", "standard"],
  ["El color es bonito.", "El ancho de las botas es el habitual.", "standard"],
  ["Llegaron a tiempo.", "La puntera de estos zapatos es muy amplia.", "wide"],
  ["Me gusta mucho el material.", "Son de horma estrecha.", "narrow"],
  ["Las usé todo el día.", "El ancho me va perfecto.", "standard"],
  ["La entrega fue puntual.", "Me quedan de ancho normal.", "standard"],
  ["Son muy cómodas.", "La horma de las sandalias es ancha.", "wide"],
  ["El paquete llegó ayer.", "En la zona de los dedos me aprietan.", "narrow"],
] as const)("cites only the fit sentence alongside %s", (context, quote, direction) => {
  for (const body of [context + " " + quote, quote + " " + context]) {
    expect([...fitExcerpts(body, "es")]).toEqual([[direction, quote]]);
    expect([...fitExcerpts(body + " Me confundí de par.", "es")]).toEqual([]);
  }
});

it.each([
  "El envío fue rápido. La puntera es estrecha. Los zapatos son anchos.",
  "Las botas son estrechas. La suela es flexible. El ancho es normal.",
  "Me gusta el material. Las botas son estrechas. Era otro modelo.",
  "La entrega fue puntual. El ancho es normal según el vendedor.",
  "Llegaron a tiempo. La puntera de mis zapatos anteriores es amplia.",
  "La suela es flexible. La puntera de otros zapatos es estrecha.",
  "Me encanta el color. La horma es ancha. Mi teléfono es 555 111 2222.",
  "La horma es ancha. La entrega fue puntual en calle Luna.",
  "Llegaron ayer. La puntera no es estrecha.",
  "El color es bonito. El ancho de la caja es normal.",
  "Son muy cómodas. De largo me quedan bien.",
  "El material es suave. Me quedarían de ancho normal.",
  "La entrega fue puntual. Me aprietan los cordones.",
  "Las usé todo el día. La bota es ancha para mi hija.",
  "La suela es flexible. Cuando las tenga miraré si son de horma ancha.",
  "Me gusta el diseño, según mi amigo la puntera es amplia.",
  "La puntera es amplia. El material es suave pero rectifico mi valoración.",
  "Me gusta el diseño. El envío fue rápido.",
])("withholds ambiguous or unsupported mixed feedback in %s", (body) => {
  expect([...fitExcerpts(body, "es")]).toEqual([]);
});

it.each([
  ["Me gusta el color, pero la puntera es estrecha.", "la puntera es estrecha.", "narrow"],
  ["La horma es ancha y el material es suave.", "La horma es ancha", "wide"],
  ["La suela es flexible; el ancho es normal.", "el ancho es normal.", "standard"],
  ["El envío fue rápido. Para mí la horma es amplia.", "Para mí la horma es amplia.", "wide"],
  ["Llegaron ayer. Son de horma normal.", "Son de horma normal.", "standard"],
  ["La horma de ancho estándar.", "La horma de ancho estándar.", "standard"],
] as const)("cites a verbatim observation within %s", (body, quote, direction) => {
  expect([...fitExcerpts(body, "es")]).toEqual([[direction, quote]]);
  expect([...fitExcerpts(body + " No es así.", "es")]).toEqual([]);
});

it("counts mixed reviews once in merchant alerts and excludes retractions", () => {
  const quote = "La puntera es estrecha.";
  const period = (offset: number) =>
    Array.from({ length: 10 }, (_, index) => ({
      id: String(offset + index),
      revision: 1,
      variantId: "rojo",
      body:
        index < 3
          ? `La suela es flexible. ${quote} De ancho me aprietan.`
          : "La horma es estrecha. Llegaron ayer. Era otro modelo.",
    }));
  const report = merchantFitReport(period(0), period(10), FIT_PERIOD * 3, "es");
  expect(report.recurringNarrowFit).toBe(true);
  expect(report.recurringVariants).toMatchObject([{ variantId: "rojo" }]);
  for (const window of [report.current, report.previous]) {
    expect(window).toMatchObject({ sampled: 10, matched: 3, mentions: { narrow: 3 } });
    expect(window.citations.map((citation) => citation.quote)).toEqual(Array(3).fill(quote));
  }
});

it.each([
  ["Los mocasines son algo angostos.", "narrow"],
  ["Las bailarinas son bastante anchas.", "wide"],
  ["La horma de estos botines es bien amplia.", "wide"],
  ["El ancho del zapato es normal.", "standard"],
  ["El ancho del botín es el habitual.", "standard"],
  ["Estas alpargatas me vienen muy estrechas.", "narrow"],
  ["Los zapatos me quedan estrechos a los lados.", "narrow"],
  ["A mí las zapatillas me quedan muy anchas.", "wide"],
  ["Las botas son de horma normal.", "standard"],
  ["Botines de horma estrecha.", "narrow"],
  ["Zapatillas de horma estándar.", "standard"],
  ["Son zapatos de horma ancha.", "wide"],
  ["La horma de los tenis viene angosta.", "narrow"],
  ["¡Qué anchos vienen estos zuecos!", "wide"],
  ["Son sandalias de horma muy ancha.", "wide"],
  ["Los tenis me quedan angostos a mitad del pie.", "narrow"],
] as const)("recognizes a named shoe or last in %s", (text, signal) => {
  expect([...fitExcerpts(text, "es")]).toEqual([[signal, text]]);
});

it.each([
  "El ancho del estuche es normal.",
  "La horma del zapato anterior es estrecha.",
  "La correa de las alpargatas viene muy ancha.",
  "Zapatillas de horma estrecha según la descripción.",
  "Quería zapatos de horma ancha.",
  "Son zapatos de horma ancha para mi hija.",
  "Los mocasines son amplios.",
  "Mis pies son demasiado anchos a los lados.",
  "La caja de los zuecos es estrecha.",
  "Estos botines son muy anchos. Retiro lo dicho.",
  "Botines de horma normal. Escríbeme a cliente@example.invalid.",
])("withholds indirect and non-shoe descriptions in %s", (text) => {
  expect([...fitExcerpts(text, "es")]).toEqual([]);
});

it.each([
  "El paquete llegó ayer y es de ancho normal.",
  "El pedido llegó hoy. Es estrecho a los lados.",
  "El paquete llegó ayer, el ancho es normal.",
  "El paquete llegó ayer y viene estrecho de ancho.",
  "La suela es flexible y es estrecha a los lados.",
])("does not treat the size of another object as a fit claim in %s", (text) => {
  expect([...fitExcerpts(text, "es")]).toEqual([]);
});

it.each([
  ["El paquete llegó ayer y las zapatillas son estrechas.", "las zapatillas son estrechas."],
  ["El paquete llegó ayer. Me quedan estrechas de ancho.", "Me quedan estrechas de ancho."],
])("preserves explicit shoe observations after delivery in %s", (text, expected) => {
  expect([...fitExcerpts(text, "es")]).toEqual([["narrow", expected]]);
});

it.each([
  ["La bota izquierda es estrecha pero la sandalia ancha en la puntera.", []],
  ["El zapato izquierdo es estrecho pero la bota es ancha en el talón.", []],
  ["La bota izquierda es estrecha pero para mí la sandalia es ancha en el talón.", []],
  ["Las sandalias me aprietan por los lados pero la horma de las botas es ancha.", []],
  ["La horma de las botas es ancha pero las sandalias me aprietan por los lados.", []],
  ["La bota izquierda es ancha en la punta pero la horma de la sandalia es estrecha.", []],
  ["El ancho del zapato es normal pero me aprietan por los lados.", ["standard", "narrow"]],
  ["El ancho del zapato es normal pero las sandalias me aprietan por los lados.", []],
  ["Las sandalias me aprietan por los lados pero me sobra un poco de ancho en los tenis.", []],
  ["¡Qué anchas son las botas pero las sandalias me aprietan por los lados!", []],
  ["Estas sandalias me aprietan por los lados.", ["narrow"]],
  ["Las zapatillas me aprietan por ambos lados.", ["narrow"]],
  ["Me sobra espacio a los lados del pie.", ["wide"]],
  ["Me sobra espacio a los lados de la caja.", []],
  ["Me sobra espacio a los lados del pie. Era otro producto.", []],
  ["Los zapatos son estrechos en la parte central pero anchos en la punta.", ["narrow", "wide"]],
  ["La caja es estrecha en la parte central.", []],
  ["El talón es ancho pero la puntera es estrecha.", ["wide", "narrow"]],
  ["La bota izquierda es estrecha y la bota derecha es ancha.", ["narrow", "wide"]],
  ["El botín derecho es ancho pero el izquierdo es estrecho.", ["wide", "narrow"]],
  ["Mi zapatilla izquierda es angosta, pero la derecha me queda ancha.", ["narrow", "wide"]],
  ["Los zapatos son estrechos en la puntera pero anchos en el talón.", ["narrow", "wide"]],
  ["Estas botas son anchas en el talón y estrechas en el antepié.", ["wide", "narrow"]],
  ["Me quedan anchas en la puntera pero estrechas en el talón.", ["wide", "narrow"]],
  ["La puntera es estrecha pero el talón es ancho.", ["narrow", "wide"]],
  ["El zapato izquierdo es estrecho y el izquierdo es ancho.", []],
  ["La bota derecha es estrecha pero el izquierdo es ancho.", []],
  ["El pie derecho es ancho pero el izquierdo es estrecho.", []],
  ["El zapato izquierdo es ancho y el guante derecho es estrecho.", []],
  ["Las botas son estrechas en la puntera pero anchas en la caja.", []],
  ["El talón es ancho.", []],
  ["La puntera es estrecha pero mi talón es ancho.", []],
  ["Los botines son anchos en el talón y no son estrechos en la puntera.", []],
  ["Las botas son anchas en el talón y estrechas en el antepié. Era otro par.", []],
  ["La bota izquierda es estrecha y la derecha es ancha. Pedido 123.", []],
] as const)(
  "retains both directions only for identified shoe areas or sides in %s",
  (quote, expected) => {
    expect([...fitExcerpts(quote, "es")]).toEqual(expected.map((signal) => [signal, quote]));
  },
);
