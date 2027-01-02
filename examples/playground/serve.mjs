#!/usr/bin/env node
// Storefront playground for the Archway Reviews widgets. Zero dependencies.
//
//   node examples/playground/serve.mjs [--port 4430] [--api http://localhost:3000]
//                                      [--public-key pk_...] [--product 8101]
//
// Serves index.html at `/`, the built storefront bundle at `/widgets/archway-reviews.js` (and the
// forms chunk beside it), the offline sample-data bundle at `/sample-data.js`, widget chrome
// strings at `/i18n/<locale>.json`, and the page defaults at `/config.json`.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLAYGROUND_ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(PLAYGROUND_ROOT, "..", "..");
export const WIDGETS_ROOT = join(REPO_ROOT, "packages", "reviews-widgets", "dist");
const SHOWCASE_HTML = join(REPO_ROOT, "examples", "widgets-showcase.html");
const LOCALES_DIR = join(REPO_ROOT, "extensions", "theme-app-extension", "locales");

export const DEFAULT_PORT = 4430;
export const DEFAULT_API = "http://localhost:3000";
export const BUILD_COMMAND = "pnpm build:widgets";
// Relative, so the same page works at `/` here and under a GitHub Pages project path.
export const BUNDLE_PATH = "widgets/archway-reviews.js";

/** Widget locale to the theme locale file that holds its chrome strings. */
export const LOCALE_FILES = {
  en: "en.default.json",
  es: "es.json",
  fr: "fr.json",
  de: "de.json",
  it: "it.json",
  pt: "pt-BR.json",
  nl: "nl.json",
  sv: "sv.json",
  da: "da.json",
  no: "nb.json",
  fi: "fi.json",
  pl: "pl.json",
  ja: "ja.json",
  ko: "ko.json",
  zh: "zh-CN.json",
  ar: "ar.json",
  he: "he.json",
  tr: "tr.json",
};

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".map": "application/json; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
};

/** The page's inline defaults: `<script type="application/json" id="playground-config">`. */
const CONFIG_TAG = /(<script type="application\/json" id="playground-config">)[\s\S]*?(<\/script>)/;

export function widgetsBuilt() {
  return existsSync(join(WIDGETS_ROOT, "archway-reviews.js"));
}

/**
 * The page's defaults. URL query parameters (`?api=&pk=&product=&mode=`) override them in the page.
 */
export function playgroundConfig({ api = DEFAULT_API, publicKey = null, product = null } = {}) {
  return {
    api,
    publicKey,
    product,
    widgetsBuilt: widgetsBuilt(),
    buildCommand: BUILD_COMMAND,
    bundlePath: BUNDLE_PATH,
  };
}

/** The file under `root` that `urlPath` names, or null when it resolves outside `root`. */
function within(root, urlPath) {
  const file = resolve(root, `.${urlPath}`);
  return file === root || file.startsWith(root + sep) ? file : null;
}

/** The playground page with `config` inlined as its defaults. */
export async function renderPage(config) {
  const html = await readFile(join(PLAYGROUND_ROOT, "index.html"), "utf8");
  const json = JSON.stringify(config).replaceAll("<", "\\u003c");
  return html.replace(CONFIG_TAG, (_, open, close) => open + json + close);
}

/** The showcase page inlines the offline mock-API bundle; it is its largest inline script. */
export async function sampleData() {
  const html = await readFile(SHOWCASE_HTML, "utf8");
  let largest = "";
  for (const [, body] of html.matchAll(/<script>([\s\S]*?)<\/script>/g))
    if (body.length > largest.length) largest = body;
  return largest.trim();
}

/** The widget chrome strings for `locale` as JSON, or null for a locale the widgets lack. */
export async function localeStrings(locale) {
  const name = Object.hasOwn(LOCALE_FILES, locale) ? LOCALE_FILES[locale] : null;
  if (!name) return null;
  const theme = JSON.parse(await readFile(join(LOCALES_DIR, name), "utf8"));
  return JSON.stringify(theme.archway_reviews.widget);
}

function send(res, status, type, body) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

export function createPlaygroundServer(options = {}) {
  const config = () => playgroundConfig(options);
  return createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("x-content-type-options", "nosniff");
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, HEAD, OPTIONS" });
      return res.end();
    }
    if (req.method !== "GET" && req.method !== "HEAD")
      return send(res, 405, "text/plain; charset=utf-8", "Method not allowed\n");

    let path;
    try {
      path = decodeURIComponent((req.url ?? "/").split("?")[0]);
    } catch {
      return send(res, 400, "text/plain; charset=utf-8", "Bad request\n");
    }
    if (path.includes("\0")) return send(res, 400, "text/plain; charset=utf-8", "Bad request\n");

    try {
      if (path === "/" || path === "/index.html")
        return send(res, 200, CONTENT_TYPES[".html"], await renderPage(config()));
      if (path === "/config.json")
        return send(res, 200, CONTENT_TYPES[".json"], JSON.stringify(config(), null, 2));
      if (path === "/sample-data.js")
        return send(res, 200, CONTENT_TYPES[".js"], await sampleData());
      const locale = /^\/i18n\/([a-z]{2})\.json$/.exec(path)?.[1];
      if (locale !== undefined) {
        const strings = await localeStrings(locale);
        if (strings === null)
          return send(res, 404, "text/plain; charset=utf-8", "Unknown locale\n");
        return send(res, 200, CONTENT_TYPES[".json"], strings);
      }

      const inWidgets = path.startsWith("/widgets/");
      const root = inWidgets ? WIDGETS_ROOT : PLAYGROUND_ROOT;
      const file = within(root, inWidgets ? path.slice("/widgets".length) : path);
      if (!file) return send(res, 403, "text/plain; charset=utf-8", "Forbidden\n");
      if (inWidgets && !widgetsBuilt())
        return send(
          res,
          404,
          "text/plain; charset=utf-8",
          `The widget bundle is not built. Run: ${BUILD_COMMAND}\n`,
        );
      const type = CONTENT_TYPES[extname(file)];
      if (!type) return send(res, 404, "text/plain; charset=utf-8", "Not found\n");
      return send(res, 200, type, await readFile(file));
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "EISDIR")
        return send(res, 404, "text/plain; charset=utf-8", "Not found\n");
      console.error(error);
      return send(res, 500, "text/plain; charset=utf-8", "Internal error\n");
    }
  });
}

/** `--name value` and `--name=value`. */
function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) throw new Error(`Unexpected argument: ${argv[i]}`);
    flags[match[1]] = match[2] ?? argv[++i];
  }
  return flags;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const flags = parseFlags(process.argv.slice(2));
  const port = Number(flags.port ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid --port: ${flags.port}`);
    process.exit(1);
  }
  const server = createPlaygroundServer({
    api: flags.api ?? DEFAULT_API,
    publicKey: flags["public-key"] ?? null,
    product: flags.product ?? null,
  });
  server.listen(port, "127.0.0.1", () => {
    const { port: bound } = server.address();
    console.log(`Archway Reviews playground: http://127.0.0.1:${bound}/`);
    if (!widgetsBuilt())
      console.log(
        `The widget bundle is not built, so only sample data works. Build it with: ${BUILD_COMMAND}`,
      );
  });
}
