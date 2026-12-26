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
