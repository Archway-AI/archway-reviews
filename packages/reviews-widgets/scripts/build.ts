// Builds the storefront widgets.
//
//   node scripts/build.ts            write every output
//   node scripts/build.ts --check    build in memory; exit 1 if a committed output is stale
//
// Outputs (paths relative to the repository root). `dist/` is what npm publishes (see package.json
// `exports`); it is not committed.
//   packages/reviews-widgets/dist/index.js                  ESM: SSR renderers, JSON-LD, hydration, telemetry
//   packages/reviews-widgets/dist/elements.js               ESM bundle of the custom elements
//   packages/reviews-widgets/dist/types/**.d.ts             declarations for both ESM entries
//   packages/reviews-widgets/dist/widgets.iife.js           storefront IIFE
//   packages/reviews-widgets/dist/archway-reviews.js        same IIFE under its CDN name
//   packages/reviews-widgets/dist/archway-reviews-forms.js  on-demand chunk the IIFE loads (forms, lightbox, JSON-LD)
//   packages/reviews-widgets/dist/archway-reviews.d.ts      element and JSX types (types/archway-reviews.d.ts)
//   packages/reviews-widgets/dist/jsx.d.ts                  JSX intrinsic element types (types/jsx.d.ts)
//   packages/reviews-widgets/dist/react.d.ts                React 19 `React.JSX` types (types/react.d.ts)
//   extensions/theme-app-extension/assets/archway-reviews.js  byte-identical copy of the IIFE
//   extensions/theme-app-extension/assets/archway-reviews-forms.js  byte-identical copy of the chunk
//   examples/widgets-showcase.html                          self-contained demo page

import { build, type Plugin } from "esbuild";
import ts from "typescript";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = join(PACKAGE_DIR, "..", "..");

/** The storefront IIFE must stay under this many gzip bytes. */
// "25 KB" read strictly (decimal), so the bundle passes under either reading.
export const IIFE_GZIP_BUDGET = 25_000;

const THEME_ASSET = "extensions/theme-app-extension/assets/archway-reviews.js";
const THEME_FORMS_ASSET = "extensions/theme-app-extension/assets/archway-reviews-forms.js";
const SHOWCASE_HTML = "examples/widgets-showcase.html";
const PKG = "packages/reviews-widgets";
const SHOWCASE_MARKER = "/* ARCHWAY_SHOWCASE_BUNDLE */";

/** Outputs that are committed, so `--check` compares them. */
export const COMMITTED_OUTPUTS: readonly string[] = [THEME_ASSET, THEME_FORMS_ASSET, SHOWCASE_HTML];

export interface BuildFile {
  /** Repository-relative, forward slashes. */
  readonly path: string;
  readonly contents: Uint8Array;
}

export interface BuildResult {
  readonly files: BuildFile[];
  readonly iifeGzipBytes: number;
  readonly iifeDefaultGzipBytes: number;
  /** The forms chunk. It loads on the first click that needs a form, so it is outside the IIFE budget. */
  readonly formsGzipBytes: number;
  readonly esmGzipBytes: number;
}

export interface BuildOptions {
  readonly write: boolean;
  /** Entry points relative to the package folder. Tests and smoke runs may override them. */
  readonly entries?: {
    esm?: string;
    ssr?: string;
    iife?: string;
    showcase?: string;
    forms?: string;
  };
  /** Emit `dist/types/**.d.ts` with the TypeScript compiler. Default true. */
  readonly declarations?: boolean;
}

function readVersion(): string {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8")) as {
    version: string;
  };
  return manifest.version;
}

export const BROWSER_TARGETS = ["chrome100", "edge100", "firefox100", "safari15.4"] as const;

/**
 * The storefront IIFE resolves `./lazy-forms.ts` to `./lazy-forms-remote.ts`, so the shopper forms
 * are a sibling script fetched on first use instead of part of the main script.
 */
const lazyForms: Plugin = {
  name: "lazy-forms",
  setup(b) {
    // Any relative import of the module (`./lazy-forms.ts`, `./elements/lazy-forms.ts`).
    b.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?lazy-forms\.ts$/ }, (args) => ({
      path: join(args.resolveDir, args.path.replace(/lazy-forms\.ts$/, "lazy-forms-remote.ts")),
    }));
  },
};

/**
 * Drops the whitespace CSS does not read: each run becomes one space, then none next to `{`, `}`,
 * `;`, `,` or `>`, before `!important`, or before a `}` that ends a declaration list. Nothing else
 * changes, so a template must not hold quoted text with spaces, or `+` and `~` combinators. The
 * element CSS holds neither; `calc()` keeps the spaces around its operators. A `${}` slot is left
 * as it is, and so is one space beside it, since its text is unknown here.
 */
export function shrinkCss(css: string): string {
  return css
    .split(/(\$\{[^}]*\})/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/\s+/g, " ")
            .replace(/ ?([{};,>]) ?/g, "$1")
            .replace(/ !important/g, "!important")
            .replace(/@media \(/g, "@media(")
            .replace(/;\}/g, "}"),
    )
    .join("")
    .trim();
}

/** A template literal assigned to a `*CSS` or `*TOKENS` constant, as the elements write their CSS. */
const CSS_TEMPLATE = /(\bconst\s+\w*(?:CSS|TOKENS)\s*=\s*)`((?:[^`\\]|\\[\s\S])*)`/g;

/** Shrinks the whitespace in the element sources' CSS template strings. JavaScript is not touched. */
const cssWhitespace: Plugin = {
  name: "css-whitespace",
  setup(b) {
    b.onLoad({ filter: /[\\/]src[\\/]elements[\\/][^\\/]+\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, "utf8").replace(
        CSS_TEMPLATE,
        (_, head: string, css: string) => `${head}\`${shrinkCss(css)}\``,
      ),
      loader: "ts",
    }));
  },
};

async function bundle(
  entry: string,
  format: "esm" | "iife",
  options: { banner?: string; demo?: boolean; plugins?: Plugin[]; minify?: boolean } = {},
): Promise<string> {
  const { banner, demo = false, plugins = [], minify = true } = options;
  const result = await build({
    entryPoints: [join(PACKAGE_DIR, entry)],
    bundle: true,
    write: false,
    minify,
    format,
    // Only the offline showcase may show `blob:` demo images (see `safeUrl` in src/elements/dom.ts).
    define: { __ARCHWAY_DEMO__: String(demo) },
    // Browsers with native custom elements, shadow DOM and class fields. Naming versions, not a
    // spec year, lets esbuild down-level only what these browsers lack.
    target: [...BROWSER_TARGETS],
    platform: "browser",
    legalComments: "none",
    logLevel: "silent",
    plugins: [cssWhitespace, ...plugins],
    ...(banner ? { banner: { js: banner } } : {}),
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error(`esbuild produced no output for ${entry}`);
  return output.text;
}

/**
 * Declarations for the ESM entries, as `dist/types/<path under src>.d.ts`. The sources import with
 * `.ts` extensions; the declarations name `.js`, which every TypeScript resolution mode maps to the
 * `.d.ts` beside it.
 */
function declarationFiles(entries: readonly string[]): BuildFile[] {
  const srcDir = join(PACKAGE_DIR, "src");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: [],
    strict: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    declaration: true,
    emitDeclarationOnly: true,
    skipLibCheck: true,
    rootDir: srcDir,
    outDir: join(PACKAGE_DIR, "dist", "types"),
  };
  const files: BuildFile[] = [];
  const program = ts.createProgram(
    entries.map((entry) => join(PACKAGE_DIR, entry)),
    options,
  );
  const result = program.emit(undefined, (fileName, text) => {
    const path = fileName.slice(REPO_ROOT.length + 1).replaceAll("\\", "/");
    files.push({
      path,
      contents: bytes(
        text.replace(/(from\s+|import\()(["'])(\.{1,2}\/[^"']+)\.ts\2/g, "$1$2$3.js$2"),
      ),
    });
  });
  const problems = ts
    .getPreEmitDiagnostics(program)
    .concat(result.diagnostics)
    .filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (problems.length > 0) {
    throw new Error(
      ts.formatDiagnostics(problems, {
        getCanonicalFileName: (f) => f,
        getCurrentDirectory: () => PACKAGE_DIR,
        getNewLine: () => "\n",
      }),
    );
  }
  return files.toSorted((a, b) => a.path.localeCompare(b.path));
}

/** An inline script must not contain a sequence that ends the element or opens an HTML comment. */
function escapeInlineScript(code: string): string {
  return code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");
}

const encoder = new TextEncoder();
const bytes = (text: string): Uint8Array => encoder.encode(text);

export async function buildWidgets(options: BuildOptions): Promise<BuildResult> {
  const entries = {
    esm: options.entries?.esm ?? "src/elements/index.ts",
    ssr: options.entries?.ssr ?? "src/index.ts",
    iife: options.entries?.iife ?? "src/browser.ts",
    showcase: options.entries?.showcase ?? "src/showcase.ts",
    forms: options.entries?.forms ?? "src/forms-entry.ts",
  };
  const version = readVersion();
  const banner = `/* @archwayai/reviews-widgets ${version} — generated by packages/reviews-widgets/scripts/build.ts; do not edit */`;

  const [esm, ssr, iife, forms, showcase] = await Promise.all([
    bundle(entries.esm, "esm"),
    // Readable ESM: bundlers minify their own output, and stack traces stay legible.
    bundle(entries.ssr, "esm", { minify: false }),
    bundle(entries.iife, "iife", { banner, plugins: [lazyForms] }),
    bundle(entries.forms, "iife", { banner }),
    bundle(entries.showcase, "iife", { demo: true }),
  ]);

  const template = readFileSync(
    join(PACKAGE_DIR, "showcase", "widgets-showcase.template.html"),
    "utf8",
  );
  if (!template.includes(SHOWCASE_MARKER)) {
    throw new Error(`The showcase template has no ${SHOWCASE_MARKER} placeholder`);
  }
  // A function replacer keeps `$&` and friends in the bundle literal.
  const html = template.replace(SHOWCASE_MARKER, () => escapeInlineScript(showcase.trimEnd()));

  const types = readFileSync(join(PACKAGE_DIR, "types", "archway-reviews.d.ts"));
  const reactTypes = readFileSync(join(PACKAGE_DIR, "types", "react.d.ts"));
  const jsxTypes = readFileSync(join(PACKAGE_DIR, "types", "jsx.d.ts"));

  const files: BuildFile[] = [
    { path: `${PKG}/dist/index.js`, contents: bytes(ssr) },
    { path: `${PKG}/dist/elements.js`, contents: bytes(esm) },
    { path: `${PKG}/dist/widgets.iife.js`, contents: bytes(iife) },
    { path: `${PKG}/dist/archway-reviews.js`, contents: bytes(iife) },
    { path: `${PKG}/dist/archway-reviews-forms.js`, contents: bytes(forms) },
    { path: `${PKG}/dist/archway-reviews.d.ts`, contents: new Uint8Array(types) },
    { path: `${PKG}/dist/react.d.ts`, contents: new Uint8Array(reactTypes) },
    { path: `${PKG}/dist/jsx.d.ts`, contents: new Uint8Array(jsxTypes) },
    ...(options.declarations === false ? [] : declarationFiles([entries.ssr, entries.esm])),
    { path: THEME_ASSET, contents: bytes(iife) },
    { path: THEME_FORMS_ASSET, contents: bytes(forms) },
    { path: SHOWCASE_HTML, contents: bytes(html) },
  ];

  if (options.write) {
    for (const file of files) {
      const target = join(REPO_ROOT, file.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.contents);
    }
  }

  return {
    files,
    iifeGzipBytes: gzipSync(bytes(iife), { level: 9 }).length,
    iifeDefaultGzipBytes: gzipSync(bytes(iife)).length,
    formsGzipBytes: gzipSync(bytes(forms), { level: 9 }).length,
    esmGzipBytes: gzipSync(bytes(esm), { level: 9 }).length,
  };
}

function formatSizes(files: readonly BuildFile[]): string {
  return files
    .map((file) => {
      const gzip = gzipSync(file.contents, { level: 9 }).length;
      return `${file.path.padEnd(64)} ${String(file.contents.length).padStart(8)} raw ${String(gzip).padStart(7)} gzip`;
    })
    .join("\n");
}

function stale(files: readonly BuildFile[]): string[] {
  return files
    .filter((file) => COMMITTED_OUTPUTS.includes(file.path))
    .filter((file) => {
      const target = join(REPO_ROOT, file.path);
      return !existsSync(target) || !Buffer.from(file.contents).equals(readFileSync(target));
    })
    .map((file) => file.path);
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const result = await buildWidgets({ write: !check });
  const declarations = result.files.filter((file) => file.path.includes("/dist/types/"));
  console.log(formatSizes(result.files.filter((file) => !declarations.includes(file))));
  console.log(`${PKG}/dist/types/: ${declarations.length} declaration files`);

  console.log(
    `Storefront gzip bytes (default / level 9): ${result.iifeDefaultGzipBytes} / ${result.iifeGzipBytes}`,
  );
  if (Math.max(result.iifeGzipBytes, result.iifeDefaultGzipBytes) >= IIFE_GZIP_BUDGET) {
    console.error(
      `The storefront IIFE must stay under ${IIFE_GZIP_BUDGET} bytes at both gzip levels.`,
    );
    process.exitCode = 1;
  }
  if (check) {
    const outOfDate = stale(result.files);
    for (const path of outOfDate)
      console.error(`Out of date: ${path}. Run the build and commit it.`);
    if (outOfDate.length > 0) process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
