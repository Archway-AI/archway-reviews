const CONFUSABLES: Readonly<Record<string, string>> = {
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  і: "i",
  ї: "i",
  ј: "j",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  ѕ: "s",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  ɡ: "g",
  ı: "i",
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
  І: "I",
  Ј: "J",
  Ѕ: "S",
  α: "a",
  β: "b",
  ε: "e",
  η: "n",
  ι: "i",
  κ: "k",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  Α: "A",
  Β: "B",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Υ: "Y",
  Χ: "X",
};
const CONFUSABLE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "gu");
const APOSTROPHES = /[‘’‛ʼ′＇]/g;
const HYPHENS = /[\u2010\u2011]/g;

/**
 * Text as content checks should read it: compatibility forms folded, format characters and
 * combining marks removed, curly apostrophes and Unicode hyphens made ASCII, and common Cyrillic
 * and Greek look-alikes mapped to Latin letters. For matching only, never for storage or display.
 */
export function foldForChecks(text: string): string {
  return text
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\p{Cf}\p{Mn}]/gu, "")
    .replace(APOSTROPHES, "'")
    .replace(HYPHENS, "-")
    .replace(CONFUSABLE, (char) => CONFUSABLES[char] ?? char);
}
