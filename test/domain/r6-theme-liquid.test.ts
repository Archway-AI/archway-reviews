// Theme app extension behavior tests. The real block (blocks/reviews.liquid) and its snippets
// render through a small Liquid interpreter below, and every test asserts on the output HTML or
// on the JSON-LD parsed out of it. Nothing here greps the template source.
//
// No Liquid package is a dependency of this repo, so the interpreter covers the subset the three
// templates use (assign, capture, if/unless, for, render, break/continue, the filters they call,
// whitespace control). An unsupported tag or filter throws, so a template edit that leaves the
// subset fails loudly instead of rendering wrong.
//
// Known gaps against Shopify's engine:
// - `divided_by` always divides as floats (the only use is the histogram percentage, built on
//   `times: 100.0`), and the translation plural rule knows zero/one/two/other, not few/many.
// - `| json` is plain JSON.stringify, which leaves `<`, `>` and `&` raw. Shopify's own filter may
//   escape more, so the template's `<` / `>` guard is what the tests below prove.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/incentive-disclosure.ts";
import { buildProductReviewsJsonLd as coreJsonLd } from "../../src/domain/rich-snippets.ts";
import {
  buildProductReviewsJsonLd as widgetJsonLd,
  type WidgetReviewItem,
} from "../../packages/reviews-widgets/src/index.ts";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
const read = (...parts: string[]) => readFileSync(join(EXT, ...parts), "utf8");

// ---------------------------------------------------------------------------------------------
// Liquid interpreter (subset)
// ---------------------------------------------------------------------------------------------

const BLANK = Symbol("blank");
type Val = unknown;
type Scope = Map<string, Val>;
type Obj = Record<string, unknown>;

type Node =
  | { t: "text"; v: string }
  | { t: "out"; expr: string }
  | { t: "assign"; name: string; expr: string }
  | { t: "capture"; name: string; body: Node[] }
  | {
      t: "if";
      branches: { cond: string | null; negate: boolean; body: Node[] }[];
    }
  | { t: "for"; v: string; coll: string; reversed: boolean; body: Node[]; other: Node[] }
  | { t: "break" }
  | { t: "continue" }
  | { t: "render"; name: string; args: string };

interface Ctx {
  scope: Scope;
  globals: Scope;
  locale: string;
}

type Signal = "break" | "continue" | null;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function isBlank(v: Val): boolean {
  if (v === null || v === undefined || v === false || v === BLANK) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return isObj(v) && Object.keys(v).length === 0;
}

const truthy = (v: Val) => v !== null && v !== undefined && v !== false;

function str(v: Val): string {
  if (v === null || v === undefined || v === BLANK) return "";
  if (Array.isArray(v)) return v.map(str).join("");
  return typeof v === "object" ? JSON.stringify(v) : String(v as string | number | boolean);
}

function num(v: Val): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
  return 0;
}

/** Splits on `sep` outside quotes, parentheses and brackets. */
function splitTop(src: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let cur = "";
  for (const ch of src) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

// -- tokenizer and parser ---------------------------------------------------------------------

interface Tok {
  kind: "text" | "tag" | "out";
  text: string;
}

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let trimNext = false;
  for (const piece of src.split(/(\{%-?[\s\S]*?-?%\}|\{\{-?[\s\S]*?-?\}\})/)) {
    const isTag = piece.startsWith("{%") && piece.endsWith("%}");
    const isOut = piece.startsWith("{{") && piece.endsWith("}}");
    if (!isTag && !isOut) {
      toks.push({ kind: "text", text: trimNext ? piece.trimStart() : piece });
      trimNext = false;
      continue;
    }
    const trimLeft = piece[2] === "-";
    const trimRight = piece[piece.length - 3] === "-";
    const last = toks.at(-1);
    if (trimLeft && last?.kind === "text") last.text = last.text.trimEnd();
    toks.push({
      kind: isTag ? "tag" : "out",
      text: piece.slice(trimLeft ? 3 : 2, trimRight ? -3 : -2).trim(),
    });
    trimNext = trimRight;
  }
  return toks;
}

function parseTemplate(src: string): Node[] {
  const toks = tokenize(src);
  let pos = 0;

  const skipRaw = (open: string, close: string) => {
    let depth = 0;
    while (pos < toks.length) {
      const tok = toks[pos++]!;
      const name = tok.kind === "tag" ? /^\w+/.exec(tok.text)?.[0] : undefined;
      if (name === open) depth += 1;
      if (name === close) {
        if (depth === 0) return;
        depth -= 1;
      }
    }
    throw new Error(`unterminated ${open}`);
  };

  function block(stops: readonly string[]): { nodes: Node[]; stop: string; arg: string } {
    const nodes: Node[] = [];
    while (pos < toks.length) {
      const tok = toks[pos++]!;
      if (tok.kind === "text") {
        if (tok.text) nodes.push({ t: "text", v: tok.text });
        continue;
      }
      if (tok.kind === "out") {
        nodes.push({ t: "out", expr: tok.text });
        continue;
      }
      const m = /^(\w+)\s*([\s\S]*)$/.exec(tok.text);
      const name = m?.[1] ?? "";
      const arg = m?.[2] ?? "";
      if (stops.includes(name)) return { nodes, stop: name, arg };
      switch (name) {
        case "comment":
          skipRaw("comment", "endcomment");
          break;
        case "schema":
          skipRaw("schema", "endschema");
          break;
        case "assign": {
          const a = /^(\w+)\s*=\s*([\s\S]+)$/.exec(arg);
          if (!a) throw new Error(`bad assign: ${tok.text}`);
          nodes.push({ t: "assign", name: a[1]!, expr: a[2]! });
          break;
        }
        case "capture": {
          const body = block(["endcapture"]);
          if (body.stop !== "endcapture") throw new Error("unterminated capture");
          nodes.push({ t: "capture", name: arg, body: body.nodes });
          break;
        }
        case "if":
        case "unless": {
          const branches: { cond: string | null; negate: boolean; body: Node[] }[] = [];
          let cond: string | null = arg;
          let negate = name === "unless";
          for (;;) {
            const r = block(["elsif", "else", "endif", "endunless"]);
            branches.push({ cond, negate, body: r.nodes });
            if (r.stop === "elsif") {
              cond = r.arg;
              negate = false;
            } else if (r.stop === "else") {
              cond = null;
              negate = false;
            } else if (r.stop === "endif" || r.stop === "endunless") break;
            else throw new Error(`unterminated ${name}`);
          }
          nodes.push({ t: "if", branches });
          break;
        }
        case "for": {
          const f = /^(\w+)\s+in\s+(.+?)(\s+reversed)?$/.exec(arg);
          if (!f) throw new Error(`bad for: ${tok.text}`);
          let r = block(["else", "endfor"]);
          const body = r.nodes;
          let other: Node[] = [];
          if (r.stop === "else") {
            r = block(["endfor"]);
            other = r.nodes;
          }
          if (r.stop !== "endfor") throw new Error("unterminated for");
          nodes.push({ t: "for", v: f[1]!, coll: f[2]!, reversed: Boolean(f[3]), body, other });
          break;
        }
        case "break":
        case "continue":
          nodes.push({ t: name });
          break;
        case "render": {
          const r = /^'([\w-]+)'(?:\s*,\s*([\s\S]*))?$/.exec(arg);
          if (!r) throw new Error(`bad render: ${tok.text}`);
          nodes.push({ t: "render", name: r[1]!, args: r[2] ?? "" });
          break;
        }
        default:
          throw new Error(`unsupported tag: ${tok.text}`);
      }
    }
    return { nodes, stop: "", arg: "" };
  }

  const top = block([]);
  if (top.stop) throw new Error(`stray ${top.stop}`);
  return top.nodes;
}

// -- values, filters, conditions --------------------------------------------------------------

function prop(cur: Val, key: Val): Val {
  if (cur === null || cur === undefined) return null;
  if (typeof cur === "string") return key === "size" ? cur.length : null;
  if (Array.isArray(cur)) {
    if (key === "size") return cur.length;
    if (key === "first") return cur[0] ?? null;
    if (key === "last") return cur.at(-1) ?? null;
    return typeof key === "number" ? (cur[key] ?? null) : null;
  }
  if (isObj(cur)) {
    if (typeof key === "string" && Object.hasOwn(cur, key)) return cur[key] ?? null;
    return key === "size" ? Object.keys(cur).length : null;
  }
  return null;
}

function lookup(expr: string, ctx: Ctx): Val {
  const head = /^[A-Za-z_]\w*/.exec(expr);
  if (!head) throw new Error(`bad expression: ${expr}`);
  let cur: Val = ctx.scope.get(head[0]) ?? null;
  let i = head[0].length;
  while (i < expr.length) {
    if (expr[i] === ".") {
      const key = /^[A-Za-z_]\w*/.exec(expr.slice(i + 1))?.[0];
      if (!key) throw new Error(`bad expression: ${expr}`);
      cur = prop(cur, key);
      i += 1 + key.length;
    } else if (expr[i] === "[") {
      let depth = 0;
      let quote = "";
      let end = i;
      for (; end < expr.length; end += 1) {
        const ch = expr[end]!;
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === "'" || ch === '"') quote = ch;
        else if (ch === "[") depth += 1;
        else if (ch === "]" && --depth === 0) break;
      }
      cur = prop(cur, evalExpr(expr.slice(i + 1, end), ctx));
      i = end + 1;
    } else throw new Error(`bad expression: ${expr}`);
  }
  return cur;
}

function evalExpr(raw: string, ctx: Ctx): Val {
  const e = raw.trim();
  const quoted = /^'([^']*)'$|^"([^"]*)"$/.exec(e);
  if (quoted) return quoted[1] ?? quoted[2] ?? "";
  if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);
  if (e === "true") return true;
  if (e === "false") return false;
  if (e === "nil" || e === "null") return null;
  if (e === "blank" || e === "empty") return BLANK;
  const range = /^\((.+?)\.\.(.+?)\)$/.exec(e);
  if (range) {
    const [from, to] = [num(evalExpr(range[1]!, ctx)), num(evalExpr(range[2]!, ctx))];
    return Array.from({ length: Math.max(0, to - from + 1) }, (_, k) => from + k);
  }
  return lookup(e, ctx);
}

const localeCache = new Map<string, Obj>();
function localeData(code: string): Obj {
  const cached = localeCache.get(code);
  if (cached) return cached;
  let data: Obj = {};
  for (const name of [code, code.split("-")[0]!]) {
    try {
      data = JSON.parse(read("locales", `${name}.json`)) as Obj;
      break;
    } catch {
      // try the primary language, then the default file below
    }
  }
  localeCache.set(code, data);
  return data;
}

function translate(locale: string, key: string, vars: Obj): string {
  const find = (data: Obj) =>
    key.split(".").reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), data);
  let entry = find(localeData(locale));
  if (entry === undefined) entry = find(localeData("en.default"));
  if (entry === undefined) return `translation missing: ${locale}.${key}`;
  if (isObj(entry)) {
    const n = Number(vars.count);
    const form =
      n === 0 && "zero" in entry
        ? "zero"
        : n === 1
          ? "one"
          : n === 2 && "two" in entry
            ? "two"
            : "other";
    entry = entry[form] ?? entry.other;
  }
  return str(entry).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => str(vars[k]));
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function applyFilter(name: string, input: Val, pos: Val[], named: Obj, ctx: Ctx): Val {
  const s = () => str(input);
  switch (name) {
    case "escape":
      return s().replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
    case "json":
      return JSON.stringify(input === undefined || input === BLANK ? null : input);
    case "replace":
      return s().split(str(pos[0])).join(str(pos[1]));
    case "default": {
      const missing =
        input === null ||
        input === undefined ||
        input === false ||
        input === "" ||
        (Array.isArray(input) && input.length === 0);
      return missing ? (pos[0] ?? null) : input;
    }
    case "plus":
      return num(input) + num(pos[0]);
    case "times":
      return num(input) * num(pos[0]);
    case "divided_by":
      return num(input) / num(pos[0]);
    case "round": {
      const f = 10 ** num(pos[0]);
      const x = num(input);
      return (Math.sign(x) * Math.round(Math.abs(x) * f)) / f;
    }
    case "at_least":
      return Math.max(num(input), num(pos[0]));
    case "at_most":
      return Math.min(num(input), num(pos[0]));
    case "append":
      return s() + str(pos[0]);
    case "prepend":
      return str(pos[0]) + s();
    case "strip":
      return s().trim();
    case "remove":
      return s().replaceAll(str(pos[0]), "");
    case "asset_url":
      return `/assets/${s()}`;
    case "downcase":
      return s().toLowerCase();
    case "upcase":
      return s().toUpperCase();
    case "slice": {
      const text = s();
      const from = num(pos[0]);
      const start = from < 0 ? text.length + from : from;
      if (start < 0 || start > text.length) return "";
      return text.slice(start, start + (pos.length > 1 ? num(pos[1]) : 1));
    }
    case "split":
      return s().split(str(pos[0]));
    case "first":
      return Array.isArray(input) ? (input[0] ?? null) : null;
    case "where":
      return Array.isArray(input)
        ? input.filter(
            (x) =>
              isObj(x) && (pos.length > 1 ? x[str(pos[0])] === pos[1] : truthy(x[str(pos[0])])),
          )
        : [];
    case "url_encode":
      return encodeURIComponent(s())
        .replace(/%20/g, "+")
        .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    case "image_url":
      return `${s()}?width=${str(named.width)}`;
    case "t":
      return translate(ctx.locale, s(), named);
    default:
      throw new Error(`unsupported filter: ${name}`);
  }
}

function evalPipeline(src: string, ctx: Ctx): Val {
  const [head, ...filters] = splitTop(src, "|");
  let value = evalExpr(head!, ctx);
  for (const f of filters) {
    const m = /^\s*(\w+)\s*(?::([\s\S]*))?$/.exec(f);
    if (!m) throw new Error(`bad filter: ${f}`);
    const pos: Val[] = [];
    const named: Obj = {};
    for (const arg of m[2] === undefined ? [] : splitTop(m[2], ",")) {
      const kv = /^\s*(\w+)\s*:\s*([\s\S]+)$/.exec(arg);
      if (kv) named[kv[1]!] = evalExpr(kv[2]!, ctx);
      else pos.push(evalExpr(arg, ctx));
    }
    value = applyFilter(m[1]!, value, pos, named, ctx);
  }
  return value;
}

function compare(l: Val, op: string, r: Val): boolean {
  switch (op) {
    case "==":
    case "!=":
    case "<>": {
      const eq = r === BLANK ? isBlank(l) : l === BLANK ? isBlank(r) : l === r;
      return op === "==" ? eq : !eq;
    }
    case "contains":
      if (typeof l === "string") return l.includes(str(r));
      return Array.isArray(l) && l.includes(r);
    default: {
      if (typeof l !== "number" || typeof r !== "number") return false;
      if (op === ">") return l > r;
      if (op === "<") return l < r;
      if (op === ">=") return l >= r;
      return l <= r;
    }
  }
}

const COND_TOKENS = /'[^']*'|"[^"]*"|==|!=|<>|>=|<=|>|<|\S+?(?=\s|==|!=|<>|>=|<=|>|<|$)/g;
const COMPARATORS = new Set(["==", "!=", "<>", ">=", "<=", ">", "<", "contains"]);

/** Liquid has no `and` / `or` precedence: the chain evaluates right to left. */
function evalCond(src: string, ctx: Ctx): boolean {
  const toks = src.match(COND_TOKENS) ?? [];
  let pos = 0;
  const comparison = (): boolean => {
    const left = evalExpr(toks[pos++] ?? "", ctx);
    const op = toks[pos];
    if (op !== undefined && COMPARATORS.has(op)) {
      pos += 1;
      return compare(left, op, evalExpr(toks[pos++] ?? "", ctx));
    }
    return truthy(left);
  };
  const chain = (): boolean => {
    const left = comparison();
    const joiner = toks[pos];
    if (joiner === "and" || joiner === "or") {
      pos += 1;
      const right = chain();
      return joiner === "and" ? left && right : left || right;
    }
    return left;
  };
  const result = chain();
  if (pos < toks.length) throw new Error(`unsupported condition: ${src}`);
  return result;
}

// -- executor ---------------------------------------------------------------------------------

const templateCache = new Map<string, Node[]>();
function snippet(name: string): Node[] {
  let nodes = templateCache.get(name);
  if (!nodes) {
    nodes = parseTemplate(read("snippets", `${name}.liquid`));
    templateCache.set(name, nodes);
  }
  return nodes;
}

function exec(nodes: readonly Node[], ctx: Ctx, out: string[]): Signal {
  for (const node of nodes) {
    switch (node.t) {
      case "text":
        out.push(node.v);
        break;
      case "out":
        out.push(str(evalPipeline(node.expr, ctx)));
        break;
      case "assign":
        ctx.scope.set(node.name, evalPipeline(node.expr, ctx));
        break;
      case "capture": {
        const buf: string[] = [];
        exec(node.body, ctx, buf);
        ctx.scope.set(node.name, buf.join(""));
        break;
      }
      case "if": {
        for (const branch of node.branches) {
          const hit = branch.cond === null || evalCond(branch.cond, ctx) !== branch.negate;
          if (!hit) continue;
          const sig = exec(branch.body, ctx, out);
          if (sig) return sig;
          break;
        }
        break;
      }
      case "for": {
        const coll = evalExpr(node.coll, ctx);
        let items: Val[] = [];
        if (Array.isArray(coll)) items = [...coll];
        else if (isObj(coll)) items = Object.entries(coll);
        if (node.reversed) items.reverse();
        if (items.length === 0) {
          exec(node.other, ctx, out);
          break;
        }
        const had = ctx.scope.has(node.v);
        const previous = ctx.scope.get(node.v);
        for (const item of items) {
          ctx.scope.set(node.v, item);
          if (exec(node.body, ctx, out) === "break") break;
        }
        if (had) ctx.scope.set(node.v, previous);
        else ctx.scope.delete(node.v);
        break;
      }
      case "break":
      case "continue":
        return node.t;
      case "render": {
        const scope: Scope = new Map(ctx.globals);
        for (const arg of node.args === "" ? [] : splitTop(node.args, ",")) {
          const kv = /^\s*(\w+)\s*:\s*([\s\S]+)$/.exec(arg);
          if (!kv) throw new Error(`bad render argument: ${arg}`);
          scope.set(kv[1]!, evalExpr(kv[2]!, ctx));
        }
        exec(snippet(node.name), { ...ctx, scope }, out);
        break;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Render harness for blocks/reviews.liquid
// ---------------------------------------------------------------------------------------------

const PRODUCT_TITLE = "Stoneware Mug";
const SCHEMA_ID = "https://shop.example/products/mug#product";

interface RenderOptions {
  /** The app-owned `widget_data` metafield JSON. Omit for a product that has none. */
  payload?: Obj;
  /** The block's merchant settings. Unsaved settings are nil, as in Shopify. */
  settings?: Obj;
  locale?: string;
  designMode?: boolean;
  productTitle?: string;
}

function renderReviews(options: RenderOptions = {}): string {
  const { payload, settings = {}, locale = "en", designMode = false } = options;
  const product: Obj = {
    id: 8001,
    title: options.productTitle ?? PRODUCT_TITLE,
    url: "/products/mug",
    metafields: payload ? { "$app:archway_reviews": { widget_data: { value: payload } } } : {},
    featured_image: "//cdn.shop.example/mug.jpg",
    variants_count: 1,
    variants: [],
    selected_or_first_available_variant: { sku: "MUG-1" },
  };
  const globals: Scope = new Map<string, Val>([
    [
      "shop",
      {
        name: "Mug & Co",
        url: "https://shop.example",
        published_locales: [
          { iso_code: "en", name: "English" },
          { iso_code: "fr", name: "French" },
          { iso_code: "ar", name: "Arabic" },
          { iso_code: "he", name: "Hebrew" },
        ],
      },
    ],
    ["request", { design_mode: designMode, locale: { iso_code: locale } }],
  ]);
  const scope: Scope = new Map<string, Val>([
    ...globals,
    ["product", product],
    ["block", { settings, shopify_attributes: "" }],
  ]);
  const out: string[] = [];
  exec(parseTemplate(read("blocks", "reviews.liquid")), { scope, globals, locale }, out);
  return out.join("");
}

// ---------------------------------------------------------------------------------------------
// Fixtures and HTML helpers
// ---------------------------------------------------------------------------------------------

function rev(id: string, overrides: Obj = {}): Obj {
  return {
    id,
    subjectKind: "product",
    rating: 5,
    title: `Title ${id}`,
    body: `Body ${id}`,
    authorName: "Sam",
    verifiedBuyer: false,
    submittedAt: "2026-12-01T10:00:00.000Z",
    media: [],
    replies: [],
    ...overrides,
  };
}

function payloadOf(reviews: Obj[], extra: Obj = {}): Obj {
  const histogram: Record<string, number> = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  let total = 0;
  for (const r of reviews) {
    const star = String(Math.min(5, Math.max(1, Math.round(Number(r.rating)))));
    histogram[star] = (histogram[star] ?? 0) + 1;
    total += Number(r.rating);
  }
  return {
    reviews,
    summary: {
      count: reviews.length,
      average: reviews.length ? total / reviews.length : 0,
      histogram,
    },
    nextCursor: null,
    ...extra,
  };
}

/** The HTML of each `<article class="archway-review-card">`, keyed by review id. */
function cards(html: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of html.matchAll(
    /<article id="review-([^"]*)" class="archway-review-card">[\s\S]*?<\/article>/g,
  )) {
    found.set(m[1]!, m[0]);
  }
  return found;
}

function card(html: string, id: string): string {
  const found = cards(html).get(id);
  if (found === undefined) throw new Error(`no review card for ${id}`);
  return found;
}

/** The inner HTML of the first `<span class="cls">` in `html`, or null. */
function spanText(html: string, cls: string): string | null {
  return new RegExp(`<span class="${cls}">([^<]*)</span>`).exec(html)?.[1] ?? null;
}

const LD_SCRIPT = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;

function ldBodies(html: string): string[] {
  return [...html.matchAll(LD_SCRIPT)].map((m) => m[1]!);
}

function ldNodes(html: string): Obj[] {
  return ldBodies(html).map((body) => JSON.parse(body) as Obj);
}

function ldOfType(html: string, type: string): Obj | undefined {
  return ldNodes(html).find((node) => node["@type"] === type);
}

/** The `review` array of the Product JSON-LD node; throws when there is none. */
function productReviews(html: string): Obj[] {
  const reviews = ldOfType(html, "Product")?.review;
  if (!Array.isArray(reviews)) throw new Error("Product JSON-LD has no review array");
  return reviews as Obj[];
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

/** The opening tag that starts with `<prefix`. */
function openTag(html: string, prefix: string): string {
  const start = html.indexOf(`<${prefix}`);
  if (start < 0) throw new Error(`no <${prefix}`);
  return html.slice(start, html.indexOf(">", start) + 1);
}

const DIRTY_OUTPUT = /undefined|NaN|\bnull\b|translation missing|\{\{|\{%/;

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

function widgetReview(overrides: Partial<WidgetReviewItem>): WidgetReviewItem {
  return {
    id: "r1",
    subjectKind: "product",
    productId: "p1",
    rating: 5,
    title: "Great",
    body: "Loved it.",
    authorName: "Sam",
    verifiedBuyer: true,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: "en",
    submittedAt: "2026-12-01T10:00:00.000Z",
    replies: [],
    media: [],
    ...overrides,
  };
}

const PARITY_CASES: readonly (readonly [string, Partial<WidgetReviewItem>])[] = [
  [
    "a free-product review",
    { incentiveDisclosed: true, incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT },
  ],
  [
    "a free-product review by an insider",
    {
      insiderLabel: "Employee",
      incentiveDisclosed: true,
      incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
    },
  ],
  [
    "a disclosed coupon review",
    { incentiveDisclosed: true, incentiveDisclosure: "Incentivized review" },
  ],
  ["an older payload with only the disclosed flag", { incentiveDisclosed: true }],
  ["an insider review with no incentive", { insiderLabel: "Founder" }],
  ["a review with no disclosure", {}],
];

describe("SSR Product JSON-LD incentive disclosure", () => {
  it.each(PARITY_CASES)("%s gets the same review body as the widget package", (_, overrides) => {
    const item = widgetReview(overrides);
    const params = {
      productName: "Mug",
      productUrl: "https://shop.example/products/mug",
      productId: "p1",
      summary: { count: 1, average: 5, histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } },
      reviews: [item],
    };
    const expected = widgetJsonLd(params).review?.[0]?.reviewBody;
    expect(coreJsonLd(params).review?.[0]?.reviewBody).toBe(expected);

    const html = renderReviews({ payload: payloadOf([item as unknown as Obj]) });
    const review = productReviews(html)[0];
    expect(review?.reviewBody).toBe(expected);
  });

  it("names the free product in the JSON-LD, not a generic incentive label", () => {
    const html = renderReviews({
      payload: payloadOf([
        rev("r1", {
          body: "Loved it.",
          incentiveDisclosed: true,
          incentiveDisclosure: FREE_PRODUCT_DISCLOSURE_TEXT,
        }),
      ]),
    });
    const review = productReviews(html)[0]!;
    expect(review.reviewBody).toBe(`[${FREE_PRODUCT_DISCLOSURE_TEXT}] Loved it.`);
    expect(review.reviewBody).not.toContain("Incentivized review");
  });
});

describe("disclosure badges in the server-rendered review cards", () => {
  const html = renderReviews({
    payload: payloadOf([
      rev("free", {
        incentiveDisclosed: true,
        incentiveDisclosure: "Received free product in exchange for an honest review",
      }),
      rev("coupon", { incentiveDisclosed: true }),
      rev("coupon-text", { incentiveDisclosure: "Incentivized review" }),
      rev("custom", { incentiveDisclosure: "Gift card <b>$20</b>" }),
      rev("employee", { insiderLabel: "Employee of this brand" }),
      rev("affiliate", { insiderLabel: "Affiliated with this brand" }),
      rev("founder", { insiderLabel: "Founder <i>& co</i>" }),
      rev("both", {
        insiderLabel: "Employee of this brand",
        incentiveDisclosed: true,
        incentiveDisclosure: "Received free product in exchange for an honest review",
      }),
      rev("plain"),
    ]),
  });

  it("shows the free-product badge with the free-product text, not the generic label", () => {
    expect(spanText(card(html, "free"), "archway-incentive")).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
  });

  it("shows the generic incentivized badge for a flag-only or generic-text review", () => {
    expect(spanText(card(html, "coupon"), "archway-incentive")).toBe("Incentivized review");
    expect(spanText(card(html, "coupon-text"), "archway-incentive")).toBe("Incentivized review");
  });

  it("shows merchant-written incentive text, escaped", () => {
    const badge = spanText(card(html, "custom"), "archway-incentive");
    expect(badge).toBe("Gift card &lt;b&gt;$20&lt;/b&gt;");
    expect(card(html, "custom")).not.toContain("<b>$20</b>");
  });

  it("shows the employee and affiliate badges", () => {
    expect(spanText(card(html, "employee"), "archway-insider")).toBe("Employee of this brand");
    expect(spanText(card(html, "affiliate"), "archway-insider")).toBe("Affiliated with this brand");
  });

  it("shows an unknown insider label as written, escaped", () => {
    expect(spanText(card(html, "founder"), "archway-insider")).toBe(
      "Founder &lt;i&gt;&amp; co&lt;/i&gt;",
    );
  });

  it("translates the employee and free-product badges into the storefront language", () => {
    const ar = renderReviews({
      locale: "ar",
      payload: payloadOf([
        rev("both", {
          insiderLabel: "Employee of this brand",
          incentiveDisclosure: "Received free product in exchange for an honest review",
        }),
      ]),
    });
    expect(spanText(card(ar, "both"), "archway-insider")).toBe("موظف لدى العلامة التجارية");
    expect(spanText(card(ar, "both"), "archway-incentive")).toBe(
      "حصل على منتج مجاني مقابل مراجعة صادقة",
    );
  });

  it("explains each disclosure in the trust details, one note per kind", () => {
    const both = card(html, "both");
    const details = /<details class="archway-review-trust">[\s\S]*?<\/details>/.exec(both)?.[0];
    expect(details).toBeDefined();
    expect(count(details!, "<p>")).toBe(2);
    expect(count(html, '<details class="archway-review-trust">')).toBe(8);
  });

  it("renders no badge and no trust details for a review with nothing to disclose", () => {
    const plain = card(html, "plain");
    expect(plain).not.toContain("archway-incentive");
    expect(plain).not.toContain("archway-insider");
    expect(plain).not.toContain("archway-verified");
    expect(plain).not.toContain("archway-review-trust");
  });

  it("keeps every disclosure when the merchant turns photos and the verified badge off", () => {
    const off = renderReviews({
      payload: payloadOf(
        [
          rev("both", {
            verifiedBuyer: true,
            insiderLabel: "Affiliated with this brand",
            incentiveDisclosed: true,
            incentiveDisclosure: "Received free product in exchange for an honest review",
          }),
        ],
        { config: { showVerifiedBadge: false, showPhotos: false } },
      ),
    });
    const both = card(off, "both");
    expect(spanText(both, "archway-insider")).toBe("Affiliated with this brand");
    expect(spanText(both, "archway-incentive")).toBe(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(both).not.toContain("archway-verified");
  });

  it("prints insider and incentive disclosures ahead of the review text in the JSON-LD", () => {
    const ld = renderReviews({
      payload: payloadOf([
        rev("both", {
          body: "  Nice mug.  ",
          insiderLabel: "Employee of this brand",
          incentiveDisclosure: "Received free product in exchange for an honest review",
        }),
      ]),
    });
    const review = productReviews(ld)[0]!;
    expect(review.reviewBody).toBe(
      `[Disclosure: Employee of this brand] [${FREE_PRODUCT_DISCLOSURE_TEXT}] Nice mug.`,
    );
  });
});

describe("empty state", () => {
  const empty = payloadOf([]);

  it("renders the empty message and no summary, histogram or review card", () => {
    const html = renderReviews({ payload: empty });
    expect(html).toContain('<p class="archway-reviews-empty">No reviews yet.</p>');
    expect(html).toContain('<h2 class="archway-reviews-heading">Customer reviews</h2>');
    expect(html).not.toContain("archway-reviews-summary");
    expect(html).not.toContain("archway-reviews-histogram");
    expect(html).not.toContain("archway-review-card");
    expect(html).not.toContain("archway-reviews-design-note");
    expect(html).not.toMatch(DIRTY_OUTPUT);
  });

  it("emits no JSON-LD, so no AggregateRating and no review count of 0", () => {
    const html = renderReviews({ payload: empty });
    expect(ldBodies(html)).toEqual([]);
    expect(html).not.toContain("AggregateRating");
    expect(html).not.toMatch(/ratingCount|reviewCount/);
  });

  it("renders cleanly for a product with no app metafield at all", () => {
    const html = renderReviews();
    expect(html).toContain("archway-reviews-empty");
    expect(ldBodies(html)).toEqual([]);
    expect(html).not.toMatch(DIRTY_OUTPUT);
  });

  it("still offers the write-a-review form host so the first review can be written", () => {
    const html = renderReviews({ payload: empty });
    expect(openTag(html, "archway-reviews")).toContain('show-write-review="true"');
  });

  it("prints nothing when the empty block is hidden and the write-a-review form is off", () => {
    const html = renderReviews({ payload: empty, settings: { show_write_review: false } });
    expect(html.trim()).toBe("");
  });

  it("shows a labelled note in the theme editor for an empty product", () => {
    const html = renderReviews({
      payload: empty,
      settings: { show_write_review: false },
      designMode: true,
    });
    expect(html).toContain('<p class="archway-reviews-design-note">');
    expect(html).toContain("archway-reviews-empty");
  });

  it("emits no AggregateRating when the summary count is 0 but a stale review is listed", () => {
    const html = renderReviews({
      payload: { ...payloadOf([rev("r1")]), summary: { count: 0, average: 0, histogram: {} } },
    });
    expect(html).toContain("archway-review-card");
    expect(ldBodies(html)).toEqual([]);
    expect(html).not.toContain("AggregateRating");
  });

  it("keeps the Product node but drops AggregateRating when the average is below 1", () => {
    const html = renderReviews({
      payload: { ...payloadOf([rev("r1")]), summary: { count: 2, average: 0, histogram: {} } },
    });
    const product = ldOfType(html, "Product");
    expect(product).toBeDefined();
    expect(product).not.toHaveProperty("aggregateRating");
  });
});

describe("Product JSON-LD", () => {
  it("emits Product, AggregateRating and Review nodes that match the payload", () => {
    const html = renderReviews({
      payload: payloadOf([
        rev("a", { rating: 5, title: "Lovely", body: "Great mug", authorName: "Ann" }),
        rev("b", { rating: 4, title: "Fine", body: "Good mug", authorName: "  Bo  " }),
        rev("c", { rating: 4, title: "", body: "No title", authorName: "" }),
      ]),
    });
    const product = ldOfType(html, "Product")!;
    expect(product["@context"]).toBe("https://schema.org");
    expect(product["@id"]).toBe(SCHEMA_ID);
    expect(product.name).toBe(PRODUCT_TITLE);
    expect(product.url).toBe("https://shop.example/products/mug");
    expect(product.sku).toBe("MUG-1");
    expect(product.image).toBe("https://cdn.shop.example/mug.jpg?width=1200");
    expect(product.aggregateRating).toEqual({
      "@type": "AggregateRating",
      ratingValue: 4.3,
      ratingCount: 3,
      bestRating: 5,
      worstRating: 1,
    });
    const reviews = product.review as Obj[];
    expect(reviews).toHaveLength(3);
    expect(reviews[0]).toEqual({
      "@type": "Review",
      author: { "@type": "Person", name: "Ann" },
      datePublished: "2026-12-01",
      name: "Lovely",
      reviewBody: "Great mug",
      reviewRating: { "@type": "Rating", ratingValue: 5, bestRating: 5, worstRating: 1 },
    });
    expect(reviews[1]).toMatchObject({ author: { name: "Bo" } });
    expect(reviews[2]).toMatchObject({ author: { name: "Anonymous" }, reviewBody: "No title" });
    expect(reviews[2]).not.toHaveProperty("name");
  });

  it("skips store reviews and machine translations without an original, and caps at 10", () => {
    const reviews = [
      rev("store", { subjectKind: "store", body: "STORE REVIEW" }),
      rev("tl-lost", { isTranslated: true, body: "MACHINE TEXT", originalBody: "" }),
      rev("tl-ok", {
        isTranslated: true,
        body: "MACHINE TEXT 2",
        title: "Machine title",
        originalBody: "Original words",
        originalTitle: "Original title",
        translatedFrom: "fr",
        translatedTo: "en",
      }),
      ...Array.from({ length: 12 }, (_, i) => rev(`n${i}`, { body: `Plain ${i}` })),
    ];
    const html = renderReviews({ payload: payloadOf(reviews) });
    const ld = productReviews(html).map((r) => r.reviewBody);
    expect(ld).toHaveLength(10);
    expect(ld).toContain("Original words");
    expect(ld).not.toContain("STORE REVIEW");
    expect(ld.join(" ")).not.toContain("MACHINE TEXT");
    const tl = productReviews(html).find((r) => r.reviewBody === "Original words");
    expect(tl?.name).toBe("Original title");
  });

  describe("with hostile text", () => {
    const HOSTILE_AUTHOR = `</script><script>alert("a")</script>`;
    const HOSTILE_TITLE = `"Quoted" & <b>bold</b> &amp; &lt;i&gt; back\\slash  `;
    const HOSTILE_BODY = `Line one\nLine two </script> 'single' "double" & <img src=x onerror=alert(1)> &#39; &quot; < > \\u003c`;
    const HOSTILE_PRODUCT = `Mug </script> "XL" & <Co> &amp;`;
    const HOSTILE_ID = `https://x.example/#p</script>"&`;
    const QUESTION = `Is it </script> safe & "ok"? <svg onload=1>`;
    const ANSWER = `Merchant </script> says <3 & "yes"`;

    const html = renderReviews({
      productTitle: HOSTILE_PRODUCT,
      settings: { product_schema_id: HOSTILE_ID },
      payload: payloadOf(
        [
          rev("h1", {
            rating: 4,
            authorName: HOSTILE_AUTHOR,
            title: HOSTILE_TITLE,
            body: HOSTILE_BODY,
            insiderLabel: "Staff </script>",
            incentiveDisclosure: `Gift </script> & "card"`,
          }),
          rev("h2", { rating: 5, authorName: "Plain", title: "Plain", body: "Plain" }),
        ],
        {
          qa: [
            {
              id: "q1",
              state: "published",
              body: QUESTION,
              authorDisplayName: "<i>Asker</i>",
              answers: [
                {
                  authorKind: "customer",
                  body: "Customer </script> answer",
                  authorDisplayName: "C",
                },
                { authorKind: "merchant", body: ANSWER, authorDisplayName: "Shop" },
              ],
            },
          ],
        },
      ),
    });

    it("closes each script element exactly once, at its own end", () => {
      const scripts = ldBodies(html);
      expect(scripts).toHaveLength(2);
      expect(count(html, "<script")).toBe(scripts.length);
      expect(count(html, "</script>")).toBe(scripts.length);
      for (const body of scripts) {
        expect(body).not.toContain("<");
        expect(body).not.toContain(">");
      }
    });

    it("keeps every script parseable and round-trips the hostile values", () => {
      const product = ldOfType(html, "Product")!;
      expect(product.name).toBe(HOSTILE_PRODUCT);
      expect(product["@id"]).toBe(HOSTILE_ID);
      const review = (product.review as Obj[])[0]!;
      expect(review.author).toEqual({ "@type": "Person", name: HOSTILE_AUTHOR });
      expect(review.name).toBe(HOSTILE_TITLE.trim());
      expect(review.reviewBody).toBe(
        `[Disclosure: Staff </script>] [Gift </script> & "card"] ${HOSTILE_BODY}`,
      );
      expect(product.aggregateRating).toMatchObject({ ratingValue: 4.5, ratingCount: 2 });
    });

    it("keeps the FAQPage parseable and round-trips the question and the merchant answer", () => {
      const faq = ldOfType(html, "FAQPage")!;
      const question = (faq.mainEntity as Obj[])[0]!;
      expect(question.name).toBe(QUESTION);
      expect(question.answerCount).toBe(2);
      expect(question.acceptedAnswer).toEqual({ "@type": "Answer", text: ANSWER });
    });

    it("escapes the same text in the visible HTML so nothing outside the scripts is live markup", () => {
      const visible = html.replace(LD_SCRIPT, "");
      expect(visible).not.toContain("<script");
      expect(visible).not.toContain("<img src=x");
      expect(visible).not.toContain("<svg");
      expect(visible).not.toContain("<b>bold</b>");
      const hostileCard = card(html, "h1");
      expect(hostileCard).toContain(
        "&lt;/script&gt;&lt;script&gt;alert(&quot;a&quot;)&lt;/script&gt;",
      );
      expect(hostileCard).toContain("&lt;img src=x onerror=alert(1)&gt;");
      expect(hostileCard).toContain("&amp;amp;");
      expect(openTag(html, "archway-reviews")).toContain(
        'product-name="Mug &lt;/script&gt; &quot;XL&quot; &amp; &lt;Co&gt; &amp;amp;"',
      );
    });
  });
});

const translated = (to: string, from: string) =>
  rev("tl", {
    isTranslated: true,
    translatedTo: to,
    translatedFrom: from,
    title: "Titre",
    body: "Corps",
    originalTitle: "Original title",
    originalBody: "Original body",
  });

describe("right-to-left storefront locales", () => {
  it.each([
    ["ar", "تقييمات العملاء"],
    ["he", "ביקורות לקוחות"],
    ["ar-EG", "تقييمات العملاء"],
    ["he-IL", "ביקורות לקוחות"],
  ])("%s lays the section out right-to-left in its own language", (locale, heading) => {
    const html = renderReviews({ locale, payload: payloadOf([rev("r1")]) });
    const section = openTag(html, "section");
    expect(section).toContain(`lang="${locale}"`);
    expect(section).toContain('dir="rtl"');
    expect(openTag(html, "archway-reviews")).toContain(`locale="${locale}"`);
    expect(html).toContain(`<h2 class="archway-reviews-heading">${heading}</h2>`);
    const text = card(html, "r1");
    expect(text).toContain('<h3 dir="auto">Title r1</h3>');
    expect(text).toContain('<p dir="auto">Body r1</p>');
  });

  it.each(["en", "fr", "de", "pt-BR"])("%s stays left-to-right", (locale) => {
    const html = renderReviews({ locale, payload: payloadOf([rev("r1")]) });
    const section = openTag(html, "section");
    expect(section).toContain(`lang="${locale}"`);
    expect(section).not.toContain("dir=");
    expect(card(html, "r1")).not.toContain("dir=");
  });

  it("marks a review translated into Hebrew as right-to-left inside a left-to-right page", () => {
    const html = renderReviews({ locale: "en", payload: payloadOf([translated("he", "fr")]) });
    const text = card(html, "tl");
    expect(text).toContain('<h3 lang="he" dir="rtl">Titre</h3>');
    expect(text).toContain('<p lang="he" dir="rtl">Corps</p>');
  });

  it("marks a review translated into English as left-to-right inside a right-to-left page", () => {
    const html = renderReviews({ locale: "ar", payload: payloadOf([translated("en", "ar")]) });
    const text = card(html, "tl");
    expect(text).toContain('<h3 lang="en" dir="ltr">Titre</h3>');
    expect(text).toContain('<div lang="ar" dir="rtl">');
  });
});

describe("photos toggle (config.showPhotos)", () => {
  const media = [
    { kind: "image", url: "https://cdn.example/p1.jpg", width: 800, height: 600 },
    { kind: "image", url: "http://insecure.example/p2.jpg" },
    { kind: "image", url: "//evil.example/p3.jpg" },
    { kind: "image", url: "javascript:alert(1)" },
    { kind: "video", url: "https://cdn.example/v1.mp4" },
  ];
  const photoPayload = (config: Obj) =>
    payloadOf([rev("r1", { media })], { config: { theme: { showMediaStrip: true }, ...config } });

  it("shows the strip, the review photo and the video for a safe URL by default", () => {
    const html = renderReviews({ payload: photoPayload({}) });
    expect(html).toContain('<div class="archway-media-strip">');
    expect(count(html, 'src="https://cdn.example/p1.jpg"')).toBe(2);
    expect(card(html, "r1")).toContain(
      '<img loading="lazy" src="https://cdn.example/p1.jpg" width="800" height="600" alt="Customer review photo">',
    );
    expect(card(html, "r1")).toContain('<source src="https://cdn.example/v1.mp4">');
    expect(card(html, "r1")).toContain("<video");
  });

  it("never renders an insecure, protocol-relative or javascript URL", () => {
    const html = renderReviews({ payload: photoPayload({}) });
    expect(html).not.toContain("insecure.example");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("javascript:");
  });

  it("hides the strip, every image and the video when showPhotos is false", () => {
    const html = renderReviews({ payload: photoPayload({ showPhotos: false }) });
    expect(html).toContain("archway-review-card");
    expect(html).not.toContain("archway-media-strip");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<video");
    expect(html).not.toContain("archway-badge-video");
    expect(html).not.toContain("cdn.example");
  });

  it("keeps the per-review photo but drops the strip when the theme turns the strip off", () => {
    const html = renderReviews({
      payload: payloadOf([rev("r1", { media })], { config: { theme: { showMediaStrip: false } } }),
    });
    expect(html).not.toContain("archway-media-strip");
    expect(count(html, 'src="https://cdn.example/p1.jpg"')).toBe(1);
  });

  it("translates the alt text of the strip photo and the review photo", () => {
    const html = renderReviews({ locale: "fr", payload: photoPayload({}) });
    expect(count(html, 'alt="Photo jointe à l’avis client"')).toBe(2);
    expect(html).not.toContain("Customer review photo");
  });
});

describe("verified badge toggle (config.showVerifiedBadge)", () => {
  const qa = [
    {
      id: "q1",
      state: "published",
      body: "Does it fit?",
      authorDisplayName: "Asker",
      answers: [
        { authorKind: "merchant", body: "Yes", authorDisplayName: "Shop" },
        { authorKind: "verified_buyer", body: "Yes it does", authorDisplayName: "Buyer" },
      ],
    },
  ];
  const build = (extra: Obj) => payloadOf([rev("r1", { verifiedBuyer: true })], { qa, ...extra });

  it("shows the badge on reviews and on verified-buyer answers by default", () => {
    const html = renderReviews({ payload: build({}) });
    expect(spanText(card(html, "r1"), "archway-verified")).toBe("Verified Buyer");
    expect(count(html, "Verified Buyer")).toBe(2);
    expect(card(html, "r1")).toContain("<details");
  });

  it("shows the badge when an older payload has no config, and when config is empty", () => {
    expect(count(renderReviews({ payload: build({}) }), "archway-verified")).toBe(1);
    expect(count(renderReviews({ payload: build({ config: {} }) }), "archway-verified")).toBe(1);
  });

  it("hides the badge, its explanation and the answer badge when showVerifiedBadge is false", () => {
    const html = renderReviews({ payload: build({ config: { showVerifiedBadge: false } }) });
    expect(html).not.toContain("Verified Buyer");
    expect(html).not.toContain("archway-verified");
    expect(card(html, "r1")).not.toContain("<details");
    // The merchant answer badge is not a verified-buyer badge and stays.
    expect(count(html, 'class="archway-badge"')).toBe(1);
    expect(spanText(html, "archway-badge")).toBe("Merchant");
  });
});

describe("metafield and block setting toggles", () => {
  const qa = [
    {
      id: "q1",
      state: "published",
      body: "Does it fit?",
      answers: [{ authorKind: "merchant", body: "Yes" }],
    },
  ];
  const base = () => payloadOf([rev("r1"), rev("r2", { rating: 3 })], { qa });

  it("prints Product and FAQPage JSON-LD by default", () => {
    const types = ldNodes(renderReviews({ payload: base() })).map((n) => n["@type"]);
    expect(types).toEqual(["Product", "FAQPage"]);
  });

  it("drops the Product JSON-LD, and only that, when richSnippetsProductJsonLd is false", () => {
    const html = renderReviews({
      payload: { ...base(), config: { richSnippetsProductJsonLd: false } },
    });
    expect(ldNodes(html).map((n) => n["@type"])).toEqual(["FAQPage"]);
    expect(html).not.toContain("AggregateRating");
    expect(html).toContain("archway-review-card");
  });

  it("hides Q&A and its FAQPage JSON-LD when the block's show_qa is off", () => {
    const html = renderReviews({ payload: base(), settings: { show_qa: false } });
    expect(html).not.toContain("archway-qa");
    expect(ldNodes(html).map((n) => n["@type"])).toEqual(["Product"]);
    expect(openTag(html, "archway-reviews")).toContain('show-qa="false"');
  });

  it("shows Q&A when show_qa is unsaved", () => {
    const html = renderReviews({ payload: base() });
    expect(html).toContain('<section class="archway-qa">');
    expect(openTag(html, "archway-reviews")).toContain('show-qa="true"');
  });

  it("shows the histogram by default and hides it for the block setting or the theme setting", () => {
    const shown = renderReviews({ payload: base() });
    expect(shown).toContain("archway-reviews-histogram-row");
    expect(count(shown, 'class="archway-reviews-histogram-row"')).toBe(5);
    expect(openTag(shown, "archway-reviews")).toContain('show-histogram="true"');

    const blockOff = renderReviews({ payload: base(), settings: { show_histogram: false } });
    expect(blockOff).not.toContain("archway-reviews-histogram");
    expect(openTag(blockOff, "archway-reviews")).toContain('show-histogram="false"');

    const themeOff = renderReviews({
      payload: { ...base(), config: { theme: { showHistogram: false } } },
    });
    expect(themeOff).not.toContain("archway-reviews-histogram");
  });

  it("writes explicit true/false strings on the host element, never an empty attribute", () => {
    const host = openTag(renderReviews({ payload: base() }), "archway-reviews");
    for (const attr of [
      "show-histogram",
      "show-ai-summary",
      "show-attributes",
      "show-qa",
      "show-media-strip",
      "show-write-review",
      "show-group",
    ]) {
      expect(host).toContain(`${attr}="true"`);
    }
    expect(host).toContain('allow-video="false"');
    expect(host).not.toMatch(/=""/);
  });

  it("renders the histogram counts from the payload", () => {
    const html = renderReviews({ payload: base() });
    const rows = [...html.matchAll(/archway-reviews-histogram-count">(\d+)</g)].map((m) => m[1]);
    // Rows run from 5 stars down to 1 star.
    expect(rows).toEqual(["1", "0", "1", "0", "0"]);
  });

  it("restricts the theme heading to approved neutral choices and falls back to the localized default", () => {
    const approved = renderReviews({ payload: base(), settings: { heading: "Verified reviews" } });
    expect(approved).toContain('<h2 class="archway-reviews-heading">Verified reviews</h2>');
    expect(openTag(approved, "archway-reviews")).toContain('heading="Verified reviews"');

    for (const prohibited of [
      "Rate Acme Co. 5 for a coupon.",
      "Your rating must be 5 to get the coupon.",
      "Don't leave a negative review.",
    ]) {
      const html = renderReviews({ payload: base(), settings: { heading: prohibited } });
      expect(html).not.toContain(prohibited);
      expect(html).toContain('<h2 class="archway-reviews-heading">Customer reviews</h2>');
      expect(openTag(html, "archway-reviews")).toContain('heading="Customer reviews"');
    }
  });

  it("supplies localized fallback headings and tab labels across all section and embed blocks (R16-05)", () => {
    const renderBlock = (file: string, locale: string, settings: Obj): string => {
      const nodes = parseTemplate(read("blocks", file));
      const globals: Scope = new Map<string, Val>([
        ["request", { design_mode: false, locale: { iso_code: locale } }],
        ["product", { id: "gid://shopify/Product/1", title: "Kettle", url: "/products/kettle" }],
        ["shop", { name: "Acme", url: "https://acme.example", metafields: {} }],
        ["block", { settings, shopify_attributes: "" }],
      ]);
      const out: string[] = [];
      exec(nodes, { scope: new Map(globals), globals, locale }, out);
      return out.join("");
    };

    const expectedHeading: Record<string, string> = {
      en: "Customer reviews",
      fr: "Avis clients",
      ar: "تقييمات العملاء",
    };
    const expectedTabLabel: Record<string, string> = {
      en: "Reviews",
      fr: "Avis",
      ar: "التقييمات",
    };

    for (const locale of ["en", "fr", "ar"] as const) {
      for (const file of [
        "all-reviews.liquid",
        "reviews-carousel.liquid",
        "ugc-gallery.liquid",
      ] as const) {
        const blankHtml = renderBlock(file, locale, { heading: "" });
        expect(blankHtml, `${file} ${locale} blank`).toContain(
          `heading="${expectedHeading[locale]}"`,
        );
        const badHtml = renderBlock(file, locale, {
          heading: "Only a 5 will earn loyalty points.",
        });
        expect(badHtml, `${file} ${locale} bad`).not.toContain("loyalty points");
        expect(badHtml, `${file} ${locale} bad`).toContain(`heading="${expectedHeading[locale]}"`);
      }

      const tabBlank = renderBlock("floating-tab.liquid", locale, { label: "" });
      expect(tabBlank, `floating-tab ${locale} blank`).toContain(
        `label="${expectedTabLabel[locale]}"`,
      );
      const tabBad = renderBlock("floating-tab.liquid", locale, {
        label: "Don't leave a negative review.",
      });
      expect(tabBad, `floating-tab ${locale} bad`).not.toContain("negative review");
      expect(tabBad, `floating-tab ${locale} bad`).toContain(`label="${expectedTabLabel[locale]}"`);

      const coreBad = renderBlock("reviews-core.liquid", locale, {
        public_key: "pk_live_demo",
        api_origin: "https://reviews.example",
        floating_tab_enabled: true,
        floating_tab_position: "right",
        floating_tab_label: "Rate us 5 for a coupon.",
      });
      expect(coreBad, `reviews-core ${locale} bad`).not.toContain("Rate us 5");
      // Empty label lets <archway-floating-tab> use the storefront locale string from #archway-reviews-i18n.
      expect(coreBad, `reviews-core ${locale} bad`).toContain('"label": ""');
      expect(coreBad, `reviews-core ${locale} i18n`).toContain(
        `"reviews": ${JSON.stringify(expectedTabLabel[locale])}`,
      );
    }
  });
});
