// Import boundaries, checked on every PR. The domain core is pure: no database, no HTTP, no host
// code, so R0's two-host shell can wrap it. Layers point one way: domain <- store <- service.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface Violation {
  file: string;
  specifier: string;
  rule: string;
}

const DOMAIN_NODE_BUILTINS = new Set(["node:crypto"]);
// A layer may import another layer only when it is listed here.
const ALLOWED_LAYERS: Record<string, readonly string[]> = {
  domain: ["domain"],
  store: ["domain", "store"],
  service: ["domain", "store", "service"],
  api: ["domain", "store", "service", "api"],
};

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (name.endsWith(".ts") || name.endsWith(".tsx")) yield path;
  }
}

function specifiers(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(
    /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
  )) {
    found.push(match[1] as string);
  }
  for (const match of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) {
    found.push(match[1] as string);
  }
  for (const match of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push(match[1] as string);
  }
  return found;
}

function layerOf(srcRoot: string, absolute: string): string | undefined {
  const [first] = relative(srcRoot, absolute).split(sep);
  return first && first in ALLOWED_LAYERS ? first : undefined;
}

function isUnderTestDir(repoRoot: string, absolute: string): boolean {
  const rel = relative(join(repoRoot, "test"), absolute);
  return rel === "" || (!rel.startsWith("..") && rel !== "..");
}

export function checkBoundaries(srcRoot: string, repoRoot = resolve(srcRoot, "..")): Violation[] {
  const violations: Violation[] = [];
  for (const file of sourceFiles(srcRoot)) {
    const layer = layerOf(srcRoot, file);
    const shown = relative(srcRoot, file).split(sep).join("/");
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        const resolved = resolve(dirname(file), specifier);
        if (isUnderTestDir(repoRoot, resolved)) {
          violations.push({
            file: shown,
            specifier,
            rule: "production source may not import from test/",
          });
          continue;
        }
        if (!layer) continue;
        const target = layerOf(srcRoot, resolved);
        if (target && !(ALLOWED_LAYERS[layer] as readonly string[]).includes(target)) {
          violations.push({ file: shown, specifier, rule: `${layer} may not import ${target}` });
        }
      } else if (layer === "domain" && !DOMAIN_NODE_BUILTINS.has(specifier)) {
        violations.push({
          file: shown,
          specifier,
          rule: "the domain core imports only node:crypto",
        });
      }
    }
  }
  return violations;
}

const REVIEW_CORE_FORBIDDEN_IMPORTS = /integration-delivery|klaviyo-sync|helpdesk-routing/;

function* filesMatching(dir: string, pattern: RegExp): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* filesMatching(path, pattern);
    else if (pattern.test(name)) yield path;
  }
}

export function checkRepoHygiene(repoRoot: string): Violation[] {
  const violations: Violation[] = [];

  // 1. review-core imports no integration sender.
  const reviewCorePath = join(repoRoot, "src", "service", "review-core.ts");
  for (const specifier of specifiers(readFileSync(reviewCorePath, "utf8"))) {
    if (REVIEW_CORE_FORBIDDEN_IMPORTS.test(specifier)) {
      violations.push({
        file: "src/service/review-core.ts",
        specifier,
        rule: "review-core may not import integration senders",
      });
    }
  }

  // 2. packages/reviews-widgets/src stays self-contained (never escapes package src or imports src/domain).
  const widgetsSrcRoot = join(repoRoot, "packages", "reviews-widgets", "src");
  for (const file of sourceFiles(widgetsSrcRoot)) {
    const shown = relative(repoRoot, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    for (const specifier of specifiers(text)) {
      if (specifier.includes("src/domain")) {
        violations.push({
          file: shown,
          specifier,
          rule: "@archwayai/reviews-widgets must stay self-contained without src/domain",
        });
        continue;
      }
      if (specifier.startsWith(".")) {
        const resolved = resolve(dirname(file), specifier);
        const rel = relative(widgetsSrcRoot, resolved);
        if (rel.startsWith("..") || rel === "..") {
          violations.push({
            file: shown,
            specifier,
            rule: "@archwayai/reviews-widgets must stay self-contained inside packages/reviews-widgets/src",
          });
        }
      }
    }
  }

  // 3. extensions/customer-account-ui/src runs in Shopify UI extension sandbox (no node: built-ins).
  const customerAccountSrcRoot = join(repoRoot, "extensions", "customer-account-ui", "src");
  for (const file of sourceFiles(customerAccountSrcRoot)) {
    const shown = relative(repoRoot, file).split(sep).join("/");
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) {
        violations.push({
          file: shown,
          specifier,
          rule: "Shopify customer-account UI extension may not import node: built-ins",
        });
      }
    }
  }

  // 4. Archway New v3 typography in Studio: never reference Inter or Instrument Serif.
  const studioRoot = join(repoRoot, "apps", "admin", "src", "studio");
  for (const file of filesMatching(studioRoot, /\.(tsx?|css)$/)) {
    const shown = relative(repoRoot, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (/Instrument Serif/i.test(text)) {
      violations.push({
        file: shown,
        specifier: "Instrument Serif",
        rule: "Archway New v3 Studio typography forbids Instrument Serif",
      });
    }
    if (/["'\s,]Inter["',;\s]/.test(text)) {
      violations.push({
        file: shown,
        specifier: "Inter",
        rule: "Archway New v3 Studio typography forbids Inter",
      });
    }
  }

  // 5. Clean-room Studio source: never leak internal package scopes or placeholder secrets.
  const adminSrcRoot = join(repoRoot, "apps", "admin", "src");
  for (const file of filesMatching(adminSrcRoot, /\.(tsx?|css)$/)) {
    const shown = relative(repoRoot, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    const match = /@archway-ai\/|REPLACE_WITH_|CHANGE_ME/.exec(text);
    if (match) {
      violations.push({
        file: shown,
        specifier: match[0],
        rule: "Studio source must stay clean-room without internal scopes or secret placeholders",
      });
    }
  }

  // 6. Both CSV and canonical import pipelines must share src/domain/import-status.ts as the
  //    single source of truth for vendor moderation/visibility classification.
  for (const rel of ["src/domain/csv-vendors.ts", "src/domain/canonical-migration.ts"]) {
    const full = join(repoRoot, rel);
    const imports = specifiers(readFileSync(full, "utf8"));
    if (!imports.includes("./import-status.ts")) {
      violations.push({
        file: rel,
        specifier: "./import-status.ts",
        rule: "import pipelines must classify vendor statuses via src/domain/import-status.ts (never hand-sync status tables)",
      });
    }
  }

  return violations;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const violations = [
    ...checkBoundaries(join(repoRoot, "src"), repoRoot),
    ...checkBoundaries(join(repoRoot, "apps", "admin", "src"), repoRoot),
    ...checkRepoHygiene(repoRoot),
  ];
  for (const v of violations) console.error(`${v.file}: imports ${v.specifier} (${v.rule})`);
  if (violations.length > 0) process.exit(1);
  console.log("boundaries ok");
}
