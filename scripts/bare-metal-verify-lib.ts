// Pure bare-metal deploy, systemd-run ordering, and Studio build-artifact contract logic.
// Kept free of filesystem I/O so behavioral tests exercise every check directly without
// touching the repository on disk.
import {
  ADMIN_CLIENT_INDEX_FILE,
  ADMIN_CLIENT_MANIFEST_REL,
  ADMIN_CLIENT_REPO_DIR,
  ADMIN_CLIENT_REPO_INDEX,
  ADMIN_CLIENT_REPO_MANIFEST,
  ADMIN_CLIENT_WRONG_INDEX,
  ADMIN_DEFAULT_PORT,
  ADMIN_ENTRYPOINT,
  ADMIN_HEALTH_PATH,
  ADMIN_READY_PATH,
  API_DEFAULT_PORT,
  API_ENTRYPOINT,
  API_HEALTH_PATH,
  API_READY_PATH,
} from "../apps/admin/src/studio/build-contract.ts";

export type ReviewsBareMetalService = "studio" | "api";

export interface BareMetalViolation {
  readonly file: string;
  readonly detail: string;
  readonly rule: string;
}

export interface SystemdRunSpec {
  readonly service: ReviewsBareMetalService;
  readonly unit: string;
  readonly envFiles: readonly string[];
  readonly port: number;
  readonly workingDirectory?: string;
  readonly user?: string;
  readonly description?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly envBin?: string;
  readonly nodeBin?: string;
  readonly collect?: boolean;
}

export interface BuiltSystemdRunCommand {
  readonly argv: readonly string[];
  readonly readyUrl: string;
  readonly healthUrl: string;
}

const UNIT_NAME_RE = /^[A-Za-z0-9@._:-]{1,128}$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;
const ABS_ENV_FILE_RE = /^-?\/[^\s\0]+$/;
const ABS_PATH_RE = /^\/[^\s\0]+$/;
const USER_NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function serviceContract(service: ReviewsBareMetalService): {
  readonly entrypoint: string;
  readonly defaultPort: number;
  readonly readyPath: string;
  readonly healthPath: string;
} {
  if (service === "studio") {
    return {
      entrypoint: ADMIN_ENTRYPOINT,
      defaultPort: ADMIN_DEFAULT_PORT,
      readyPath: ADMIN_READY_PATH,
      healthPath: ADMIN_HEALTH_PATH,
    };
  }
  return {
    entrypoint: API_ENTRYPOINT,
    defaultPort: API_DEFAULT_PORT,
    readyPath: API_READY_PATH,
    healthPath: API_HEALTH_PATH,
  };
}

/**
 * Builds `systemd-run` arguments for bare-metal smoke/canary launches.
 *
 * Per `systemd.exec(5)`, systemd always applies `EnvironmentFile=` AFTER `Environment=` regardless
 * of CLI `-p` order, so `-p Environment=PORT=...` is clobbered by `PORT=` inside the production
 * env file (producing `EADDRINUSE` on the live port). Emitting overrides via `/usr/bin/env KEY=VAL`
 * in the command argv after `--` guarantees overrides take effect after `EnvironmentFile=` loads.
 */
export function buildSystemdRunArgs(spec: SystemdRunSpec): BuiltSystemdRunCommand {
  if (!UNIT_NAME_RE.test(spec.unit)) {
    throw new Error(`Invalid systemd unit name: ${JSON.stringify(spec.unit)}`);
  }
  if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) {
    throw new Error(`Port must be an integer in 1..65535, received ${String(spec.port)}`);
  }
  if (spec.envFiles.length === 0) {
    throw new Error("At least one EnvironmentFile path is required for bare-metal verification");
  }
  for (const file of spec.envFiles) {
    if (!ABS_ENV_FILE_RE.test(file)) {
      throw new Error(`Invalid EnvironmentFile path (must be absolute): ${JSON.stringify(file)}`);
    }
  }
  if (spec.workingDirectory !== undefined && !ABS_PATH_RE.test(spec.workingDirectory)) {
    throw new Error(
      `Invalid WorkingDirectory (must be absolute): ${JSON.stringify(spec.workingDirectory)}`,
    );
  }
  if (spec.user !== undefined && !USER_NAME_RE.test(spec.user)) {
    throw new Error(`Invalid systemd User: ${JSON.stringify(spec.user)}`);
  }
  if (spec.description !== undefined && /[\r\n\0]/.test(spec.description)) {
    throw new Error("Systemd Description must not contain newlines or NUL bytes");
  }

  const envEntries: Array<readonly [string, string]> = [["PORT", String(spec.port)]];
  const seenKeys = new Set<string>(["PORT"]);
  for (const [key, value] of Object.entries(spec.extraEnv ?? {})) {
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Environment variable ${key} must not contain newlines or NUL bytes`);
    }
    if (seenKeys.has(key)) {
      throw new Error(
        `Duplicate environment override ${key}: pass PORT via spec.port, not extraEnv`,
      );
    }
    seenKeys.add(key);
    envEntries.push([key, value]);
  }

  const contract = serviceContract(spec.service);
  const argv: string[] = [`--unit=${spec.unit}`];
  if (spec.collect !== false) argv.push("--collect");
  if (spec.description) argv.push(`--description=${spec.description}`);
  if (spec.workingDirectory) argv.push("-p", `WorkingDirectory=${spec.workingDirectory}`);
  if (spec.user) argv.push("-p", `User=${spec.user}`);

  for (const envFile of spec.envFiles) {
    argv.push("-p", `EnvironmentFile=${envFile}`);
  }

  const envBin = spec.envBin ?? "/usr/bin/env";
  if (!envBin || /[\s\0]/.test(envBin)) {
    throw new Error(`Invalid env binary path: ${JSON.stringify(envBin)}`);
  }
  const nodeBin = spec.nodeBin ?? "node";
  if (!nodeBin || /[\s\0]/.test(nodeBin)) {
    throw new Error(`Invalid node binary path: ${JSON.stringify(nodeBin)}`);
  }
  argv.push(
    "--",
    envBin,
    ...envEntries.map(([key, value]) => `${key}=${value}`),
    nodeBin,
    contract.entrypoint,
  );

  return {
    argv,
    readyUrl: `http://127.0.0.1:${spec.port}${contract.readyPath}`,
    healthUrl: `http://127.0.0.1:${spec.port}${contract.healthPath}`,
  };
}

function unquoteShellToken(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function extractEnvKeys(assignmentText: string): string[] {
  const keys: string[] = [];
  for (const part of assignmentText.split(/\s+/)) {
    const cleaned = unquoteShellToken(part);
    const eq = cleaned.indexOf("=");
    if (eq > 0) {
      const key = cleaned.slice(0, eq);
      if (ENV_KEY_RE.test(key)) keys.push(key);
    }
  }
  return keys;
}

/**
 * Validates a tokenized `systemd-run` invocation (starting at `systemd-run` or its first arg).
 * Catches combining `-p Environment=...` / `-E ...` / `--setenv=...` with `-p EnvironmentFile=...`
 * (regardless of flag order, since systemd.exec(5) always loads EnvironmentFile after Environment)
 * as well as duplicate inline overrides for the same environment key.
 */
export function validateSystemdRunTokens(
  tokens: readonly string[],
  file = "<systemd-run>",
): BareMetalViolation[] {
  const violations: BareMetalViolation[] = [];
  const startIndex = tokens[0] === "systemd-run" ? 1 : 0;
  const envFiles: string[] = [];
  const envProps: Array<{ readonly raw: string; readonly keys: readonly string[] }> = [];

  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--") break;

    let propValue: string | null = null;
    if (token === "-p" || token === "--property") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        propValue = unquoteShellToken(next);
        i += 1;
      }
    } else if (token.startsWith("--property=")) {
      propValue = unquoteShellToken(token.slice("--property=".length));
    } else if (token.startsWith("-p") && token.length > 2) {
      propValue = unquoteShellToken(token.slice(2));
    } else if (token === "-E" || token === "--setenv") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        const raw = unquoteShellToken(next);
        envProps.push({ raw, keys: extractEnvKeys(raw) });
        i += 1;
      }
      continue;
    } else if (token.startsWith("--setenv=")) {
      const raw = unquoteShellToken(token.slice("--setenv=".length));
      envProps.push({ raw, keys: extractEnvKeys(raw) });
      continue;
    } else if (token.startsWith("-E") && token.length > 2) {
      const raw = unquoteShellToken(token.slice(2));
      envProps.push({ raw, keys: extractEnvKeys(raw) });
      continue;
    }

    if (propValue === null) continue;
    if (propValue.startsWith("EnvironmentFile=")) {
      envFiles.push(propValue);
    } else if (propValue.startsWith("Environment=")) {
      const rhs = propValue.slice("Environment=".length);
      envProps.push({ raw: propValue, keys: extractEnvKeys(rhs) });
    }
  }

  const seenEnvKeys = new Set<string>();
  for (const prop of envProps) {
    for (const key of prop.keys) {
      if (seenEnvKeys.has(key)) {
        violations.push({
          file,
          detail: `duplicate systemd-run Environment override for ${key} (${prop.raw})`,
          rule: "Use buildSystemdRunArgs in scripts/bare-metal-verify.ts with unique environment overrides",
        });
      }
      seenEnvKeys.add(key);
    }
  }

  if (envFiles.length > 0 && envProps.length > 0) {
    violations.push({
      file,
      detail: `${envProps.map((p) => p.raw).join(", ")} combined with ${envFiles.join(", ")}`,
      rule: "Override EnvironmentFile variables via `/usr/bin/env KEY=VAL ...` after `--` (use buildSystemdRunArgs in scripts/bare-metal-verify.ts) because systemd.exec(5) always applies EnvironmentFile= after Environment=",
    });
  }

  return violations;
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) {
        current += ch;
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1]!;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      break;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/** Scans a shell/markdown/workflow text for any `systemd-run` commands and checks env ordering. */
export function validateSystemdRunText(text: string, file: string): BareMetalViolation[] {
  const joined = text.replace(/\\\r?\n/g, " ");
  const violations: BareMetalViolation[] = [];
  for (const line of joined.split(/\r?\n/)) {
    const idx = line.search(/\bsystemd-run\b/);
    if (idx === -1) continue;
    const snippet = line.slice(idx).replace(/`+.*$/, "");
    const tokens = tokenizeShellCommand(snippet);
    if (tokens[0] === "systemd-run") {
      violations.push(...validateSystemdRunTokens(tokens, file));
    }
  }
  return violations;
}

interface ViteManifestChunk {
  readonly file?: unknown;
  readonly css?: unknown;
  readonly imports?: unknown;
  readonly isEntry?: unknown;
}

function isSafeRelativeAsset(assetPath: string): boolean {
  return (
    assetPath.length > 0 &&
    !assetPath.startsWith("/") &&
    !assetPath.includes("\\") &&
    !assetPath.includes("\0") &&
    !assetPath.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/**
 * Verifies the Studio Vite build output from the single source of truth (`dist/client`).
 * Requires `index.html`, `.vite/manifest.json`, an `isEntry: true` chunk, and every entry/CSS/
 * statically imported chunk on disk.
 */
export function validateAdminBuildManifest(
  manifestRaw: string | null,
  existingRelPaths: ReadonlySet<string>,
  options: { readonly hasWrongLegacyIndex?: boolean } = {},
): BareMetalViolation[] {
  const violations: BareMetalViolation[] = [];

  if (!existingRelPaths.has(ADMIN_CLIENT_INDEX_FILE)) {
    const legacyHint = options.hasWrongLegacyIndex
      ? ` (found ${ADMIN_CLIENT_WRONG_INDEX}, which is the wrong path)`
      : "";
    violations.push({
      file: ADMIN_CLIENT_REPO_INDEX,
      detail: `missing ${ADMIN_CLIENT_REPO_INDEX}${legacyHint}`,
      rule: `Run pnpm build:admin and read build paths from apps/admin/src/studio/build-contract.ts (${ADMIN_CLIENT_REPO_DIR})`,
    });
  }

  if (manifestRaw === null || !existingRelPaths.has(ADMIN_CLIENT_MANIFEST_REL)) {
    violations.push({
      file: ADMIN_CLIENT_REPO_MANIFEST,
      detail: `missing ${ADMIN_CLIENT_REPO_MANIFEST}`,
      rule: `Run pnpm build:admin with build.manifest=true and build.outDir=${ADMIN_CLIENT_REPO_DIR} (apps/admin/src/studio/build-contract.ts)`,
    });
    return violations;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    return [
      ...violations,
      {
        file: ADMIN_CLIENT_REPO_MANIFEST,
        detail: "invalid JSON in Vite manifest",
        rule: "Rebuild Studio via pnpm build:admin",
      },
    ];
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [
      ...violations,
      {
        file: ADMIN_CLIENT_REPO_MANIFEST,
        detail: "Vite manifest must be a JSON object",
        rule: "Rebuild Studio via pnpm build:admin",
      },
    ];
  }

  const manifest = parsed as Record<string, ViteManifestChunk>;
  const entry = Object.entries(manifest).find(([, chunk]) => chunk?.isEntry === true);
  if (!entry || typeof entry[1]?.file !== "string") {
    violations.push({
      file: ADMIN_CLIENT_REPO_MANIFEST,
      detail: "manifest has no isEntry:true chunk with a string file path",
      rule: "Ensure apps/admin/vite.config.ts builds index.html from apps/admin/src/studio/build-contract.ts",
    });
    return violations;
  }

  const visited = new Set<string>();
  const walk = (chunkKey: string) => {
    if (visited.has(chunkKey)) return;
    visited.add(chunkKey);
    const chunk = manifest[chunkKey];
    if (!chunk || typeof chunk.file !== "string") {
      violations.push({
        file: ADMIN_CLIENT_REPO_MANIFEST,
        detail: `missing manifest entry for imported chunk ${chunkKey}`,
        rule: "Rebuild Studio cleanly via pnpm build:admin",
      });
      return;
    }
    if (!isSafeRelativeAsset(chunk.file) || !existingRelPaths.has(chunk.file)) {
      violations.push({
        file: `${ADMIN_CLIENT_REPO_DIR}/${chunk.file}`,
        detail: `manifest asset missing on disk: ${chunk.file}`,
        rule: "Rebuild Studio cleanly via pnpm build:admin",
      });
    }
    if (Array.isArray(chunk.css)) {
      for (const cssFile of chunk.css) {
        if (
          typeof cssFile !== "string" ||
          !isSafeRelativeAsset(cssFile) ||
          !existingRelPaths.has(cssFile)
        ) {
          violations.push({
            file: `${ADMIN_CLIENT_REPO_DIR}/${String(cssFile)}`,
            detail: `manifest stylesheet missing on disk: ${String(cssFile)}`,
            rule: "Rebuild Studio cleanly via pnpm build:admin",
          });
        }
      }
    }
    if (Array.isArray(chunk.imports)) {
      for (const importedKey of chunk.imports) {
        if (typeof importedKey === "string") walk(importedKey);
      }
    }
  };

  walk(entry[0]);
  return violations;
}

const BUILD_CONTRACT_CONSUMERS = [
  "apps/admin/vite.config.ts",
  "apps/admin/src/studio/server.ts",
  "scripts/studio-size.ts",
] as const;

/**
 * Audits repo scripts, docs, workflows, Dockerfiles, and build-contract consumers for:
 * 1. Wrong `apps/admin/dist/index.html` references (must use `dist/client/index.html` via build-contract).
 * 2. Unsafe `systemd-run` commands combining `-p Environment=` / `-E` with `-p EnvironmentFile=` (which systemd.exec(5) overrides).
 * 3. Build-contract single-source-of-truth wiring across Vite, Studio server, and studio-size.
 */
export function auditDeployFiles(files: ReadonlyMap<string, string>): BareMetalViolation[] {
  const violations: BareMetalViolation[] = [];

  for (const [file, content] of files) {
    if (
      file === "apps/admin/src/studio/build-contract.ts" ||
      file === "scripts/bare-metal-verify-lib.ts" ||
      file === "AGENTS.md"
    ) {
      continue;
    }
    if (content.includes(ADMIN_CLIENT_WRONG_INDEX)) {
      violations.push({
        file,
        detail: `references wrong path ${ADMIN_CLIENT_WRONG_INDEX}`,
        rule: `Use ${ADMIN_CLIENT_REPO_INDEX} via apps/admin/src/studio/build-contract.ts (Vite outDir is ${ADMIN_CLIENT_REPO_DIR})`,
      });
    }
    violations.push(...validateSystemdRunText(content, file));
  }

  for (const consumer of BUILD_CONTRACT_CONSUMERS) {
    const content = files.get(consumer);
    if (content === undefined) {
      violations.push({
        file: consumer,
        detail: `missing expected build-contract consumer ${consumer}`,
        rule: "Import Studio build paths from apps/admin/src/studio/build-contract.ts",
      });
      continue;
    }
    if (!content.includes("build-contract.ts")) {
      violations.push({
        file: consumer,
        detail: `${consumer} hardcodes Studio build paths instead of importing build-contract.ts`,
        rule: "Import ADMIN_CLIENT_* and ADMIN_DEFAULT_PORT from apps/admin/src/studio/build-contract.ts",
      });
    }
  }

  const adminDockerfile = files.get("apps/admin/Dockerfile");
  if (adminDockerfile !== undefined) {
    if (!adminDockerfile.includes(`PORT=${ADMIN_DEFAULT_PORT}`)) {
      violations.push({
        file: "apps/admin/Dockerfile",
        detail: `expected PORT=${ADMIN_DEFAULT_PORT} in apps/admin/Dockerfile`,
        rule: "Keep apps/admin/Dockerfile aligned with ADMIN_DEFAULT_PORT in apps/admin/src/studio/build-contract.ts",
      });
    }
    if (!adminDockerfile.includes(ADMIN_READY_PATH)) {
      violations.push({
        file: "apps/admin/Dockerfile",
        detail: `expected ${ADMIN_READY_PATH} healthcheck in apps/admin/Dockerfile`,
        rule: "Keep apps/admin/Dockerfile healthcheck aligned with ADMIN_READY_PATH in apps/admin/src/studio/build-contract.ts",
      });
    }
  }

  return violations;
}
