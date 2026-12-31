// Checked-in bare-metal deploy/verify CLI and static deploy-contract checker.
//
// Usage:
//   node scripts/bare-metal-verify.ts --check-static [--root <dir>]
//   node scripts/bare-metal-verify.ts --check-build [--root <dir>]
//   node scripts/bare-metal-verify.ts --systemd-args --service studio|api --unit <name> \
//     --systemd-env-file <abs-path> --port <port> [--working-dir <abs-dir>] [--user <user>] \
//     [--description <text>] [--env KEY=VAL]
//   node scripts/bare-metal-verify.ts --probe-url <http://127.0.0.1:PORT> [--service studio|api]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADMIN_CLIENT_MANIFEST_REL,
  ADMIN_CLIENT_REPO_DIR,
  ADMIN_CLIENT_WRONG_INDEX,
} from "../apps/admin/src/studio/build-contract.ts";
import {
  auditDeployFiles,
  buildSystemdRunArgs,
  serviceContract,
  validateAdminBuildManifest,
  type BareMetalViolation,
  type ReviewsBareMetalService,
} from "./bare-metal-verify-lib.ts";

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".js",
  ".sh",
  ".yml",
  ".yaml",
  ".md",
]);

function* walkFiles(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (name === "node_modules" || name === "dist" || name === ".git") continue;
      yield* walkFiles(full);
    } else {
      yield full;
    }
  }
}

function shouldAuditFile(rel: string): boolean {
  if (rel === "Dockerfile" || rel === "apps/admin/Dockerfile") return true;
  for (const ext of TEXT_EXTENSIONS) {
    if (rel.endsWith(ext)) return true;
  }
  return false;
}

export function collectDeployAuditFiles(repoRoot: string): Map<string, string> {
  const files = new Map<string, string>();
  const singleFiles = [
    "Dockerfile",
    "apps/admin/Dockerfile",
    "apps/admin/vite.config.ts",
    "apps/admin/src/studio/server.ts",
    "README.md",
  ];
  for (const rel of singleFiles) {
    const full = join(repoRoot, rel);
    if (existsSync(full) && statSync(full).isFile()) {
      files.set(rel, readFileSync(full, "utf8"));
    }
  }
  for (const dir of ["scripts", "docs", ".github/workflows"]) {
    for (const full of walkFiles(join(repoRoot, dir))) {
      const rel = relative(repoRoot, full).split(sep).join("/");
      if (!shouldAuditFile(rel)) continue;
      files.set(rel, readFileSync(full, "utf8"));
    }
  }
  return files;
}

export function auditRepoDeployContracts(repoRoot: string): BareMetalViolation[] {
  return auditDeployFiles(collectDeployAuditFiles(repoRoot));
}

export function verifyAdminBuildArtifacts(repoRoot: string): BareMetalViolation[] {
  const clientRoot = join(repoRoot, ADMIN_CLIENT_REPO_DIR);
  const existingRelPaths = new Set<string>();
  if (existsSync(clientRoot) && statSync(clientRoot).isDirectory()) {
    for (const full of walkFiles(clientRoot)) {
      existingRelPaths.add(relative(clientRoot, full).split(sep).join("/"));
    }
  }
  const manifestPath = join(clientRoot, ADMIN_CLIENT_MANIFEST_REL);
  const manifestRaw = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : null;
  const hasWrongLegacyIndex = existsSync(join(repoRoot, ADMIN_CLIENT_WRONG_INDEX));
  return validateAdminBuildManifest(manifestRaw, existingRelPaths, { hasWrongLegacyIndex });
}

function parseOptionValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function parseServiceFlag(raw: string): ReviewsBareMetalService {
  if (raw === "studio" || raw === "api") return raw;
  throw new Error(`--service must be "studio" or "api", received ${JSON.stringify(raw)}`);
}

async function probeServiceReadiness(
  baseUrl: string,
  service: ReviewsBareMetalService,
  timeoutMs: number,
): Promise<void> {
  const contract = serviceContract(service);
  const target = new URL(contract.readyPath, baseUrl);
  const response = await fetch(target, {
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Readiness probe ${target.href} returned HTTP ${response.status}: ${body}`);
  }
  console.log(JSON.stringify({ ok: true, service, url: target.href, status: response.status }));
}

function reportViolations(label: string, violations: readonly BareMetalViolation[]): number {
  for (const v of violations) {
    console.error(`${v.file}: ${v.detail} (${v.rule})`);
  }
  if (violations.length > 0) return 1;
  console.log(`${label} ok`);
  return 0;
}

async function runCli(argv: readonly string[]): Promise<number> {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let mode: "static" | "build" | "systemd" | "probe" | null = null;
  let root = defaultRoot;
  let service: ReviewsBareMetalService = "studio";
  let unit = "";
  const envFiles: string[] = [];
  let port: number | undefined;
  let workingDirectory: string | undefined;
  let user: string | undefined;
  let description: string | undefined;
  const extraEnv: Record<string, string> = {};
  let nodeBin: string | undefined;
  let probeUrl = "";
  let timeoutMs = 5_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--check-static") {
      mode = "static";
    } else if (arg === "--check-build") {
      mode = "build";
    } else if (arg === "--systemd-args") {
      mode = "systemd";
    } else if (arg === "--probe-url") {
      mode = "probe";
      probeUrl = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--root") {
      root = resolve(parseOptionValue(argv, i, arg));
      i += 1;
    } else if (arg === "--service") {
      service = parseServiceFlag(parseOptionValue(argv, i, arg));
      i += 1;
    } else if (arg === "--unit") {
      unit = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--systemd-env-file" || arg === "--env-file") {
      envFiles.push(parseOptionValue(argv, i, arg));
      i += 1;
    } else if (arg === "--port") {
      port = Number(parseOptionValue(argv, i, arg));
      i += 1;
    } else if (arg === "--working-dir") {
      workingDirectory = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--user") {
      user = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--description") {
      description = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--node-bin") {
      nodeBin = parseOptionValue(argv, i, arg);
      i += 1;
    } else if (arg === "--env") {
      const pair = parseOptionValue(argv, i, arg);
      const eq = pair.indexOf("=");
      if (eq <= 0) throw new Error(`--env expects KEY=VALUE, received ${JSON.stringify(pair)}`);
      const key = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (Object.hasOwn(extraEnv, key)) {
        throw new Error(`Duplicate --env override for ${key}`);
      }
      extraEnv[key] = value;
      i += 1;
    } else if (arg === "--timeout-ms") {
      timeoutMs = Number(parseOptionValue(argv, i, arg));
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (mode === null || mode === "static") {
    return reportViolations("bare-metal static contract", auditRepoDeployContracts(root));
  }
  if (mode === "build") {
    return reportViolations("admin build artifacts", verifyAdminBuildArtifacts(root));
  }
  if (mode === "systemd") {
    const built = buildSystemdRunArgs({
      service,
      unit,
      envFiles,
      port: port ?? serviceContract(service).defaultPort,
      ...(workingDirectory !== undefined ? { workingDirectory } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
      ...(nodeBin !== undefined ? { nodeBin } : {}),
    });
    console.log(JSON.stringify(built, null, 2));
    return 0;
  }
  await probeServiceReadiness(probeUrl, service, timeoutMs);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
