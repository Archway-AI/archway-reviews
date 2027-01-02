#!/usr/bin/env node
// Exports the playground as a static site that needs no server, no install and no network.
//
//   pnpm build:widgets && node examples/playground/build-demo.mjs [--out docs/demo]
//
// Writes index.html with every locale's strings inlined, sample-data.js and
// widgets/archway-reviews*.js.
// .github/workflows/pages-demo.yml runs this and deploys the folder to GitHub Pages.

import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  BUILD_COMMAND,
  LOCALE_FILES,
  WIDGETS_ROOT,
  localeStrings,
  playgroundConfig,
  renderPage,
  sampleData,
  widgetsBuilt,
} from "./serve.mjs";

const WIDGET_FILES = ["archway-reviews.js", "archway-reviews-forms.js"];

const { values } = parseArgs({ options: { out: { type: "string" } } });
const out = values.out
  ? resolve(values.out)
  : fileURLToPath(new URL("../../docs/demo", import.meta.url));

if (!widgetsBuilt()) {
  console.error(`The widget bundle is not built. Run: ${BUILD_COMMAND}`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "widgets"), { recursive: true });

const strings = {};
for (const locale of Object.keys(LOCALE_FILES))
  strings[locale] = JSON.parse(await localeStrings(locale));
const page = await renderPage({ ...playgroundConfig(), static: true, strings });
writeFileSync(join(out, "index.html"), page);
writeFileSync(join(out, "sample-data.js"), (await sampleData()) + "\n");
for (const file of WIDGET_FILES) copyFileSync(join(WIDGETS_ROOT, file), join(out, "widgets", file));

console.log(`Wrote the static demo to ${out}`);
