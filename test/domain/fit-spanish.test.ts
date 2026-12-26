import { expect, it } from "vitest";
import { fitExcerpts } from "../../src/domain/fit-evidence.ts";
import { spanishWidthLabels } from "../support/fit-spanish-labels.ts";

it.each(spanishWidthLabels)("checks the complete Spanish statement %s", (body, signal) => {
  expect([...fitExcerpts(body, "es")]).toEqual(signal ? [[signal, body]] : []);
});

it.each([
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

it("retains verbatim opposing observations once per signal and never quotes an unrelated sentence", () => {
  const narrow = "La puntera es muy estrecha.";
  const wide = "La horma es ancha.";
  const body = `Mi dirección es calle Sol. ${narrow} La horma es estrecha. ${wide}`;
  expect([...fitExcerpts(body, "es")]).toEqual([
    ["narrow", narrow],
    ["wide", wide],
  ]);
  expect([...fitExcerpts(body)]).toEqual([]);
});
