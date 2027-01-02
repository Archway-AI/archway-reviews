import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { REVIEWS_MCP_TOOLS } from "../domain/mcp-catalog.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  assertSafeJsonStructure,
  isPlainObject,
  isSecretQueryParamName,
  scanStringForRawSecrets,
  scanValueForRawSecrets,
  validateReviewsConfigV1,
  type ConfigValidationIssue,
} from "../domain/config-v1.ts";

export interface PackAuditIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface PermissionsAuditResult {
  readonly ok: boolean;
  readonly issues: readonly PackAuditIssue[];
}

export interface PackVerifyResult {
  readonly ok: boolean;
  readonly dir: string;
  readonly file_count: number;
  readonly evals_passed: number;
  readonly issues: readonly PackAuditIssue[];
  readonly warnings: readonly ConfigValidationIssue[];
}

const KNOWN_MCP_TOOLS = new Map(REVIEWS_MCP_TOOLS.map((t) => [t.name, t]));
const MUTATING_MCP_TOOLS = new Set(REVIEWS_MCP_TOOLS.filter((t) => !t.readOnly).map((t) => t.name));
const KNOWN_CLI_COMMANDS = new Set([
  "config schema",
  "config export",
  "config validate",
  "config diff",
  "config drift",
  "config apply",
  "permissions audit",
  "pack verify",
  "mcp",
]);
const ALLOWED_PERMISSIONS_TOP_KEYS = new Set([
  "schema",
  "service",
  "defaultPolicy",
  "allow",
  "cliAllow",
  "requireApproval",
  "limits",
]);
const ALLOWED_LIMITS_KEYS = new Set([
  "allowPruneWithoutExplicitFlag",
  "requirePlanHashOnConfigApply",
  "forbidSelfApproval",
]);
const ALLOWED_MANIFEST_TOP_KEYS = new Set([
  "schema",
  "service",
  "version",
  "config_schema",
  "no_symlinks",
  "files",
]);
const PROTOTYPE_POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCAL_USER_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])/${"Users"}/[A-Za-z0-9._-]+/`);
const INTERNAL_TICKET_RE = new RegExp(`\\b${"ARC"}-\\d+\\b`);
const ENV_PLACEHOLDER_RE = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const AUTH_PLACEHOLDER_RE = /^(?:(?:Bearer|Basic|Token)\s+)?\$\{[A-Z][A-Z0-9_]*\}$/i;
const SENSITIVE_NAME_RE =
  /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|AUTH|CREDENTIAL|DATABASE_URL|SIGNING|COOKIE|BEARER)/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const MAX_PACK_JSON_DEPTH = 24;

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function lstatSafe(targetPath: string): { ok: true; stat: Stats } | { ok: false; code: string } {
  try {
    return { ok: true, stat: lstatSync(targetPath) };
  } catch (error) {
    return { ok: false, code: errnoCode(error) ?? "UNKNOWN" };
  }
}

type PathResolveResult =
  | { readonly ok: true; readonly absPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Resolves a manifest/pack-relative path strictly inside `packRoot`.
 * Rejects absolute paths, `..`, backslashes, drive prefixes, control characters,
 * and checks `lstatSync` on `packRoot` AND every ancestor segment down to the leaf
 * (never calling `existsSync` before `lstatSync`, so dangling symlinks are reported
 * as `SYMLINK_FORBIDDEN` rather than `MISSING_FILE`).
 */
export function resolveContainedPackPath(packRoot: string, relPath: string): PathResolveResult {
  if (!relPath || relPath.includes("\0") || hasControlChars(relPath)) {
    return {
      ok: false,
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: `Invalid pack relative path: ${JSON.stringify(relPath)}`,
    };
  }
  if (
    relPath.startsWith("/") ||
    isAbsolute(relPath) ||
    relPath.includes("\\") ||
    WINDOWS_DRIVE_RE.test(relPath)
  ) {
    return {
      ok: false,
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: `Pack path must be a relative POSIX path inside pack root: ${relPath}`,
    };
  }

  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        code: "PATH_TRAVERSAL_FORBIDDEN",
        message: `Pack path contains forbidden segment "${seg}" in ${relPath}`,
      };
    }
  }

  const rootCheck = lstatSafe(packRoot);
  if (!rootCheck.ok) {
    return {
      ok: false,
      code: rootCheck.code === "ENOENT" ? "MISSING_DIR" : "INVALID_DIR",
      message: `Agent pack root not accessible: ${packRoot}`,
    };
  }
  if (rootCheck.stat.isSymbolicLink()) {
    return {
      ok: false,
      code: "SYMLINK_FORBIDDEN",
      message: "Agent pack root must not be a symlink",
    };
  }
  if (!rootCheck.stat.isDirectory()) {
    return {
      ok: false,
      code: "INVALID_DIR",
      message: "Agent pack root must be a directory",
    };
  }

  let current = packRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    current = join(current, seg);
    const st = lstatSafe(current);
    if (!st.ok) {
      return {
        ok: false,
        code: st.code === "ENOENT" ? "MISSING_FILE" : "UNSUPPORTED_FILE_TYPE",
        message:
          st.code === "ENOENT"
            ? `Required file not found: ${relPath}`
            : `Cannot inspect path ${relPath} (${st.code})`,
      };
    }
    if (st.stat.isSymbolicLink()) {
      return {
        ok: false,
        code: "SYMLINK_FORBIDDEN",
        message: `Symlinks are forbidden inside distributed agent packs (${relPath})`,
      };
    }
    const isLeaf = i === segments.length - 1;
    if (isLeaf) {
      if (!st.stat.isFile()) {
        return {
          ok: false,
          code: "UNSUPPORTED_FILE_TYPE",
          message: `Pack entry "${relPath}" must be a regular file`,
        };
      }
    } else if (!st.stat.isDirectory()) {
      return {
        ok: false,
        code: "UNSUPPORTED_FILE_TYPE",
        message: `Intermediate pack path segment in "${relPath}" is not a regular directory`,
      };
    }
  }

  const resolvedRoot = resolve(packRoot);
  const resolvedLeaf = resolve(current);
  const relBack = relative(resolvedRoot, resolvedLeaf);
  if (!relBack || relBack.startsWith("..") || isAbsolute(relBack)) {
    return {
      ok: false,
      code: "PATH_TRAVERSAL_FORBIDDEN",
      message: `Resolved path escapes pack root: ${relPath}`,
    };
  }

  return { ok: true, absPath: current };
}

type ReadFileResult =
  | { readonly ok: true; readonly buffer: Buffer }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Safely opens and reads a regular file using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`
 * followed by `fstatSync(fd).isFile()`, preventing symlink TOCTOU races and FIFO hangs.
 */
function readRegularFileSafe(absPath: string, label: string): ReadFileResult {
  const pre = lstatSafe(absPath);
  if (!pre.ok) {
    return {
      ok: false,
      code: pre.code === "ENOENT" ? "MISSING_FILE" : "READ_ERROR",
      message:
        pre.code === "ENOENT"
          ? `Required file not found: ${label}`
          : `Failed to inspect ${label} (${pre.code})`,
    };
  }
  if (pre.stat.isSymbolicLink()) {
    return {
      ok: false,
      code: "SYMLINK_FORBIDDEN",
      message: `Symlink forbidden at ${label}`,
    };
  }
  if (!pre.stat.isFile()) {
    return {
      ok: false,
      code: "UNSUPPORTED_FILE_TYPE",
      message: `File ${label} must be a regular file`,
    };
  }

  const flags =
    (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(absPath, flags);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ELOOP" || code === "EMLINK") {
      return {
        ok: false,
        code: "SYMLINK_FORBIDDEN",
        message: `Symlink forbidden at ${label}`,
      };
    }
    if (code === "ENOENT") {
      return {
        ok: false,
        code: "MISSING_FILE",
        message: `Required file not found: ${label}`,
      };
    }
    if (code === "EISDIR" || code === "ENXIO") {
      return {
        ok: false,
        code: "UNSUPPORTED_FILE_TYPE",
        message: `File ${label} must be a regular file`,
      };
    }
    return {
      ok: false,
      code: "READ_ERROR",
      message: `Failed to open ${label}`,
    };
  }

  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        ok: false,
        code: "UNSUPPORTED_FILE_TYPE",
        message: `File ${label} must be a regular file`,
      };
    }
    return { ok: true, buffer: readFileSync(fd) };
  } catch {
    return {
      ok: false,
      code: "READ_ERROR",
      message: `Failed to read ${label}`,
    };
  } finally {
    closeSync(fd);
  }
}

function readJsonRegularFile(
  absPath: string,
  label: string,
  issues: PackAuditIssue[],
): { readonly parsed: unknown; readonly buffer: Buffer } | undefined {
  const res = readRegularFileSafe(absPath, label);
  if (!res.ok) {
    issues.push({ code: res.code, path: label, message: res.message });
    return undefined;
  }
  try {
    return {
      parsed: JSON.parse(res.buffer.toString("utf8")) as unknown,
      buffer: res.buffer,
    };
  } catch {
    issues.push({
      code: "INVALID_JSON",
      path: label,
      message: `Invalid JSON in ${label}`,
    });
    return undefined;
  }
}

function readContainedJsonFile(
  packRoot: string,
  relPath: string,
  issues: PackAuditIssue[],
): { readonly parsed: unknown; readonly buffer: Buffer } | undefined {
  const resolved = resolveContainedPackPath(packRoot, relPath);
  if (!resolved.ok) {
    issues.push({ code: resolved.code, path: relPath, message: resolved.message });
    return undefined;
  }
  return readJsonRegularFile(resolved.absPath, relPath, issues);
}

function scanPrototypePollutionAndDepth(
  value: unknown,
  basePath: string,
  issues: PackAuditIssue[],
  maxDepth = MAX_PACK_JSON_DEPTH,
): boolean {
  const structure = assertSafeJsonStructure(value, maxDepth);
  if (!structure.ok) {
    issues.push({
      code: "MAX_DEPTH_EXCEEDED",
      path: basePath,
      message: structure.issue.message,
    });
    return false;
  }

  let ok = true;
  const visit = (node: unknown, path: string, depth: number): void => {
    if (depth > maxDepth) {
      ok = false;
      issues.push({
        code: "MAX_DEPTH_EXCEEDED",
        path,
        message: `Object exceeds maximum nesting depth (${maxDepth})`,
      });
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        visit(node[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    if (typeof node === "object" && node !== null) {
      for (const key of Object.keys(node)) {
        if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
          ok = false;
          issues.push({
            code: "PROTOTYPE_POLLUTION_KEY",
            path: `${path}.${key}`,
            message: `Prototype-pollution key "${key}" is forbidden`,
          });
          continue;
        }
        visit((node as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
      }
    }
  };
  visit(value, basePath, 0);
  return ok;
}

export function auditReviewsPermissionsObject(raw: unknown): PermissionsAuditResult {
  const issues: PackAuditIssue[] = [];
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [
        {
          code: "INVALID_PERMISSIONS_DOCUMENT",
          path: "permissions.json",
          message: "permissions.json must be a JSON object",
        },
      ],
    };
  }

  if (!scanPrototypePollutionAndDepth(raw, "permissions.json", issues)) {
    return { ok: false, issues };
  }

  for (const finding of scanValueForRawSecrets(raw, "permissions.json")) {
    issues.push({ code: finding.code, path: finding.path, message: finding.message });
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PERMISSIONS_TOP_KEYS.has(key)) {
      issues.push({
        code: "UNKNOWN_KEY",
        path: `permissions.json#${key}`,
        message: `Unknown or shadowed key "${key}" is forbidden in permissions.json`,
      });
    }
  }

  if (raw.schema !== "archway.permissions.v1") {
    issues.push({
      code: "INVALID_SCHEMA",
      path: "permissions.json#schema",
      message: 'permissions.json schema must be "archway.permissions.v1"',
    });
  }
  if (raw.service !== "archway-reviews") {
    issues.push({
      code: "INVALID_SERVICE",
      path: "permissions.json#service",
      message: 'permissions.json service must be "archway-reviews"',
    });
  }
  if (raw.defaultPolicy !== "deny") {
    issues.push({
      code: "DEFAULT_POLICY_NOT_DENY",
      path: "permissions.json#defaultPolicy",
      message: 'permissions.json defaultPolicy must be "deny"',
    });
  }

  const requireApproval = isPlainObject(raw.requireApproval) ? raw.requireApproval : {};
  if (!isPlainObject(raw.requireApproval)) {
    issues.push({
      code: "INVALID_REQUIRE_APPROVAL",
      path: "permissions.json#requireApproval",
      message: "permissions.json requireApproval must be an object",
    });
  } else {
    for (const [tool, val] of Object.entries(raw.requireApproval)) {
      if (!KNOWN_MCP_TOOLS.has(tool)) {
        issues.push({
          code: "UNKNOWN_APPROVAL_TOOL",
          path: `permissions.json#requireApproval.${tool}`,
          message: `requireApproval references unknown tool "${tool}"`,
        });
      }
      if (typeof val !== "boolean") {
        issues.push({
          code: "INVALID_REQUIRE_APPROVAL",
          path: `permissions.json#requireApproval.${tool}`,
          message: `requireApproval.${tool} must be a boolean`,
        });
      } else if (MUTATING_MCP_TOOLS.has(tool) && val !== true) {
        issues.push({
          code: "MISSING_APPROVAL_GATE",
          path: `permissions.json#requireApproval.${tool}`,
          message: `Mutating tool "${tool}" cannot set requireApproval.${tool} = false`,
        });
      }
    }
  }

  if (!Array.isArray(raw.allow) || raw.allow.length === 0) {
    issues.push({
      code: "EMPTY_ALLOWLIST",
      path: "permissions.json#allow",
      message: "permissions.json allow must be a non-empty array of explicit tool names",
    });
  } else {
    const seen = new Set<string>();
    for (let i = 0; i < raw.allow.length; i++) {
      const entry = raw.allow[i];
      const p = `permissions.json#allow[${i}]`;
      if (typeof entry !== "string" || entry.trim() === "") {
        issues.push({
          code: "INVALID_TOOL_NAME",
          path: p,
          message: "Tool name must be non-empty string",
        });
        continue;
      }
      if (entry.includes("*") || entry.includes("?")) {
        issues.push({
          code: "WILDCARD_ALLOW_FORBIDDEN",
          path: p,
          message: `Wildcard tool permission "${entry}" is forbidden; list explicit tool names`,
        });
        continue;
      }
      if (seen.has(entry)) {
        issues.push({
          code: "DUPLICATE_TOOL",
          path: p,
          message: `Duplicate allowed tool "${entry}"`,
        });
        continue;
      }
      seen.add(entry);
      if (!KNOWN_MCP_TOOLS.has(entry)) {
        issues.push({
          code: "UNKNOWN_TOOL",
          path: p,
          message: `Tool "${entry}" is not registered in archway-reviews MCP registry`,
        });
        continue;
      }
      if (MUTATING_MCP_TOOLS.has(entry) && requireApproval[entry] !== true) {
        issues.push({
          code: "MISSING_APPROVAL_GATE",
          path: `permissions.json#requireApproval.${entry}`,
          message: `Mutating tool "${entry}" must set requireApproval.${entry} = true`,
        });
      }
    }
  }

  if (raw.cliAllow !== undefined) {
    if (!Array.isArray(raw.cliAllow)) {
      issues.push({
        code: "INVALID_CLI_ALLOW",
        path: "permissions.json#cliAllow",
        message: "permissions.json cliAllow must be an array of explicit CLI subcommands",
      });
    } else {
      const seenCli = new Set<string>();
      for (let i = 0; i < raw.cliAllow.length; i++) {
        const entry = raw.cliAllow[i];
        const p = `permissions.json#cliAllow[${i}]`;
        if (typeof entry !== "string" || entry.trim() === "") {
          issues.push({
            code: "INVALID_CLI_COMMAND",
            path: p,
            message: "cliAllow entry must be a non-empty string",
          });
          continue;
        }
        if (entry.includes("*") || entry.includes("?")) {
          issues.push({
            code: "WILDCARD_ALLOW_FORBIDDEN",
            path: p,
            message: `Wildcard CLI permission "${entry}" is forbidden`,
          });
          continue;
        }
        if (seenCli.has(entry)) {
          issues.push({
            code: "DUPLICATE_CLI_COMMAND",
            path: p,
            message: `Duplicate cliAllow entry "${entry}"`,
          });
          continue;
        }
        seenCli.add(entry);
        if (!KNOWN_CLI_COMMANDS.has(entry)) {
          issues.push({
            code: "UNKNOWN_CLI_COMMAND",
            path: p,
            message: `Unknown CLI command "${entry}" in cliAllow`,
          });
        }
      }
    }
  }

  if (!isPlainObject(raw.limits)) {
    issues.push({
      code: raw.limits === undefined ? "MISSING_LIMITS" : "INVALID_LIMITS",
      path: "permissions.json#limits",
      message: "permissions.json must declare an explicit limits object",
    });
  } else {
    for (const key of Object.keys(raw.limits)) {
      if (!ALLOWED_LIMITS_KEYS.has(key)) {
        issues.push({
          code: "UNKNOWN_KEY",
          path: `permissions.json#limits.${key}`,
          message: `Unknown key "${key}" is forbidden in permissions.json limits`,
        });
      }
    }
    if (raw.limits.allowPruneWithoutExplicitFlag !== false) {
      issues.push({
        code: "UNSAFE_PRUNE_LIMIT",
        path: "permissions.json#limits.allowPruneWithoutExplicitFlag",
        message: "allowPruneWithoutExplicitFlag must be explicitly false",
      });
    }
    if (raw.limits.requirePlanHashOnConfigApply !== true) {
      issues.push({
        code: "UNSAFE_PLAN_HASH_LIMIT",
        path: "permissions.json#limits.requirePlanHashOnConfigApply",
        message: "requirePlanHashOnConfigApply must be explicitly true",
      });
    }
    if (raw.limits.forbidSelfApproval !== true) {
      issues.push({
        code: "UNSAFE_APPROVAL_LIMIT",
        path: "permissions.json#limits.forbidSelfApproval",
        message: "forbidSelfApproval must be explicitly true",
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

function auditMcpUrlString(rawUrl: string, path: string, issues: PackAuditIssue[]): void {
  const secretRule = scanStringForRawSecrets(rawUrl);
  if (secretRule) {
    issues.push({
      code: "RAW_SECRET_FORBIDDEN",
      path,
      message: `Raw secret detected in ${path} (${secretRule})`,
    });
    return;
  }
  // Substitute valid ${ENV_VAR} placeholders with harmless tokens so URL parsing still catches
  // embedded credentials or secret query params in literal portions of the URL.
  const probe = rawUrl.replace(/\$\{[A-Z][A-Z0-9_]*\}/g, "placeholder");
  const parsed = URL.parse(probe);
  if (!parsed) return;
  if (parsed.username || parsed.password) {
    issues.push({
      code: "RAW_SECRET_FORBIDDEN",
      path,
      message: `Embedded credentials in URL are forbidden at ${path}`,
    });
  }
  const envTagged = URL.parse(rawUrl.replace(/\$\{[A-Z][A-Z0-9_]*\}/g, "__ENV__"));
  if (envTagged) {
    for (const [paramKey, paramVal] of envTagged.searchParams.entries()) {
      if (isSecretQueryParamName(paramKey) && paramVal !== "__ENV__") {
        issues.push({
          code: "HARDCODED_CREDENTIAL_FORBIDDEN",
          path,
          message: `URL query parameter "${paramKey}" at ${path} must not contain a hardcoded credential`,
        });
      }
    }
  }
}

function auditMcpArgsList(args: unknown, path: string, issues: PackAuditIssue[]): void {
  if (!Array.isArray(args)) {
    issues.push({
      code: "INVALID_MCP_ARGS",
      path,
      message: "mcp server args must be an array of strings",
    });
    return;
  }
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    const itemPath = `${path}[${i}]`;
    if (typeof item !== "string") {
      issues.push({
        code: "INVALID_MCP_ARGS",
        path: itemPath,
        message: "mcp server args entries must be strings",
      });
      continue;
    }
    const secretRule = scanStringForRawSecrets(item);
    if (secretRule) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path: itemPath,
        message: `Raw secret detected in ${itemPath} (${secretRule})`,
      });
      continue;
    }
    if (item.includes("://")) {
      auditMcpUrlString(item, itemPath, issues);
    }
    const eqIdx = item.indexOf("=");
    if (eqIdx > 0) {
      const flagName = item.slice(0, eqIdx);
      const flagVal = item.slice(eqIdx + 1);
      if (SENSITIVE_NAME_RE.test(flagName) && !AUTH_PLACEHOLDER_RE.test(flagVal)) {
        issues.push({
          code: "HARDCODED_CREDENTIAL_FORBIDDEN",
          path: itemPath,
          message: `Credential argument ${flagName} must reference an \${ENV_VAR} placeholder`,
        });
      }
    } else if (SENSITIVE_NAME_RE.test(item) && item.startsWith("-")) {
      const next = args[i + 1];
      if (typeof next === "string" && !AUTH_PLACEHOLDER_RE.test(next)) {
        issues.push({
          code: "HARDCODED_CREDENTIAL_FORBIDDEN",
          path: `${path}[${i + 1}]`,
          message: `Credential argument value for ${item} must reference an \${ENV_VAR} placeholder`,
        });
      }
    }
  }
}

function auditMcpHeadersObject(headers: unknown, path: string, issues: PackAuditIssue[]): void {
  if (!isPlainObject(headers)) {
    issues.push({
      code: "INVALID_MCP_HEADERS",
      path,
      message: "mcp server headers must be an object of strings",
    });
    return;
  }
  for (const [headerName, headerVal] of Object.entries(headers)) {
    const hPath = `${path}.${headerName}`;
    if (typeof headerVal !== "string") {
      issues.push({
        code: "INVALID_MCP_HEADERS",
        path: hPath,
        message: "header values must be strings",
      });
      continue;
    }
    const secretRule = scanStringForRawSecrets(headerVal);
    if (secretRule) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path: hPath,
        message: `Raw secret detected in ${hPath} (${secretRule})`,
      });
    } else if (SENSITIVE_NAME_RE.test(headerName) && !AUTH_PLACEHOLDER_RE.test(headerVal.trim())) {
      issues.push({
        code: "HARDCODED_CREDENTIAL_FORBIDDEN",
        path: hPath,
        message: `Sensitive header "${headerName}" must reference an \${ENV_VAR} placeholder`,
      });
    }
  }
}

function auditMcpRecursiveNode(
  node: unknown,
  path: string,
  issues: PackAuditIssue[],
  depth: number,
): void {
  if (depth > MAX_PACK_JSON_DEPTH) return;
  if (typeof node === "string") {
    const rule = scanStringForRawSecrets(node);
    if (rule) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path,
        message: `Raw secret detected in ${path} (${rule})`,
      });
    } else if (node.includes("://")) {
      auditMcpUrlString(node, path, issues);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      auditMcpRecursiveNode(node[i], `${path}[${i}]`, issues, depth + 1);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) {
      const childPath = `${path}.${k}`;
      if (
        typeof v === "string" &&
        SENSITIVE_NAME_RE.test(k) &&
        !AUTH_PLACEHOLDER_RE.test(v.trim())
      ) {
        issues.push({
          code: "HARDCODED_CREDENTIAL_FORBIDDEN",
          path: childPath,
          message: `Credential field "${k}" at ${childPath} must reference an \${ENV_VAR} placeholder`,
        });
      }
      auditMcpRecursiveNode(v, childPath, issues, depth + 1);
    }
  }
}

function auditMcpWiringObject(raw: unknown, issues: PackAuditIssue[]): void {
  if (!isPlainObject(raw)) {
    issues.push({
      code: "INVALID_MCP_WIRING",
      path: "mcp.json",
      message: "mcp.json must be a JSON object",
    });
    return;
  }
  if (!scanPrototypePollutionAndDepth(raw, "mcp.json", issues)) {
    return;
  }
  for (const finding of scanValueForRawSecrets(raw, "mcp.json")) {
    issues.push({ code: finding.code, path: finding.path, message: finding.message });
  }
  if (raw.schema !== "archway.mcp-wiring.v1") {
    issues.push({
      code: "INVALID_MCP_SCHEMA",
      path: "mcp.json#schema",
      message: 'mcp.json schema must be "archway.mcp-wiring.v1"',
    });
  }
  if (!isPlainObject(raw.mcpServers) || Object.keys(raw.mcpServers).length === 0) {
    issues.push({
      code: "MISSING_MCP_SERVERS",
      path: "mcp.json#mcpServers",
      message: "mcp.json must declare mcpServers",
    });
    return;
  }

  for (const [serverName, cfg] of Object.entries(raw.mcpServers)) {
    const p = `mcp.json#mcpServers.${serverName}`;
    if (!isPlainObject(cfg)) {
      issues.push({
        code: "INVALID_MCP_SERVER",
        path: p,
        message: "MCP server config must be an object",
      });
      continue;
    }
    if (cfg.transport !== "stdio" && cfg.transport !== "http") {
      issues.push({
        code: "INVALID_MCP_TRANSPORT",
        path: `${p}.transport`,
        message: 'MCP transport must be "stdio" or "http"',
      });
    }
    if (cfg.url !== undefined) {
      if (typeof cfg.url !== "string" || cfg.url.trim() === "") {
        issues.push({
          code: "INVALID_MCP_URL",
          path: `${p}.url`,
          message: "mcp server url must be a non-empty string",
        });
      } else {
        auditMcpUrlString(cfg.url, `${p}.url`, issues);
      }
    }
    if (cfg.args !== undefined) {
      auditMcpArgsList(cfg.args, `${p}.args`, issues);
    }
    if (cfg.headers !== undefined) {
      auditMcpHeadersObject(cfg.headers, `${p}.headers`, issues);
    }
    if (cfg.env !== undefined) {
      if (!isPlainObject(cfg.env)) {
        issues.push({
          code: "INVALID_MCP_ENV",
          path: `${p}.env`,
          message: "env must be an object",
        });
      } else {
        for (const [envKey, envVal] of Object.entries(cfg.env)) {
          if (typeof envVal !== "string") {
            issues.push({
              code: "INVALID_MCP_ENV",
              path: `${p}.env.${envKey}`,
              message: "env values must be strings",
            });
            continue;
          }
          const secretRule = scanStringForRawSecrets(envVal);
          if (secretRule) {
            issues.push({
              code: "RAW_SECRET_FORBIDDEN",
              path: `${p}.env.${envKey}`,
              message: `Raw secret detected in mcp.json env.${envKey} (${secretRule})`,
            });
          } else if (SENSITIVE_NAME_RE.test(envKey) && !ENV_PLACEHOLDER_RE.test(envVal)) {
            issues.push({
              code: "HARDCODED_CREDENTIAL_FORBIDDEN",
              path: `${p}.env.${envKey}`,
              message: `Credential env.${envKey} must reference a placeholder such as \${${envKey}}`,
            });
          } else if (envVal.includes("://")) {
            auditMcpUrlString(envVal, `${p}.env.${envKey}`, issues);
          }
        }
      }
    }
  }

  // Recursive deep scan for any nested custom objects/arrays/strings inside mcp.json
  const deepIssues: PackAuditIssue[] = [];
  auditMcpRecursiveNode(raw, "mcp.json", deepIssues, 0);
  for (const issue of deepIssues) {
    if (!issues.some((e) => e.code === issue.code && e.path === issue.path)) {
      issues.push(issue);
    }
  }
}

export function auditReviewsPermissions(
  permissionsPathOrDir: string,
  options: { readonly mcpPath?: string; readonly manifestPath?: string } = {},
): PermissionsAuditResult {
  const issues: PackAuditIssue[] = [];
  const targetStat = lstatSafe(permissionsPathOrDir);
  if (!targetStat.ok) {
    return {
      ok: false,
      issues: [
        {
          code: targetStat.code === "ENOENT" ? "MISSING_FILE" : "READ_ERROR",
          path: permissionsPathOrDir,
          message:
            targetStat.code === "ENOENT"
              ? `Permissions path not found: ${permissionsPathOrDir}`
              : `Cannot inspect permissions path: ${permissionsPathOrDir}`,
        },
      ],
    };
  }
  if (targetStat.stat.isSymbolicLink()) {
    return {
      ok: false,
      issues: [
        {
          code: "SYMLINK_FORBIDDEN",
          path: permissionsPathOrDir,
          message: "Permissions path must not be a symlink",
        },
      ],
    };
  }
  if (!targetStat.stat.isDirectory() && !targetStat.stat.isFile()) {
    return {
      ok: false,
      issues: [
        {
          code: "UNSUPPORTED_FILE_TYPE",
          path: permissionsPathOrDir,
          message: "Permissions path must be a regular file or directory",
        },
      ],
    };
  }

  const isDir = targetStat.stat.isDirectory();
  const baseDir = isDir ? permissionsPathOrDir : dirname(permissionsPathOrDir);
  const permPath = isDir ? join(permissionsPathOrDir, "permissions.json") : permissionsPathOrDir;

  // Detect default sibling mcp.json / archway.manifest.json via lstat (NEVER existsSync, so dangling symlinks are caught)
  const detectSibling = (fileName: string): string | undefined => {
    if (!isDir) return undefined;
    const candidate = join(baseDir, fileName);
    const st = lstatSafe(candidate);
    return st.ok ? candidate : undefined;
  };
  const mcpPath = options.mcpPath ?? detectSibling("mcp.json");
  const manifestPath = options.manifestPath ?? detectSibling("archway.manifest.json");

  const permFile = readJsonRegularFile(permPath, "permissions.json", issues);
  if (permFile !== undefined) {
    issues.push(...auditReviewsPermissionsObject(permFile.parsed).issues);
  }

  let mcpFile: { readonly parsed: unknown; readonly buffer: Buffer } | undefined;
  if (mcpPath !== undefined) {
    mcpFile = readJsonRegularFile(mcpPath, "mcp.json", issues);
    if (mcpFile !== undefined) {
      auditMcpWiringObject(mcpFile.parsed, issues);
    }
  }

  if (manifestPath !== undefined) {
    const manifestFile = readJsonRegularFile(manifestPath, "archway.manifest.json", issues);
    if (manifestFile !== undefined) {
      if (isPlainObject(manifestFile.parsed) && isPlainObject(manifestFile.parsed.files)) {
        const filesMap = manifestFile.parsed.files;
        const checkManifestEntry = (rel: string, fileBuf: Buffer | undefined) => {
          const entry = Object.hasOwn(filesMap, rel) ? filesMap[rel] : undefined;
          if (!isPlainObject(entry) || typeof entry.sha256 !== "string") {
            issues.push({
              code: "MANIFEST_MISSING_ENTRY",
              path: `archway.manifest.json#files.${rel}`,
              message: `${rel} is not checksum-pinned in archway.manifest.json`,
            });
            return;
          }
          if (fileBuf !== undefined) {
            const actual = sha256Buffer(fileBuf);
            if (actual !== entry.sha256) {
              issues.push({
                code: "CHECKSUM_MISMATCH",
                path: rel,
                message: `${rel} SHA-256 does not match archway.manifest.json`,
              });
            }
          }
        };
        checkManifestEntry("permissions.json", permFile?.buffer);
        if (mcpPath !== undefined) checkManifestEntry("mcp.json", mcpFile?.buffer);
      } else {
        issues.push({
          code: "INVALID_MANIFEST",
          path: "archway.manifest.json",
          message: "archway.manifest.json must declare a files object",
        });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

interface ParsedSkillFrontmatter {
  readonly fields: Record<string, string | readonly string[]>;
  readonly duplicateKeys: readonly string[];
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseSkillFrontmatter(content: string): ParsedSkillFrontmatter | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return null;
  const fields = Object.create(null) as Record<string, string | string[]>;
  const duplicateKeys: string[] = [];
  const lines = (match[1] ?? "").split(/\r?\n/);

  let activeListKey: string | null = null;
  for (const rawLine of lines) {
    if (rawLine.trim() === "" || rawLine.trim().startsWith("#")) continue;
    const listItemMatch = /^\s*-\s+(.*)$/.exec(rawLine);
    if (listItemMatch && activeListKey) {
      const existing = fields[activeListKey];
      const itemVal = unquoteYamlScalar(listItemMatch[1] ?? "");
      if (Array.isArray(existing)) {
        if (itemVal) existing.push(itemVal);
      } else {
        fields[activeListKey] = itemVal ? [itemVal] : [];
      }
      continue;
    }

    activeListKey = null;
    const idx = rawLine.indexOf(":");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    if (!key) continue;
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) {
      duplicateKeys.push(key);
      continue;
    }
    if (Object.hasOwn(fields, key)) {
      duplicateKeys.push(key);
      continue;
    }
    const rest = rawLine.slice(idx + 1).trim();
    if (rest === "") {
      fields[key] = [];
      activeListKey = key;
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      fields[key] = inner
        ? inner
            .split(",")
            .map((s) => unquoteYamlScalar(s))
            .filter(Boolean)
        : [];
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }
  return { fields, duplicateKeys };
}

function extractSkillAllowedTools(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") {
    return value.split(/[\s,]+/).filter(Boolean);
  }
  return value.flatMap((entry) => entry.split(/[\s,]+/).filter(Boolean));
}

function walkPackFiles(
  rootDir: string,
  currentDir: string,
  files: string[],
  issues: PackAuditIssue[],
): void {
  for (const entry of readdirSync(currentDir).toSorted()) {
    const abs = join(currentDir, entry);
    const rel = relative(rootDir, abs).split(sep).join("/");
    const st = lstatSafe(abs);
    if (!st.ok) {
      issues.push({
        code: "UNSUPPORTED_FILE_TYPE",
        path: rel,
        message: `Cannot inspect entry "${rel}" (${st.code})`,
      });
      continue;
    }
    if (st.stat.isSymbolicLink()) {
      issues.push({
        code: "SYMLINK_FORBIDDEN",
        path: rel,
        message: `Symlinks are forbidden inside distributed agent packs (${rel})`,
      });
      continue;
    }
    if (rel !== "archway.manifest.json" && rel.toLowerCase() === "archway.manifest.json") {
      issues.push({
        code: "MANIFEST_CASE_COLLISION",
        path: rel,
        message: `Case-colliding manifest filename "${rel}" is forbidden`,
      });
      continue;
    }
    if (st.stat.isDirectory()) {
      walkPackFiles(rootDir, abs, files, issues);
    } else if (st.stat.isFile()) {
      files.push(rel);
    } else {
      issues.push({
        code: "UNSUPPORTED_FILE_TYPE",
        path: rel,
        message: `Non-regular file "${rel}" (FIFO/socket/device) is forbidden inside agent packs`,
      });
    }
  }
}

export function verifyReviewsAgentPack(dir: string): PackVerifyResult {
  const issues: PackAuditIssue[] = [];
  const warnings: ConfigValidationIssue[] = [];

  // NEVER call existsSync before lstatSync so dangling symlinks report SYMLINK_FORBIDDEN.
  const rootStat = lstatSafe(dir);
  if (!rootStat.ok) {
    return {
      ok: false,
      dir,
      file_count: 0,
      evals_passed: 0,
      issues: [
        {
          code: rootStat.code === "ENOENT" ? "MISSING_DIR" : "INVALID_DIR",
          path: dir,
          message: `Agent pack directory not found: ${dir}`,
        },
      ],
      warnings,
    };
  }
  if (rootStat.stat.isSymbolicLink() || !rootStat.stat.isDirectory()) {
    return {
      ok: false,
      dir,
      file_count: 0,
      evals_passed: 0,
      issues: [
        {
          code: rootStat.stat.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "INVALID_DIR",
          path: dir,
          message: "Agent pack root must be a real directory (never a symlink)",
        },
      ],
      warnings,
    };
  }

  const discoveredFiles: string[] = [];
  walkPackFiles(dir, dir, discoveredFiles, issues);

  // Security fail-fast: if ANY symlink, non-regular file (FIFO/socket/device), or case-colliding
  // manifest was detected during walk, abort IMMEDIATELY without reading any file contents.
  if (
    issues.some(
      (i) =>
        i.code === "SYMLINK_FORBIDDEN" ||
        i.code === "UNSUPPORTED_FILE_TYPE" ||
        i.code === "MANIFEST_CASE_COLLISION",
    )
  ) {
    return {
      ok: false,
      dir,
      file_count: discoveredFiles.length,
      evals_passed: 0,
      issues,
      warnings,
    };
  }

  // Read every discovered file safely (O_NOFOLLOW | O_NONBLOCK + fstat.isFile) and run hygiene scan
  const fileBuffers = new Map<string, Buffer>();
  for (const rel of discoveredFiles) {
    const resolved = resolveContainedPackPath(dir, rel);
    if (!resolved.ok) {
      issues.push({ code: resolved.code, path: rel, message: resolved.message });
      continue;
    }
    const readRes = readRegularFileSafe(resolved.absPath, rel);
    if (!readRes.ok) {
      issues.push({ code: readRes.code, path: rel, message: readRes.message });
      continue;
    }
    fileBuffers.set(rel, readRes.buffer);
    const content = readRes.buffer.toString("utf8");
    const secretRule = scanStringForRawSecrets(content);
    if (secretRule) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path: rel,
        message: `Raw secret material detected in ${rel} (${secretRule})`,
      });
    }
    if (LOCAL_USER_PATH_RE.test(content)) {
      issues.push({
        code: "LOCAL_PATH_LEAK",
        path: rel,
        message: `Local machine path detected in ${rel}`,
      });
    }
    if (INTERNAL_TICKET_RE.test(content)) {
      issues.push({
        code: "INTERNAL_REF_LEAK",
        path: rel,
        message: `Internal issue reference detected in ${rel}`,
      });
    }
  }

  // Manifest integrity
  const manifestFile = readContainedJsonFile(dir, "archway.manifest.json", issues);
  const rawManifest = manifestFile?.parsed;
  if (rawManifest !== undefined) {
    if (!isPlainObject(rawManifest)) {
      issues.push({
        code: "INVALID_MANIFEST",
        path: "archway.manifest.json",
        message: "archway.manifest.json must be a JSON object",
      });
    } else if (scanPrototypePollutionAndDepth(rawManifest, "archway.manifest.json", issues)) {
      for (const key of Object.keys(rawManifest)) {
        if (!ALLOWED_MANIFEST_TOP_KEYS.has(key)) {
          issues.push({
            code: "UNKNOWN_KEY",
            path: `archway.manifest.json#${key}`,
            message: `Unknown key "${key}" is forbidden in archway.manifest.json`,
          });
        }
      }
      if (rawManifest.schema !== "archway.agent-pack.v1") {
        issues.push({
          code: "INVALID_MANIFEST_SCHEMA",
          path: "archway.manifest.json#schema",
          message: 'archway.manifest.json schema must be "archway.agent-pack.v1"',
        });
      }
      if (rawManifest.service !== "archway-reviews") {
        issues.push({
          code: "INVALID_MANIFEST_SERVICE",
          path: "archway.manifest.json#service",
          message: 'archway.manifest.json service must be "archway-reviews"',
        });
      }
      if (rawManifest.config_schema !== REVIEWS_CONFIG_SCHEMA_ID) {
        issues.push({
          code: "INVALID_MANIFEST_CONFIG_SCHEMA",
          path: "archway.manifest.json#config_schema",
          message: `archway.manifest.json config_schema must be "${REVIEWS_CONFIG_SCHEMA_ID}"`,
        });
      }
      if (rawManifest.no_symlinks !== true) {
        issues.push({
          code: "MANIFEST_NO_SYMLINKS_REQUIRED",
          path: "archway.manifest.json#no_symlinks",
          message: "archway.manifest.json must assert no_symlinks: true",
        });
      }
      if (!isPlainObject(rawManifest.files)) {
        issues.push({
          code: "INVALID_MANIFEST_FILES",
          path: "archway.manifest.json#files",
          message: "archway.manifest.json files must be an object",
        });
      } else {
        const manifestKeys = new Set(Object.keys(rawManifest.files));
        for (const rel of discoveredFiles) {
          if (rel === "archway.manifest.json") continue;
          if (!manifestKeys.has(rel)) {
            issues.push({
              code: "UNTRACKED_FILE",
              path: rel,
              message: `File "${rel}" is not listed in archway.manifest.json`,
            });
          }
        }
        for (const [rel, meta] of Object.entries(rawManifest.files)) {
          if (rel.toLowerCase() === "archway.manifest.json") {
            issues.push({
              code: "MANIFEST_CASE_COLLISION",
              path: `archway.manifest.json#files.${rel}`,
              message: "archway.manifest.json must not list itself in files",
            });
            continue;
          }
          const resolved = resolveContainedPackPath(dir, rel);
          if (!resolved.ok) {
            issues.push({
              code: resolved.code,
              path: rel,
              message: resolved.message,
            });
            continue;
          }
          if (
            !isPlainObject(meta) ||
            typeof meta.bytes !== "number" ||
            !Number.isInteger(meta.bytes) ||
            meta.bytes < 0 ||
            typeof meta.sha256 !== "string" ||
            !SHA256_HEX_RE.test(meta.sha256)
          ) {
            issues.push({
              code: "INVALID_MANIFEST_ENTRY",
              path: `archway.manifest.json#files.${rel}`,
              message: `Manifest entry for "${rel}" must have integer bytes and 64-hex sha256`,
            });
            continue;
          }
          const buf = fileBuffers.get(rel);
          const readRes = buf
            ? { ok: true as const, buffer: buf }
            : readRegularFileSafe(resolved.absPath, rel);
          if (!readRes.ok) {
            issues.push({ code: readRes.code, path: rel, message: readRes.message });
            continue;
          }
          if (readRes.buffer.byteLength !== meta.bytes) {
            issues.push({
              code: "SIZE_MISMATCH",
              path: rel,
              message: `File "${rel}" size ${readRes.buffer.byteLength} does not match manifest bytes ${meta.bytes}`,
            });
          }
          const actualSha = sha256Buffer(readRes.buffer);
          if (actualSha !== meta.sha256) {
            issues.push({
              code: "CHECKSUM_MISMATCH",
              path: rel,
              message: `File "${rel}" sha256 ${actualSha} does not match manifest ${meta.sha256}`,
            });
          }
        }
      }
    }
  }

  // Permissions + MCP wiring audit (strictly via contained reads)
  const permFile = readContainedJsonFile(dir, "permissions.json", issues);
  if (permFile !== undefined) {
    for (const issue of auditReviewsPermissionsObject(permFile.parsed).issues) {
      if (!issues.some((e) => e.code === issue.code && e.path === issue.path)) {
        issues.push(issue);
      }
    }
  }
  const mcpFile = readContainedJsonFile(dir, "mcp.json", issues);
  if (mcpFile !== undefined) {
    const mcpIssues: PackAuditIssue[] = [];
    auditMcpWiringObject(mcpFile.parsed, mcpIssues);
    for (const issue of mcpIssues) {
      if (!issues.some((e) => e.code === issue.code && e.path === issue.path)) {
        issues.push(issue);
      }
    }
  }

  // Validate example config + staging overlay
  const rawConfigFile = readContainedJsonFile(dir, "reviews/config.example.json", issues);
  if (rawConfigFile !== undefined) {
    const validated = validateReviewsConfigV1(rawConfigFile.parsed);
    warnings.push(...validated.warnings);
    if (!validated.valid) {
      for (const i of validated.issues) {
        issues.push({
          code: i.code,
          path: `reviews/config.example.json#${i.path}`,
          message: i.message,
        });
      }
    }
    const stagingRel = "reviews/overlays/staging.example.json";
    if (discoveredFiles.includes(stagingRel)) {
      const rawOverlayFile = readContainedJsonFile(dir, stagingRel, issues);
      if (rawOverlayFile !== undefined) {
        if (isPlainObject(rawOverlayFile.parsed)) {
          const merged = validateReviewsConfigV1(rawConfigFile.parsed, {
            overlay: rawOverlayFile.parsed,
          });
          warnings.push(...merged.warnings);
          if (!merged.valid) {
            for (const i of merged.issues) {
              issues.push({
                code: i.code,
                path: `${stagingRel}#${i.path}`,
                message: i.message,
              });
            }
          }
        } else {
          issues.push({
            code: "INVALID_OVERLAY",
            path: stagingRel,
            message: "Overlay must be a JSON object",
          });
        }
      }
    }
  }

  // Validate SKILL.md frontmatter + allowed-tools subset of permissions.json
  const permRaw = permFile?.parsed;
  const allowedTools = new Set<string>(
    isPlainObject(permRaw) && Array.isArray(permRaw.allow)
      ? permRaw.allow.filter((x): x is string => typeof x === "string")
      : [],
  );
  for (const rel of discoveredFiles) {
    if (!rel.endsWith("/SKILL.md") && rel !== "SKILL.md") continue;
    const buf = fileBuffers.get(rel);
    if (!buf) continue;
    const parsedFm = parseSkillFrontmatter(buf.toString("utf8"));
    if (!parsedFm) {
      issues.push({
        code: "INVALID_SKILL_FRONTMATTER",
        path: rel,
        message: `${rel} must start with YAML frontmatter containing name and description`,
      });
      continue;
    }
    if (parsedFm.duplicateKeys.length > 0) {
      issues.push({
        code: "DUPLICATE_FRONTMATTER_KEY",
        path: rel,
        message: `${rel} frontmatter contains duplicate or forbidden keys: ${parsedFm.duplicateKeys.join(", ")}`,
      });
    }
    const nameVal = parsedFm.fields.name;
    const descVal = parsedFm.fields.description;
    if (
      typeof nameVal !== "string" ||
      nameVal.trim() === "" ||
      typeof descVal !== "string" ||
      descVal.trim() === ""
    ) {
      issues.push({
        code: "INVALID_SKILL_FRONTMATTER",
        path: rel,
        message: `${rel} frontmatter must define non-empty string name and description`,
      });
      continue;
    }
    const referencedTools = extractSkillAllowedTools(parsedFm.fields["allowed-tools"]);
    for (const tool of referencedTools) {
      if (!allowedTools.has(tool)) {
        issues.push({
          code: "SKILL_TOOL_NOT_ALLOWED",
          path: rel,
          message: `${rel} references tool "${tool}" not allowed in permissions.json`,
        });
      }
    }
  }

  // Execute deterministic config-pack evals if present
  let evalsPassed = 0;
  const evalsRel = "reviews/evals/config-pack-evals.json";
  if (discoveredFiles.includes(evalsRel)) {
    const rawEvalsFile = readContainedJsonFile(dir, evalsRel, issues);
    const rawEvals = rawEvalsFile?.parsed;
    if (rawEvals !== undefined) {
      if (!isPlainObject(rawEvals)) {
        issues.push({
          code: "INVALID_EVALS_DOCUMENT",
          path: evalsRel,
          message: "config-pack-evals.json must be a JSON object",
        });
      } else if (scanPrototypePollutionAndDepth(rawEvals, evalsRel, issues)) {
        if (rawEvals.schema !== "archway.agent-pack-evals.v1") {
          issues.push({
            code: "INVALID_EVALS_SCHEMA",
            path: `${evalsRel}#schema`,
            message: 'config-pack-evals.json schema must be "archway.agent-pack-evals.v1"',
          });
        }
        if (!Array.isArray(rawEvals.cases) || rawEvals.cases.length === 0) {
          issues.push({
            code: "INVALID_EVALS_CASES",
            path: `${evalsRel}#cases`,
            message: "config-pack-evals.json must contain a non-empty cases array",
          });
        } else {
          for (let i = 0; i < rawEvals.cases.length; i++) {
            const c = rawEvals.cases[i];
            const p = `${evalsRel}#cases[${i}]`;
            if (
              !isPlainObject(c) ||
              typeof c.id !== "string" ||
              c.id.trim() === "" ||
              typeof c.kind !== "string" ||
              typeof c.expectedValid !== "boolean"
            ) {
              issues.push({
                code: "INVALID_EVAL_CASE",
                path: p,
                message:
                  "Malformed eval case (requires non-empty id, kind, and boolean expectedValid)",
              });
              continue;
            }
            if (c.kind === "config_validate") {
              const res = validateReviewsConfigV1(
                c.input,
                isPlainObject(c.overlay) ? { overlay: c.overlay } : {},
              );
              if (res.valid !== c.expectedValid) {
                issues.push({
                  code: "EVAL_FAILED",
                  path: `${p}(${c.id})`,
                  message: `Expected valid=${String(c.expectedValid)} but got ${String(res.valid)}`,
                });
              } else if (
                typeof c.expectedCode === "string" &&
                !res.issues.some((iss) => iss.code === c.expectedCode)
              ) {
                issues.push({
                  code: "EVAL_FAILED",
                  path: `${p}(${c.id})`,
                  message: `Expected issue code "${c.expectedCode}" not observed`,
                });
              } else {
                evalsPassed += 1;
              }
            } else if (c.kind === "permissions_audit") {
              const res = auditReviewsPermissionsObject(c.input);
              if (res.ok !== c.expectedValid) {
                issues.push({
                  code: "EVAL_FAILED",
                  path: `${p}(${c.id})`,
                  message: `Expected ok=${String(c.expectedValid)} but got ${String(res.ok)}`,
                });
              } else if (
                typeof c.expectedCode === "string" &&
                !res.issues.some((iss) => iss.code === c.expectedCode)
              ) {
                issues.push({
                  code: "EVAL_FAILED",
                  path: `${p}(${c.id})`,
                  message: `Expected issue code "${c.expectedCode}" not observed`,
                });
              } else {
                evalsPassed += 1;
              }
            } else {
              issues.push({
                code: "UNKNOWN_EVAL_KIND",
                path: `${p}(${c.id})`,
                message: `Unknown eval case kind "${c.kind}" is forbidden`,
              });
            }
          }
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    dir,
    file_count: discoveredFiles.length,
    evals_passed: evalsPassed,
    issues,
    warnings,
  };
}
