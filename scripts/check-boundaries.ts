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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const violations = [
    ...checkBoundaries(join(repoRoot, "src"), repoRoot),
    ...checkBoundaries(join(repoRoot, "apps", "admin", "src"), repoRoot),
  ];
  for (const v of violations) console.error(`${v.file}: imports ${v.specifier} (${v.rule})`);
  if (violations.length > 0) process.exit(1);
  console.log("boundaries ok");
}
