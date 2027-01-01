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

/**
 * Comma-separated literal brand names from `FORBIDDEN_BRAND_PATTERNS`, matched case-insensitively.
 * Unset or blank means no brand check. The names stay outside this public repository.
 */
export function parseForbiddenBrands(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** Studio source never names a private `@archway-ai/` workspace package or a listed brand. */
export function checkStudioCleanRoom(
  repoRoot: string,
  brands: readonly string[] = parseForbiddenBrands(process.env.FORBIDDEN_BRAND_PATTERNS),
): Violation[] {
  const violations: Violation[] = [];
  const lowered = brands.map((brand) => brand.toLowerCase());
  for (const file of filesMatching(join(repoRoot, "apps", "admin", "src"), /\.(tsx?|css)$/)) {
    const shown = relative(repoRoot, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (text.includes("@archway-ai/")) {
      violations.push({
        file: shown,
        specifier: "@archway-ai/",
        rule: "Studio source must not name private @archway-ai/ workspace packages",
      });
    }
    const placeholder = /REPLACE_WITH_|CHANGE_ME/.exec(text);
    if (placeholder) {
      violations.push({
        file: shown,
        specifier: placeholder[0],
        rule: "Studio source must stay clean-room without secret placeholders",
      });
    }
    const lower = text.toLowerCase();
    for (const [i, brand] of lowered.entries()) {
      if (lower.includes(brand)) {
        violations.push({
          file: shown,
          specifier: brands[i] as string,
          rule: "Studio source must stay clean-room without private client names",
        });
      }
    }
  }
  return violations;
}

const CLEAN_ROOM_DIRS = [
  "src",
  "apps",
  "extensions",
  "packages",
  "docs",
  "examples",
  "scripts",
  "test",
] as const;

const CLEAN_ROOM_TEXT_EXT =
  /\.(?:tsx?|mjs|cjs|js|css|json|md|html|liquid|sql|csv|yml|yaml|toml|sh)$/i;

function* textFilesForCleanRoom(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) yield* textFilesForCleanRoom(path);
    else if (CLEAN_ROOM_TEXT_EXT.test(name)) yield path;
  }
}

/** Repository-wide brand check when `FORBIDDEN_BRAND_PATTERNS` is configured. */
export function checkRepoBrandCleanRoom(
  repoRoot: string,
  brands: readonly string[] = parseForbiddenBrands(process.env.FORBIDDEN_BRAND_PATTERNS),
): Violation[] {
  if (brands.length === 0) return [];
  const violations: Violation[] = [];
  const lowered = brands.map((brand) => brand.toLowerCase());
  for (const topDir of CLEAN_ROOM_DIRS) {
    const absDir = join(repoRoot, topDir);
    let isDir = false;
    try {
      isDir = statSync(absDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    for (const file of textFilesForCleanRoom(absDir)) {
      const shown = relative(repoRoot, file).split(sep).join("/");
      const lower = readFileSync(file, "utf8").toLowerCase();
      for (const [i, brand] of lowered.entries()) {
        if (lower.includes(brand)) {
          violations.push({
            file: shown,
            specifier: brands[i] as string,
            rule: "repository files must stay clean-room without configured private client names",
          });
        }
      }
    }
  }
  return violations;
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

  // 5. Clean-room Studio source + repo-wide configured brand check.
  violations.push(...checkStudioCleanRoom(repoRoot));
  violations.push(...checkRepoBrandCleanRoom(repoRoot));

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

  // 7. Offline CLI entrypoints must stay free of static api/service/store imports so commands like
  //    `node src/cli/reviews-cli-main.ts migrate preview` run on bare Node without `pnpm install`.
  for (const rel of [
    "src/cli/reviews-cli.ts",
    "src/cli/agent-pack.ts",
    "src/cli/migrate-preview.ts",
  ]) {
    const full = join(repoRoot, rel);
    const source = readFileSync(full, "utf8");
    for (const match of source.matchAll(
      /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
    )) {
      const specifier = match[1] as string;
      if (
        specifier.startsWith("../api/") ||
        specifier.startsWith("../service/") ||
        specifier.startsWith("../store/")
      ) {
        violations.push({
          file: rel,
          specifier,
          rule: "offline CLI modules may not statically import api, service, or store modules",
        });
      }
    }
  }

  // 8. Customer Accounts UI extension solicitation guard must match src/domain/incentive-disclosure.ts
  //    byte-for-byte so server and extension copy guards can never drift apart.
  const domainDisclosure = readFileSync(
    join(repoRoot, "src", "domain", "incentive-disclosure.ts"),
    "utf8",
  );
  const extDisclosure = readFileSync(
    join(repoRoot, "extensions", "customer-account-ui", "src", "incentive-disclosure.ts"),
    "utf8",
  );
  if (extDisclosure !== domainDisclosure) {
    violations.push({
      file: "extensions/customer-account-ui/src/incentive-disclosure.ts",
      specifier: "src/domain/incentive-disclosure.ts",
      rule: "customer-account-ui/src/incentive-disclosure.ts must stay byte-for-byte identical to src/domain/incentive-disclosure.ts",
    });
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
