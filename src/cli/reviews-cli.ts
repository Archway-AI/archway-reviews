import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { signAdminS2SRequest } from "../domain/s2s-auth.ts";
import {
  CONFIG_SCHEMA_RESOURCE_URI,
  MCP_PROTOCOL_VERSION,
  REVIEWS_MCP_TOOLS,
  type McpToolDefinition,
} from "../domain/mcp-catalog.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  diffReviewsConfigV1,
  getReviewsConfigJsonSchema,
  isPlainObject,
  parseExpectedRevisionValue,
  parseIdempotencyKeyValue,
  parsePlanHashValue,
  revisionForConfigDocument,
  validateReviewsConfigV1,
  type ReviewsConfigDocumentV1,
} from "../domain/config-v1.ts";
import { parseApiBaseUrl } from "../domain/base-url.ts";
import { ReviewError } from "../domain/errors.ts";
import { auditReviewsPermissions, verifyReviewsAgentPack } from "./agent-pack.ts";
import {
  MigrationPreviewError,
  PREVIEW_FORMAT_NAMES,
  formatMigrationPreview,
  isPreviewFormat,
  previewMigration,
  type MigrationPreview,
} from "./migrate-preview.ts";

/** The package version, read from `package.json` so a release bump reaches `--version`. */
export const CLI_VERSION: string = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;
export const CLI_SCHEMA_VERSION = "1" as const;

export const CLI_EXIT_CODES = {
  OK: 0,
  VALIDATION_OR_AUDIT: 1,
  DRIFT_OR_USAGE: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  CONFLICT: 5,
  UPSTREAM: 7,
} as const;

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliRuntimeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  /** Where `doctor` looks for .env files. Defaults to process.cwd(). */
  readonly cwd?: string;
}

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly errorCode?: string;
  readonly error?: string;
}

const BOOLEAN_FLAGS = new Set([
  "version",
  "help",
  "json",
  "compact",
  "prune",
  "authorize-destructive",
  "dry-run",
  "confirm",
  "seed-demo",
  "confirm-public-replies",
]);

const VALUE_FLAGS = new Set([
  "url",
  "current",
  "overlay",
  "plan-hash",
  "expected-revision",
  "idempotency-key",
  "out",
  "mcp",
  "manifest",
  "host",
  "shop",
  "name",
  "format",
]);

const CANONICAL_CLI_COMMANDS = new Set([
  "--version",
  "--help",
  "config schema",
  "config export",
  "config validate",
  "config diff",
  "config drift",
  "config apply",
  "permissions audit",
  "pack verify",
  "tenant create",
  "migrate preview",
  "migrate import",
  "doctor",
  "mcp",
]);

const STDIO_EXPORT_ARG_KEYS = new Set<string>([]);
const STDIO_VALIDATE_ARG_KEYS = new Set(["config", "overlay"]);
const STDIO_DIFF_ARG_KEYS = new Set(["config", "overlay", "prune"]);
const STDIO_APPLY_ARG_KEYS = new Set([
  "config",
  "overlay",
  "dry_run",
  "confirm",
  "prune",
  "authorize_destructive",
  "expected_revision",
  "plan_hash",
  "idempotency_key",
]);

class LocalFileNotFoundError extends Error {
  constructor(filePath: string) {
    super(`File not found: ${filePath}`);
    this.name = "LocalFileNotFoundError";
  }
}

class UnsafeFileTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeFileTargetError";
  }
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function sanitizeLogToken(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // Drop lone surrogates while preserving valid surrogate pairs.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    cleaned += raw[i]!;
  }
  const trimmed = cleaned.trim().slice(0, 256);
  return trimmed.length > 0 ? trimmed : null;
}

function detectInitialDryRun(argv: readonly string[]): boolean {
  let hasDryRunFlag = false;
  let hasConfirmFlag = false;
  const roughPositionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      roughPositionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "--dry-run" || token.startsWith("--dry-run=")) {
      hasDryRunFlag = true;
      continue;
    }
    if (token === "--confirm" || token.startsWith("--confirm=")) {
      hasConfirmFlag = true;
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.includes("=") ? token.slice(2, token.indexOf("=")) : token.slice(2);
      if (!token.includes("=") && VALUE_FLAGS.has(key)) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) continue;
    roughPositionals.push(token);
  }
  if (hasDryRunFlag) return true;
  if (roughPositionals[0] === "config" && roughPositionals[1] === "apply" && !hasConfirmFlag) {
    return true;
  }
  return false;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        if (BOOLEAN_FLAGS.has(key)) {
          return {
            positionals,
            flags,
            errorCode: "INVALID_ARGUMENTS",
            error: `Flag --${key} does not accept a value`,
          };
        }
        if (!VALUE_FLAGS.has(key)) {
          return {
            positionals,
            flags,
            errorCode: "UNKNOWN_FLAG",
            error: `Unknown flag: --${key}`,
          };
        }
        flags[key] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        if (VALUE_FLAGS.has(key)) {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            return {
              positionals,
              flags,
              errorCode: "INVALID_ARGUMENTS",
              error: `Flag --${key} requires a value`,
            };
          }
          flags[key] = argv[++i]!;
        } else if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          return {
            positionals,
            flags,
            errorCode: "UNKNOWN_FLAG",
            error: `Unknown flag: --${key}`,
          };
        }
      }
    } else if (token === "-v") {
      flags.version = true;
    } else if (token === "-h") {
      flags.help = true;
    } else if (token.startsWith("-") && token.length > 1) {
      return {
        positionals,
        flags,
        errorCode: "UNKNOWN_FLAG",
        error: `Unknown flag: ${token}`,
      };
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function canonicalCommandLabel(parsed: ParsedArgs): string {
  if (parsed.flags.version === true) return "--version";
  if (parsed.flags.help === true || parsed.positionals.length === 0) return "--help";
  const [first, second] = parsed.positionals;
  const pair = `${first} ${second}`;
  if (second !== undefined && CANONICAL_CLI_COMMANDS.has(pair)) return pair;
  if (first === "mcp" || first === "doctor") return first;
  return "unknown";
}

function stringFlag(
  flags: Readonly<Record<string, string | boolean>>,
  key: string,
): string | undefined {
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function formatJson(body: unknown, compact: boolean): string {
  return `${compact ? JSON.stringify(body) : JSON.stringify(body, null, 2)}\n`;
}

function errorEnvelope(
  exitCode: number,
  code: string,
  message: string,
  compact: boolean,
  options: { readonly retryable?: boolean; readonly details?: unknown } = {},
): CliResult {
  return {
    exitCode,
    stdout: formatJson(
      {
        schema_version: CLI_SCHEMA_VERSION,
        error: {
          code,
          message,
          retryable: options.retryable === true,
          ...(options.details !== undefined ? { details: options.details } : {}),
        },
      },
      compact,
    ),
    stderr: "",
  };
}

function readRegularUtf8(filePath: string): string {
  let fd: number;
  try {
    fd = openSync(filePath, (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      throw new LocalFileNotFoundError(filePath);
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new UnsafeFileTargetError(`Refusing to read non-regular file: ${filePath}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readJsonFile(
  filePath: string,
  compact: boolean,
): { ok: true; value: unknown } | { ok: false; result: CliResult } {
  let rawText: string;
  try {
    rawText = readRegularUtf8(filePath);
  } catch (error) {
    if (error instanceof LocalFileNotFoundError) {
      return {
        ok: false,
        result: errorEnvelope(CLI_EXIT_CODES.NOT_FOUND, "FILE_NOT_FOUND", error.message, compact),
      };
    }
    return {
      ok: false,
      result: errorEnvelope(
        CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
        "UNSAFE_FILE",
        error instanceof Error ? error.message : `Failed to read ${filePath}`,
        compact,
      ),
    };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch {
    return {
      ok: false,
      result: errorEnvelope(
        CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
        "INVALID_JSON",
        `Invalid JSON in ${filePath}`,
        compact,
      ),
    };
  }
}

function writeAtomicJson(filePath: string, payload: unknown, compact: boolean): void {
  try {
    const existing = lstatSync(filePath);
    if (existing.isSymbolicLink()) {
      throw new UnsafeFileTargetError(`Refusing to write to symlink target: ${filePath}`);
    }
    if (!existing.isFile()) {
      throw new UnsafeFileTargetError(`Refusing to write to non-regular file target: ${filePath}`);
    }
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }

  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(8).toString("hex")}`;
  const openFlags =
    (fsConstants.O_WRONLY ?? 0) |
    (fsConstants.O_CREAT ?? 0) |
    (fsConstants.O_EXCL ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(tmp, openFlags, 0o600);
  } catch (error) {
    throw new UnsafeFileTargetError(
      `Failed to create atomic temp file for ${filePath}: ${errnoCode(error) ?? "UNKNOWN"}`,
    );
  }

  try {
    const content = formatJson(payload, compact);
    writeSync(fd, content, undefined, "utf8");
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
  closeSync(fd);

  try {
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function readLocalState(filePath: string | undefined): ReviewsConfigDocumentV1 {
  if (filePath === undefined) {
    return createDefaultReviewsConfigV1("shopify");
  }
  const rawText = readRegularUtf8(filePath);
  const raw = JSON.parse(rawText) as unknown;
  if (isPlainObject(raw) && isPlainObject(raw.config)) {
    return canonicalizeReviewsConfigV1(raw.config);
  }
  return canonicalizeReviewsConfigV1(raw);
}

function remoteBaseUrl(
  flags: Readonly<Record<string, string | boolean>>,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = stringFlag(flags, "url") ?? env.REVIEWS_URL;
  return raw?.trim() ? parseApiBaseUrl(raw) : undefined;
}

type CliEnv = Readonly<Record<string, string | undefined>>;

class AdminAuthConfigError extends Error {}

const HMAC_PERSON_ROLES = ["lead", "moderator"] as const;

/**
 * Who is calling. A person runs the CLI commands; `mcp` relays an agent, so the server's
 * person-only gates still apply to it.
 */
type AdminCaller = "person" | "agent";

type HmacIdentity =
  | {
      readonly actorKind: "person";
      readonly role: (typeof HMAC_PERSON_ROLES)[number];
      readonly actorId: string;
    }
  | { readonly actorKind: "agent"; readonly role: "agent"; readonly actorId: string };

/**
 * CLI commands always sign as a person, lead unless REVIEWS_ADMIN_ROLE says moderator. `mcp` signs
 * as an agent, and as a person only with both REVIEWS_ADMIN_ACTOR_KIND=person and an explicit
 * REVIEWS_ADMIN_ROLE.
 */
function hmacIdentity(env: CliEnv, caller: AdminCaller): HmacIdentity {
  const kind = caller === "agent" ? env.REVIEWS_ADMIN_ACTOR_KIND?.trim() || "agent" : "person";
  const role = env.REVIEWS_ADMIN_ROLE?.trim();
  if (kind === "agent") {
    if (role && role !== "agent")
      throw new AdminAuthConfigError(
        `REVIEWS_ADMIN_ROLE=${role} needs REVIEWS_ADMIN_ACTOR_KIND=person; ` +
          "archway-reviews mcp signs as an agent by default",
      );
    return {
      actorKind: "agent",
      role: "agent",
      actorId: env.REVIEWS_ADMIN_ACTOR_ID?.trim() || "mcp-agent",
    };
  }
  if (kind !== "person")
    throw new AdminAuthConfigError("REVIEWS_ADMIN_ACTOR_KIND must be one of: person, agent");
  const personRole = role || (caller === "person" ? "lead" : undefined);
  if (!personRole)
    throw new AdminAuthConfigError(
      "REVIEWS_ADMIN_ACTOR_KIND=person under archway-reviews mcp also needs REVIEWS_ADMIN_ROLE (lead or moderator)",
    );
  if (!(HMAC_PERSON_ROLES as readonly string[]).includes(personRole))
    throw new AdminAuthConfigError(
      `REVIEWS_ADMIN_ROLE must be one of: ${HMAC_PERSON_ROLES.join(", ")}`,
    );
  return {
    actorKind: "person",
    role: personRole as (typeof HMAC_PERSON_ROLES)[number],
    actorId: env.REVIEWS_ADMIN_ACTOR_ID?.trim() || "cli-operator",
  };
}

/**
 * Bearer wins when REVIEWS_ADMIN_TOKEN is set. Otherwise standalone HMAC admin mode signs each
 * request (method, path+query, raw body, fresh timestamp and nonce) the way src/api/auth.ts verifies.
 */
function authHeaders(
  env: CliEnv,
  caller: AdminCaller,
  request: { readonly method: string; readonly url: string; readonly body?: string },
  now: () => Date = () => new Date(),
): Record<string, string> {
  const token = env.REVIEWS_ADMIN_TOKEN?.trim();
  if (token) return { authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}` };
  const secret = env.REVIEWS_ADMIN_HMAC_SECRET?.trim();
  const tenantId = env.REVIEWS_TENANT_ID?.trim();
  if (!secret && !tenantId) return {};
  if (!secret)
    throw new AdminAuthConfigError("REVIEWS_ADMIN_HMAC_SECRET is required with REVIEWS_TENANT_ID");
  if (!tenantId)
    throw new AdminAuthConfigError("REVIEWS_TENANT_ID is required with REVIEWS_ADMIN_HMAC_SECRET");
  const identity = hmacIdentity(env, caller);
  const url = new URL(request.url);
  const timestamp = Math.floor(now().getTime() / 1000);
  const nonce = randomBytes(18).toString("base64url");
  let signature: string;
  try {
    signature = signAdminS2SRequest({
      secret,
      tenantId,
      ...identity,
      timestamp,
      method: request.method,
      pathnameAndQuery: url.pathname + url.search,
      rawBody: request.body ?? "",
      nonce,
    });
  } catch {
    throw new AdminAuthConfigError(
      "Invalid HMAC admin identity: check REVIEWS_TENANT_ID (UUID) and REVIEWS_ADMIN_ACTOR_ID",
    );
  }
  return {
    "x-archway-tenant": tenantId,
    "x-archway-actor": identity.actorId,
    "x-archway-actor-kind": identity.actorKind,
    "x-archway-role": identity.role,
    "x-archway-timestamp": String(timestamp),
    "x-archway-nonce": nonce,
    "x-archway-admin-signature": signature,
  };
}

function mapHttpErrorToCli(status: number, body: unknown, compact: boolean): CliResult {
  const errObj =
    isPlainObject(body) && isPlainObject(body.error) ? body.error : isPlainObject(body) ? body : {};
  // The admin API answers `{ error: "command_conflict", detail }`; keep that code.
  const code =
    typeof errObj.code === "string"
      ? errObj.code
      : isPlainObject(body) && typeof body.error === "string"
        ? body.error
        : `HTTP_${status}`;
  const message =
    typeof errObj.message === "string" ? errObj.message : `Remote server returned HTTP ${status}`;
  const details = errObj.details ?? (isPlainObject(body) ? body.detail : undefined);

  if (status === 401 || status === 403) {
    return errorEnvelope(CLI_EXIT_CODES.AUTH, code, message, compact, { details });
  }
  if (status === 404) {
    return errorEnvelope(CLI_EXIT_CODES.NOT_FOUND, code, message, compact, { details });
  }
  if (status === 409 || status === 412) {
    return errorEnvelope(CLI_EXIT_CODES.CONFLICT, code, message, compact, { details });
  }
  if (status >= 500 || status === 429) {
    return errorEnvelope(CLI_EXIT_CODES.UPSTREAM, code, message, compact, {
      retryable: true,
      details,
    });
  }
  return errorEnvelope(CLI_EXIT_CODES.VALIDATION_OR_AUDIT, code, message, compact, { details });
}

const CLI_FETCH_TIMEOUT_MS = 15_000;

interface FetchJsonOptions {
  /** Defaults to "person": every CLI command is run by the operator. */
  readonly caller?: AdminCaller;
  /** The 2xx body this route answers. Anything else, such as `{}` or `{"ok":false}`, fails. */
  readonly accepts?: (body: unknown) => boolean;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  compact: boolean,
  env: CliEnv,
  { caller = "person", accepts }: FetchJsonOptions = {},
): Promise<
  { ok: true; body: unknown; response: Response } | { ok: false; status: number; result: CliResult }
> {
  let auth: Record<string, string>;
  try {
    auth = authHeaders(env, caller, {
      method: init.method ?? "GET",
      url,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
  } catch (error) {
    if (!(error instanceof AdminAuthConfigError)) throw error;
    return {
      ok: false,
      status: 0,
      result: errorEnvelope(CLI_EXIT_CODES.AUTH, "AUTH_CONFIG", error.message, compact),
    };
  }
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...auth },
      redirect: "error",
      signal: AbortSignal.timeout(CLI_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    return {
      ok: false,
      status: 0,
      result: errorEnvelope(
        CLI_EXIT_CODES.UPSTREAM,
        "UPSTREAM_ERROR",
        error instanceof Error ? error.message : "Network request failed",
        compact,
        { retryable: true },
      ),
    };
  }
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      result: mapHttpErrorToCli(response.status, body ?? null, compact),
    };
  }
  // A proxy or a wrong URL can answer 200 with an HTML page: that is never a receipt.
  const route = `${init.method ?? "GET"} ${new URL(url).pathname}`;
  const contentType = response.headers.get("content-type") ?? "";
  const unexpected = !/^application\/(?:[\w.+-]*\+)?json\b/i.test(contentType.trim())
    ? `${route} answered HTTP ${response.status} with ${contentType || "no content type"}, not JSON`
    : body === undefined
      ? `${route} answered HTTP ${response.status} with invalid JSON`
      : (isPlainObject(body) && body.ok === false) || (accepts && !accepts(body))
        ? `${route} answered HTTP ${response.status} without the expected receipt`
        : null;
  if (unexpected) {
    return {
      ok: false,
      status: response.status,
      result: errorEnvelope(
        CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
        "UNEXPECTED_RESPONSE",
        unexpected,
        compact,
      ),
    };
  }
  return { ok: true, body, response };
}

function appendInvocationLogSafe(logPath: string, line: string): string {
  try {
    const pre = lstatSync(logPath);
    if (pre.isSymbolicLink() || !pre.isFile()) {
      return `${JSON.stringify({ warning: "ARCHWAY_CLI_LOG_PATH_REFUSED", reason: "symlink_or_non_regular_file" })}\n`;
    }
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      return `${JSON.stringify({ warning: "ARCHWAY_CLI_LOG_PATH_REFUSED", reason: "stat_failed" })}\n`;
    }
  }

  try {
    mkdirSync(dirname(logPath), { recursive: true });
  } catch {
    return `${JSON.stringify({ warning: "ARCHWAY_CLI_LOG_PATH_REFUSED", reason: "mkdir_failed" })}\n`;
  }
  const openFlags =
    (fsConstants.O_WRONLY ?? 0) |
    (fsConstants.O_APPEND ?? 0) |
    (fsConstants.O_CREAT ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(logPath, openFlags, 0o600);
  } catch {
    return `${JSON.stringify({ warning: "ARCHWAY_CLI_LOG_PATH_REFUSED", reason: "open_refused" })}\n`;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return `${JSON.stringify({ warning: "ARCHWAY_CLI_LOG_PATH_REFUSED", reason: "non_regular_file" })}\n`;
    }
    writeSync(fd, line, undefined, "utf8");
    return "";
  } finally {
    closeSync(fd);
  }
}

function emitInvocationLog(
  env: Readonly<Record<string, string | undefined>>,
  entry: {
    readonly command: string;
    readonly exitCode: number;
    readonly durationMs: number;
    readonly mutated: boolean;
    readonly dryRun: boolean;
  },
): string {
  const safeCommand = CANONICAL_CLI_COMMANDS.has(entry.command) ? entry.command : "unknown";
  const line = `${JSON.stringify({
    invocation_id: randomUUID(),
    tool_call_id: sanitizeLogToken(env.AGENT_TOOL_CALL_ID),
    command: safeCommand,
    exit_code: entry.exitCode,
    duration_ms: entry.durationMs,
    mutated: entry.mutated,
    dry_run: entry.dryRun,
    timestamp: new Date().toISOString(),
  })}\n`;

  if (entry.dryRun) {
    // Dry-run guarantee: never write to persistent log sink; emit invocation line to stderr only.
    return line;
  }
  const logPath = env.ARCHWAY_CLI_LOG_PATH?.trim();
  if (logPath) {
    return appendInvocationLogSafe(logPath, line);
  }
  return "";
}

const MIGRATE_PREVIEW_USAGE = `Usage: archway-reviews migrate preview <export.csv> [--format <${PREVIEW_FORMAT_NAMES.join("|")}>] [--json]`;
const MIGRATE_IMPORT_USAGE =
  "Usage: archway-reviews migrate import <export.csv> [--url <url>] [--format <fmt>] [--dry-run] [--confirm-public-replies] [--json]";

type CliFailure = (exitCode: number, code: string, message: string) => CliResult;

/** Reads a local vendor CSV export and names its format, the way the import will read it. */
async function readLocalExport(
  filePath: string,
  format: string | undefined,
  fail: CliFailure,
): Promise<
  | { readonly ok: true; readonly csvText: string; readonly preview: MigrationPreview }
  | { readonly ok: false; readonly result: CliResult }
> {
  if (format !== undefined && !isPreviewFormat(format)) {
    return {
      ok: false,
      result: fail(
        CLI_EXIT_CODES.DRIFT_OR_USAGE,
        "INVALID_ARGUMENTS",
        `Unknown --format ${format}. Use one of: ${PREVIEW_FORMAT_NAMES.join(", ")}.`,
      ),
    };
  }
  let csvText: string;
  try {
    csvText = readRegularUtf8(filePath);
  } catch (error) {
    return {
      ok: false,
      result:
        error instanceof LocalFileNotFoundError
          ? fail(CLI_EXIT_CODES.NOT_FOUND, "FILE_NOT_FOUND", error.message)
          : fail(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "UNSAFE_FILE",
              error instanceof Error ? error.message : `Failed to read ${filePath}`,
            ),
    };
  }
  try {
    const preview = await previewMigration(csvText, {
      file: basename(filePath),
      ...(format !== undefined ? { format } : {}),
    });
    return { ok: true, csvText, preview };
  } catch (error) {
    if (!(error instanceof MigrationPreviewError)) throw error;
    const usage = error.code === "UNKNOWN_FORMAT" || error.code === "AMBIGUOUS_FORMAT";
    return {
      ok: false,
      result: fail(
        usage ? CLI_EXIT_CODES.DRIFT_OR_USAGE : CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
        error.code,
        error.message,
      ),
    };
  }
}

/** Offline: reads one local CSV export and reports what an import would bring in. */
async function migratePreview(
  filePath: string | undefined,
  flags: Readonly<Record<string, string | boolean>>,
  compact: boolean,
): Promise<CliResult> {
  const json = flags.json === true;
  const fail: CliFailure = (exitCode, code, message) =>
    json
      ? errorEnvelope(exitCode, code, message, compact)
      : { exitCode, stdout: "", stderr: `${message}\n` };
  if (!filePath)
    return fail(CLI_EXIT_CODES.DRIFT_OR_USAGE, "INVALID_ARGUMENTS", MIGRATE_PREVIEW_USAGE);
  const local = await readLocalExport(filePath, stringFlag(flags, "format"), fail);
  if (!local.ok) return local.result;
  return {
    exitCode: CLI_EXIT_CODES.OK,
    stdout: json
      ? formatJson({ schema_version: CLI_SCHEMA_VERSION, ...local.preview }, compact)
      : formatMigrationPreview(local.preview),
    stderr: "",
  };
}

/** One request's share of a CSV export, the way Studio splits a long file. */
export interface CsvImportPart {
  readonly payload: string;
  /** Absent when the file goes up whole. */
  readonly part?: {
    readonly offset: number;
    readonly rows: number;
    readonly of: number;
    readonly fileId: string;
  };
}

/** Rows per request, as in Studio. */
export const IMPORT_PART_ROWS = 2_000;
/**
 * Bytes of rows per request, as in Studio, so both cut a file into the same parts and the server
 * knows a part either one sent. Escaping can double it in JSON, still below the 12 MiB body limit.
 */
export const IMPORT_PART_BYTES = 4 * 1024 * 1024;

/**
 * Where each CSV record ends. A quoted field may hold line breaks, so lines are not records.
 * Records whose cells are all blank are skipped, as the server's CSV reader and Studio skip them,
 * so part offsets count rows the way the server numbers them.
 */
function csvRecordEnds(text: string): number[] {
  const ends: number[] = [];
  let quoted = false;
  let filled = false;
  let prevQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      if (prevQuote && !quoted) filled = true;
      quoted = !quoted;
      prevQuote = !quoted;
    } else if (!quoted && (ch === "\n" || ch === "\r")) {
      if (filled) ends.push(i + 1);
      filled = false;
      prevQuote = false;
    } else {
      prevQuote = false;
      if (quoted ? !/^\s$/.test(ch) : ch !== "," && !/^\s$/.test(ch)) filled = true;
    }
  }
  if (filled) ends.push(text.length);
  return ends;
}

/**
 * Splits a CSV export at record ends into parts of at most `maxRows` rows and `maxBytes` bytes of
 * rows, each with the header record first. A file that fits goes up whole and byte for byte, so
 * the server still knows it from an earlier import. `fileId` is the SHA-256 of the whole file, BOM
 * included, the id Studio gives the same file. The parts leave out a leading BOM, as Studio's
 * `TextDecoder` does, so both send the same bytes.
 */
export function splitCsvForImport(
  text: string,
  maxRows = IMPORT_PART_ROWS,
  maxBytes = IMPORT_PART_BYTES,
): readonly CsvImportPart[] {
  const fileId = createHash("sha256").update(text).digest("hex");
  const csv = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const ends = csvRecordEnds(csv);
  const of = Math.max(0, ends.length - 1);
  if (of === 0 || (of <= maxRows && Buffer.byteLength(csv) <= maxBytes)) return [{ payload: csv }];
  const header = csv.slice(0, ends[0]);
  const parts: CsvImportPart[] = [];
  let first = 1;
  let held = 0;
  const close = (next: number) => {
    const rows = next - first;
    parts.push({
      payload: header + csv.slice(ends[first - 1], ends[next - 1]),
      part: { offset: first - 1, rows, of, fileId },
    });
    first = next;
    held = 0;
  };
  for (let record = 1; record <= of; record++) {
    const bytes = Buffer.byteLength(csv.slice(ends[record - 1], ends[record]));
    if (record > first && (record - first === maxRows || held + bytes > maxBytes)) close(record);
    held += bytes;
  }
  close(ends.length);
  return parts;
}

const isNonBlankString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** A count in a receipt: a whole number, zero or more. */
const isCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const PREVIEW_ACTIONS: ReadonlySet<unknown> = new Set([
  "create",
  "hold",
  "merge",
  "reject",
  "skip",
]);

const isNullableString = (value: unknown) => value === null || typeof value === "string";

/** One PreviewRow of `src/service/importers.ts`. */
const isPreviewRow = (row: unknown): row is { row: number; action: string } =>
  isPlainObject(row) &&
  typeof row.row === "number" &&
  Number.isSafeInteger(row.row) &&
  row.row >= 1 &&
  PREVIEW_ACTIONS.has(row.action) &&
  typeof row.reason === "string" &&
  isNullableString(row.productId) &&
  Object.hasOwn(row, "sourceVariantId") &&
  isNullableString(row.sourceVariantId) &&
  typeof row.privateReply === "boolean" &&
  (row.rating === null ||
    (typeof row.rating === "number" &&
      Number.isInteger(row.rating) &&
      row.rating >= 1 &&
      row.rating <= 5));

/** The records one request sent: the server numbers them `offset + 1` to `offset + records`. */
interface SentRecords {
  readonly offset: number;
  readonly records: number;
}

/**
 * `POST /v1/admin/imports/preview` answers `{ id, rows }` (ImportPreview): one row per record
 * sent, each under that record's own number. Numbers in range, none repeated, and as many rows as
 * records means every record from `offset + 1` to `offset + records` has its row, so a preview
 * cannot leave a record out of what the operator sees.
 */
const isImportPreview = (
  body: unknown,
  { offset, records }: SentRecords,
): body is { id: string; rows: { action: string }[] } =>
  isPlainObject(body) &&
  isNonBlankString(body.id) &&
  Array.isArray(body.rows) &&
  body.rows.length === records &&
  body.rows.every(isPreviewRow) &&
  body.rows.every(({ row }) => row > offset && row <= offset + records) &&
  new Set(body.rows.map(({ row }) => row)).size === records;

/**
 * Whether a receipt's counts nest as `importCsvStream` in `src/service/importers.ts` counts them
 * for a part of `records` records. Each record is one row of `total`. Each row lands in at most
 * one outcome (created, merged, tombstoneSkipped, unmapped), so those add up to at most `total`.
 * A receipt may leave an outcome out, but its parts still need rows of their own: each published
 * or queued review was created, and each conflict or re-moderation item came from a merged row.
 * So each outcome counts at least what its parts show, and the outcomes add up with those
 * minimums. When a receipt gives `created` and both of its parts, they add up to it. Picture and
 * video links are counted per link, and a row can carry several, so they have no bound.
 */
function countsAddUp(counts: Readonly<Record<string, number>>, records: number): boolean {
  const n = (key: string) => counts[key] ?? 0;
  const total = n("total");
  const landed = n("publishedOnImport") + n("queuedForModeration");
  const fromMerges = Math.max(n("remoderationOpened"), n("conflictsOpened"), n("conflicts"));
  const created = Math.max(n("created"), landed);
  const merged = Math.max(n("merged"), fromMerges);
  const hasCreated = Object.hasOwn(counts, "created");
  const partitioned =
    hasCreated &&
    Object.hasOwn(counts, "publishedOnImport") &&
    Object.hasOwn(counts, "queuedForModeration");
  return (
    total <= records &&
    created + merged + n("tombstoneSkipped") + n("unmapped") <= total &&
    (!hasCreated || (partitioned ? landed === n("created") : landed <= n("created"))) &&
    (!Object.hasOwn(counts, "merged") || fromMerges <= n("merged")) &&
    n("repliesDropped") <= total
  );
}

/** `POST /v1/admin/imports` answers an ImportReport: `{ batchId, counts: { total, ... } }`, all counts. */
const isImportReceipt = (
  body: unknown,
  { records }: SentRecords,
): body is { batchId: string; counts: Record<string, number> } =>
  isPlainObject(body) &&
  isNonBlankString(body.batchId) &&
  isPlainObject(body.counts) &&
  isCount(body.counts.total) &&
  Object.values(body.counts).every(isCount) &&
  countsAddUp(body.counts as Record<string, number>, records);

/** Adds up `counts` across receipts. */
function sumCounts(all: readonly Readonly<Record<string, number>>[]): Record<string, number> {
  const sum: Record<string, number> = {};
  for (const counts of all)
    for (const [key, value] of Object.entries(counts)) sum[key] = (sum[key] ?? 0) + value;
  return sum;
}

/** Preview rows by the action the import would take (create, hold, merge, reject, skip). */
function previewActionCounts(rows: readonly { action: string }[]): Record<string, number> {
  const counts: Record<string, number> = { rows: rows.length };
  for (const { action } of rows) counts[action] = (counts[action] ?? 0) + 1;
  return counts;
}

const alreadyImported = (result: CliResult): boolean => {
  const { error } = JSON.parse(result.stdout) as { error?: { details?: unknown } };
  return isPlainObject(error?.details) && error.details.reason === "import_batch_already_completed";
};

/**
 * Sends one vendor CSV export to `POST /v1/admin/imports/preview` (--dry-run) or
 * `POST /v1/admin/imports`, in parts when it is long (see `splitCsvForImport`). The format is named
 * offline first, so an unknown or ambiguous file never reaches the server. The server knows each
 * part by its content and refuses one it already imported (409). A rerun after a failed part
 * skips the parts that went through and sends the rest; a whole file imported before still exits 5.
 */
async function migrateImport(
  filePath: string | undefined,
  flags: Readonly<Record<string, string | boolean>>,
  compact: boolean,
  env: CliEnv,
  fetchImpl: typeof fetch,
): Promise<CliResult> {
  const fail: CliFailure = (exitCode, code, message) =>
    errorEnvelope(exitCode, code, message, compact);
  if (!filePath)
    return fail(CLI_EXIT_CODES.DRIFT_OR_USAGE, "INVALID_ARGUMENTS", MIGRATE_IMPORT_USAGE);
  let baseUrl: string | undefined;
  try {
    baseUrl = remoteBaseUrl(flags, env);
  } catch (error) {
    return fail(
      CLI_EXIT_CODES.DRIFT_OR_USAGE,
      "INVALID_ARGUMENTS",
      error instanceof Error ? error.message : "Invalid API base URL",
    );
  }
  if (!baseUrl) {
    return fail(
      CLI_EXIT_CODES.DRIFT_OR_USAGE,
      "TARGET_REQUIRED",
      `migrate import needs --url <url> or REVIEWS_URL. ${MIGRATE_IMPORT_USAGE}`,
    );
  }
  const local = await readLocalExport(filePath, stringFlag(flags, "format"), fail);
  if (!local.ok) return local.result;
  const dryRun = flags["dry-run"] === true;
  const { format } = local.preview;
  const parts = splitCsvForImport(local.csvText);
  const receipts: unknown[] = [];
  let skippedParts = 0;
  for (const { payload, part } of parts) {
    const sent: SentRecords = {
      offset: part?.offset ?? 0,
      records: part?.rows ?? Math.max(0, csvRecordEnds(payload).length - 1),
    };
    const res = await fetchJson(
      fetchImpl,
      `${baseUrl}/v1/admin/imports${dryRun ? "/preview" : ""}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(dryRun ? {} : { "idempotency-key": importIdempotencyKey(format, payload) }),
        },
        body: JSON.stringify({
          format,
          payload,
          ...(part ? { part } : {}),
          ...(flags["confirm-public-replies"] === true ? { confirmPublicReplies: true } : {}),
        }),
      },
      compact,
      env,
      {
        accepts: (body) => (dryRun ? isImportPreview(body, sent) : isImportReceipt(body, sent)),
      },
    );
    if (!res.ok) {
      if (parts.length > 1 && !dryRun && res.status === 409 && alreadyImported(res.result)) {
        skippedParts++;
        continue;
      }
      if (receipts.length + skippedParts === 0) return res.result;
      const { error } = JSON.parse(res.result.stdout) as {
        error: { code: string; message: string };
      };
      return errorEnvelope(
        res.result.exitCode,
        error.code,
        `${error.message} (part ${receipts.length + skippedParts + 1} of ${parts.length}; ` +
          "the parts before it went through, and a rerun sends only the rest)",
        compact,
        { details: { parts: parts.length, parts_sent: receipts.length, file_id: part?.fileId } },
      );
    }
    receipts.push(res.body);
  }
  if (receipts.length === 0) {
    return fail(
      CLI_EXIT_CODES.CONFLICT,
      "command_conflict",
      `Every part of ${local.preview.file} was imported before; nothing was sent again`,
    );
  }
  return {
    exitCode: CLI_EXIT_CODES.OK,
    stdout: formatJson(
      {
        schema_version: CLI_SCHEMA_VERSION,
        dry_run: dryRun,
        file: local.preview.file,
        format,
        file_id: parts[0]!.part?.fileId ?? null,
        parts: parts.length,
        parts_skipped: skippedParts,
        counts: dryRun
          ? previewActionCounts(receipts.flatMap((r) => (r as { rows: { action: string }[] }).rows))
          : sumCounts(receipts.map((r) => (r as { counts: Record<string, number> }).counts)),
        receipts,
      },
      compact,
    ),
    stderr: "",
  };
}

type DoctorStatus = "pass" | "warn" | "fail";

interface DoctorCheckResult {
  readonly id: string;
  readonly status: DoctorStatus;
  readonly message: string;
  readonly hint: string | null;
}

interface DoctorContext {
  readonly env: CliEnv;
  readonly cwd: string;
  readonly fetchImpl: typeof fetch;
  readonly url: { readonly base: string } | { readonly error: string } | null;
}

type DoctorOutcome = Omit<DoctorCheckResult, "id"> | null;

interface DoctorCheck {
  readonly id: string;
  /** null skips the check, e.g. API probes without an API URL. */
  readonly run: (ctx: DoctorContext) => DoctorOutcome | Promise<DoctorOutcome>;
}

const MIN_NODE_VERSION = [24, 11] as const;

const pass = (message: string): DoctorOutcome => ({ status: "pass", message, hint: null });

/**
 * Probes one API path and checks its JSON body, so an HTML page or `{"ok":false}` behind a 200
 * fails. `env` is the credential source: empty for unauthenticated probes.
 */
async function doctorProbe(
  ctx: DoctorContext,
  path: string,
  env: CliEnv,
  accepts: (body: unknown) => boolean,
  hint: string,
): Promise<DoctorOutcome> {
  if (!ctx.url || !("base" in ctx.url)) return null;
  const res = await fetchJson(
    ctx.fetchImpl,
    `${ctx.url.base}${path}`,
    { method: "GET" },
    true,
    env,
    { accepts },
  );
  if (res.ok) return pass(`GET ${path} returned ${res.response.status}`);
  const { error } = JSON.parse(res.result.stdout) as { error: { code: string; message: string } };
  return { status: "fail", message: `GET ${path} failed: ${error.message} (${error.code})`, hint };
}

const ENV_FILES = [
  { id: "env_file", path: ".env", use: "compose and server settings" },
  { id: "env_api_file", path: ".env.api", use: "extra API settings such as the admin HMAC secret" },
  { id: "env_studio_file", path: "apps/admin/.env", use: "Studio sign-in" },
] as const;

const isOkTrue = (body: unknown) => isPlainObject(body) && body.ok === true;

/** The probes that need no credentials, in order, each with the body its route answers. */
const API_PROBES = [
  {
    id: "api_health",
    path: "/healthz",
    accepts: isOkTrue,
    hint: "Start the API and check that the URL points at it",
  },
  {
    id: "api_ready",
    path: "/readyz",
    accepts: isOkTrue,
    hint: "The API is up but not ready: check DATABASE_URL and that PostgreSQL is reachable",
  },
  {
    id: "api_openapi",
    path: "/v1/openapi.json",
    accepts: (body: unknown) =>
      isPlainObject(body) && typeof body.openapi === "string" && body.openapi.startsWith("3."),
    hint: "The URL should be the API itself, not Studio or a proxy page",
  },
  {
    id: "mcp_manifest",
    path: "/mcp/manifest",
    accepts: (body: unknown) =>
      isPlainObject(body) &&
      body.schema === "archway.mcp.v1" &&
      Array.isArray(body.tools) &&
      body.tools.length > 0,
    hint: "The URL should be the API itself, not Studio or a proxy page",
  },
] as const;

/** `GET /v1/admin/setup` answers the store's SetupStatus. */
const isSetupStatus = (body: unknown) =>
  isPlainObject(body) && typeof body.tenantId === "string" && isPlainObject(body.host);

const DOCTOR_CHECKS: readonly DoctorCheck[] = [
  {
    id: "node_version",
    run: () => {
      const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
      const [minMajor, minMinor] = MIN_NODE_VERSION;
      const wanted = `${minMajor}.${minMinor}`;
      return major > minMajor || (major === minMajor && minor >= minMinor)
        ? pass(`Node.js ${process.versions.node} (needs >= ${wanted})`)
        : {
            status: "fail",
            message: `Node.js ${process.versions.node} is older than ${wanted}`,
            hint: `Install Node.js ${wanted} or newer`,
          };
    },
  },
  ...ENV_FILES.map((file): DoctorCheck => ({
    id: file.id,
    run: (ctx) =>
      existsSync(join(ctx.cwd, file.path))
        ? pass(`${file.path} is present (${file.use})`)
        : {
            status: "warn",
            message: `${file.path} is missing (${file.use})`,
            hint: "Run pnpm init:env to write the local env files with fresh secrets",
          },
  })),
  {
    id: "api_url",
    run: ({ url }) => {
      if (url === null)
        return {
          status: "warn",
          message: "No API URL, so the API checks were skipped",
          hint: "Pass --url <url> or set REVIEWS_URL",
        };
      if ("error" in url)
        return {
          status: "fail",
          message: `The API URL is not usable: ${url.error}`,
          hint: "Use an https:// base URL, or http://127.0.0.1:<port> for a local server",
        };
      return pass(`API URL ${url.base}`);
    },
  },
  ...API_PROBES.map((probe): DoctorCheck => ({
    id: probe.id,
    run: (ctx) => doctorProbe(ctx, probe.path, {}, probe.accepts, probe.hint),
  })),
  {
    id: "admin_auth",
    run: async (ctx) => {
      if (!ctx.url || !("base" in ctx.url)) return null;
      const { env } = ctx;
      const mode = env.REVIEWS_ADMIN_TOKEN?.trim()
        ? "Bearer token (REVIEWS_ADMIN_TOKEN)"
        : env.REVIEWS_ADMIN_HMAC_SECRET?.trim() || env.REVIEWS_TENANT_ID?.trim()
          ? "HMAC signature (REVIEWS_ADMIN_HMAC_SECRET, REVIEWS_TENANT_ID)"
          : null;
      if (mode === null)
        return {
          status: "warn",
          message: "No admin credentials, so GET /v1/admin/setup was skipped",
          hint: "Set REVIEWS_ADMIN_TOKEN, or REVIEWS_ADMIN_HMAC_SECRET with REVIEWS_TENANT_ID",
        };
      const outcome = await doctorProbe(
        ctx,
        "/v1/admin/setup",
        env,
        isSetupStatus,
        `Check the ${mode} credentials match this server`,
      );
      return outcome?.status === "pass" ? pass(`${outcome.message} with ${mode}`) : outcome;
    },
  },
];

async function runDoctor(
  flags: Readonly<Record<string, string | boolean>>,
  compact: boolean,
  env: CliEnv,
  fetchImpl: typeof fetch,
  cwd: string,
): Promise<CliResult> {
  let url: DoctorContext["url"];
  try {
    const base = remoteBaseUrl(flags, env);
    url = base ? { base } : null;
  } catch (error) {
    url = { error: error instanceof Error ? error.message : "Invalid API base URL" };
  }
  const ctx: DoctorContext = { env, cwd, fetchImpl, url };
  const checks: DoctorCheckResult[] = [];
  for (const check of DOCTOR_CHECKS) {
    const outcome = await check.run(ctx);
    if (outcome) checks.push({ id: check.id, ...outcome });
  }
  const ok = checks.every((check) => check.status !== "fail");
  const exitCode = ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.VALIDATION_OR_AUDIT;
  if (flags.json === true) {
    return {
      exitCode,
      stdout: formatJson({ schema_version: CLI_SCHEMA_VERSION, ok, checks }, compact),
      stderr: "",
    };
  }
  const idWidth = Math.max(...checks.map((check) => check.id.length));
  const lines = checks.flatMap((check) => [
    `${check.status.padEnd(4)}  ${check.id.padEnd(idWidth)}  ${check.message}`,
    ...(check.hint ? [`${" ".repeat(idWidth + 6)}  hint: ${check.hint}`] : []),
  ]);
  const count = (status: DoctorStatus) => checks.filter((check) => check.status === status).length;
  lines.push("", `${count("pass")} pass, ${count("warn")} warn, ${count("fail")} fail`);
  return { exitCode, stdout: `${lines.join("\n")}\n`, stderr: "" };
}

function usageText(): string {
  return (
    [
      `archway-reviews v${CLI_VERSION} (${REVIEWS_CONFIG_SCHEMA_ID})`,
      "",
      "Usage:",
      "  archway-reviews --version [--json] [--compact]",
      "  archway-reviews config schema [--out <schema.json>] [--json] [--compact]",
      "  archway-reviews config export [--url <url> | --current <state.json>] [--out <config.json>] [--json] [--compact]",
      "  archway-reviews config validate <config.json> [--overlay <overlay.json>] [--json] [--compact]",
      "  archway-reviews config diff <desired.json> [--current <state.json> | --url <url>] [--overlay <overlay.json>] [--prune] [--json] [--compact]",
      "  archway-reviews config drift <desired.json> [--current <state.json> | --url <url>] [--overlay <overlay.json>] [--prune] [--json] [--compact]",
      "  archway-reviews config apply <desired.json> [--current <state.json> | --url <url>] [--overlay <overlay.json>] [--prune] [--authorize-destructive] [--dry-run] [--confirm --expected-revision <rev> --plan-hash <hash>] [--idempotency-key <key>] [--json] [--compact]",
      "  archway-reviews permissions audit <permissions.json|pack-dir> [--mcp <mcp.json>] [--manifest <archway.manifest.json>] [--json] [--compact]",
      "  archway-reviews pack verify <dir> [--json] [--compact]",
      "  archway-reviews tenant create --host <commerce|shopify> --shop <shopKey> [--name <displayName>] [--seed-demo] [--json] [--compact]",
      `  archway-reviews migrate preview <export.csv> [--format <${PREVIEW_FORMAT_NAMES.join("|")}>] [--json] [--compact]`,
      "  archway-reviews migrate import <export.csv> [--url <url>] [--format <fmt>] [--dry-run] [--confirm-public-replies] [--json] [--compact]",
      "  archway-reviews doctor [--url <url>] [--json] [--compact]",
      "  archway-reviews mcp",
      "",
      "Environment:",
      "  REVIEWS_URL                 API base URL (or --url)",
      "  REVIEWS_ADMIN_TOKEN         Bearer token; used when set",
      "  REVIEWS_ADMIN_HMAC_SECRET   Standalone HMAC admin secret (needs REVIEWS_TENANT_ID; used when no Bearer token)",
      "  REVIEWS_TENANT_ID           Tenant UUID for HMAC admin mode",
      "  REVIEWS_ADMIN_ACTOR_KIND    `mcp` only: agent (default) or person; CLI commands always sign as a person",
      "  REVIEWS_ADMIN_ROLE          HMAC person role: lead (default for CLI commands) or moderator;",
      "                              `mcp` acts as a person only with ACTOR_KIND=person and this set",
      "  REVIEWS_ADMIN_ACTOR_ID      HMAC actor id (default: cli-operator, or mcp-agent for `mcp`)",
      "  DATABASE_URL, KEYRING_JSON, KEYRING_PRIMARY_KEY_ID and the other server settings",
      "                              are read by `tenant create`, which writes to the database directly",
      "",
      "Examples:",
      "  archway-reviews config validate agent-pack/reviews/config.example.json --overlay agent-pack/reviews/overlays/staging.example.json --json",
      "  archway-reviews config drift config.json --url https://reviews.example --json",
      "  archway-reviews config apply config.json --url https://reviews.example --dry-run --json",
      "  archway-reviews pack verify agent-pack --json",
      "  archway-reviews migrate preview examples/sample-yotpo.csv",
      "  archway-reviews migrate import examples/sample-yotpo.csv --url https://reviews.example --dry-run",
      "  archway-reviews doctor --url https://reviews.example",
      "",
      "Live `config apply --url` sends Idempotency-Key cli-plan-<first 32 hex of --plan-hash> unless",
      "--idempotency-key is given, so retrying the same plan never applies it twice. With --current",
      "the apply edits the local file in place and no key is used.",
      "",
      "`migrate import` sends a file over 2,000 rows or 4 MiB in parts, each with the header row, cut",
      "where Studio cuts it. The server knows each file or part by its content and refuses one it",
      "already imported, so a rerun sends only what is new and exits 5 when nothing was. Each request",
      "also sends Idempotency-Key cli-import-<first 32 hex of sha256(format, part)>.",
      "`mcp` runs offline with the 4 config tools; with REVIEWS_URL it lists the tools the API lists and",
      "forwards every call to POST /v1/mcp, signed as an agent by default.",
      "",
      "Exit codes: 0=ok/in-sync, 1=validation/audit fail, 2=drift/usage, 3=auth, 4=not-found, 5=conflict, 7=upstream",
    ].join("\n") + "\n"
  );
}

/** Default Idempotency-Key for a live `config apply --url`: stable for one reviewed plan. */
export function planIdempotencyKey(planHash: string): string {
  return `cli-plan-${planHash.replace(/^sha256:/, "").slice(0, 32)}`;
}

/** Idempotency-Key for `migrate import`: stable for one file imported as one format. */
export function importIdempotencyKey(format: string, csvText: string): string {
  const digest = createHash("sha256").update(`${format}\n`).update(csvText).digest("hex");
  return `cli-import-${digest.slice(0, 32)}`;
}

export async function runReviewsCli(
  argv: readonly string[],
  options: CliRuntimeOptions = {},
): Promise<CliResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  // Initialize dryRun BEFORE flag/argument parsing so dry-run errors never write to ARCHWAY_CLI_LOG_PATH.
  let dryRun = detectInitialDryRun(argv);
  let mutated = false;

  const parsed = parseArgs(argv);
  const compact = parsed.flags.compact === true;
  const commandLabel = canonicalCommandLabel(parsed);

  const finish = (result: CliResult): CliResult => {
    const extraStderr = emitInvocationLog(env, {
      command: commandLabel,
      exitCode: result.exitCode,
      durationMs: Math.max(0, Date.now() - startedAt),
      mutated,
      dryRun,
    });
    return extraStderr ? { ...result, stderr: `${result.stderr}${extraStderr}` } : result;
  };

  if (parsed.error) {
    return finish(
      errorEnvelope(
        CLI_EXIT_CODES.DRIFT_OR_USAGE,
        parsed.errorCode ?? "INVALID_ARGUMENTS",
        parsed.error,
        compact,
      ),
    );
  }

  if (parsed.flags.version) {
    return finish({
      exitCode: CLI_EXIT_CODES.OK,
      stdout: formatJson(
        {
          schema_version: CLI_SCHEMA_VERSION,
          name: "archway-reviews",
          version: CLI_VERSION,
          config_schema: REVIEWS_CONFIG_SCHEMA_ID,
        },
        compact,
      ),
      stderr: "",
    });
  }

  if (parsed.flags.help || parsed.positionals.length === 0) {
    return finish({ exitCode: CLI_EXIT_CODES.OK, stdout: usageText(), stderr: "" });
  }

  const [cmd, sub, arg1] = parsed.positionals;
  if (cmd === "config") {
    try {
      remoteBaseUrl(parsed.flags, env);
    } catch (error) {
      return finish(
        errorEnvelope(
          CLI_EXIT_CODES.DRIFT_OR_USAGE,
          "INVALID_ARGUMENTS",
          error instanceof Error ? error.message : "Invalid API base URL",
          compact,
        ),
      );
    }
  }

  if (cmd === "tenant" && sub === "create") {
    const host = stringFlag(parsed.flags, "host");
    const shop = stringFlag(parsed.flags, "shop");
    const name = stringFlag(parsed.flags, "name");
    if ((host !== "commerce" && host !== "shopify") || !shop || shop.trim() !== shop) {
      return finish(
        errorEnvelope(
          CLI_EXIT_CODES.DRIFT_OR_USAGE,
          "INVALID_ARGUMENTS",
          "Usage: archway-reviews tenant create --host <commerce|shopify> --shop <shopKey> [--name <displayName>] [--seed-demo] [--json]",
          compact,
        ),
      );
    }
    try {
      const { createStandaloneTenant, formatTenantCreate } = await import("./tenant-create.ts");
      const result = await createStandaloneTenant(env as NodeJS.ProcessEnv, {
        host,
        shopKey: shop,
        ...(name !== undefined ? { name } : {}),
        seedDemo: parsed.flags["seed-demo"] === true,
      });
      mutated = true;
      return finish({
        exitCode: CLI_EXIT_CODES.OK,
        stdout:
          parsed.flags.json === true ? formatJson(result, compact) : formatTenantCreate(result),
        stderr: "",
      });
    } catch (error) {
      return finish(
        errorEnvelope(
          CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
          "TENANT_CREATE_FAILED",
          error instanceof Error ? error.message : "Could not create the tenant",
          compact,
        ),
      );
    }
  }

  if (cmd === "migrate" && sub === "preview") {
    return finish(await migratePreview(arg1, parsed.flags, compact));
  }

  if (cmd === "migrate" && sub === "import") {
    const result = await migrateImport(arg1, parsed.flags, compact, env, fetchImpl);
    mutated = result.exitCode === CLI_EXIT_CODES.OK && !dryRun;
    return finish(result);
  }

  if (cmd === "doctor") {
    return finish(
      await runDoctor(parsed.flags, compact, env, fetchImpl, options.cwd ?? process.cwd()),
    );
  }

  if (cmd === "permissions" && sub === "audit") {
    if (!arg1) {
      return finish(
        errorEnvelope(
          CLI_EXIT_CODES.DRIFT_OR_USAGE,
          "INVALID_ARGUMENTS",
          "Usage: archway-reviews permissions audit <permissions.json|dir> [--mcp <mcp.json>] [--manifest <archway.manifest.json>]",
          compact,
        ),
      );
    }
    const mcpPath = stringFlag(parsed.flags, "mcp");
    const manifestPath = stringFlag(parsed.flags, "manifest");
    const audit = auditReviewsPermissions(arg1, {
      ...(mcpPath !== undefined ? { mcpPath } : {}),
      ...(manifestPath !== undefined ? { manifestPath } : {}),
    });
    return finish({
      exitCode: audit.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
      stdout: formatJson(audit, compact),
      stderr: "",
    });
  }

  if (cmd === "pack" && sub === "verify") {
    if (!arg1) {
      return finish(
        errorEnvelope(
          CLI_EXIT_CODES.DRIFT_OR_USAGE,
          "INVALID_ARGUMENTS",
          "Usage: archway-reviews pack verify <dir>",
          compact,
        ),
      );
    }
    const result = verifyReviewsAgentPack(arg1);
    return finish({
      exitCode: result.ok ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
      stdout: formatJson(result, compact),
      stderr: "",
    });
  }

  if (cmd === "config") {
    if (sub === "schema") {
      const schema = getReviewsConfigJsonSchema();
      const outPath = stringFlag(parsed.flags, "out");
      if (outPath !== undefined) {
        try {
          writeAtomicJson(outPath, schema, compact);
        } catch (error) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "WRITE_REFUSED",
              error instanceof Error ? error.message : "Failed to write output file",
              compact,
            ),
          );
        }
      }
      return finish({
        exitCode: CLI_EXIT_CODES.OK,
        stdout: formatJson(schema, compact),
        stderr: "",
      });
    }

    if (sub === "export") {
      const baseUrl = remoteBaseUrl(parsed.flags, env);
      const currentPath = stringFlag(parsed.flags, "current");
      const outPath = stringFlag(parsed.flags, "out");
      if (baseUrl && currentPath === undefined) {
        const res = await fetchJson(
          fetchImpl,
          `${baseUrl}/v1/config/export`,
          { method: "GET" },
          compact,
          env,
        );
        if (!res.ok) return finish(res.result);
        if (outPath !== undefined) {
          try {
            const payload =
              isPlainObject(res.body) && "config" in res.body ? res.body.config : res.body;
            writeAtomicJson(outPath, payload, compact);
          } catch (error) {
            return finish(
              errorEnvelope(
                CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
                "WRITE_REFUSED",
                error instanceof Error ? error.message : "Failed to write output file",
                compact,
              ),
            );
          }
        }
        return finish({
          exitCode: CLI_EXIT_CODES.OK,
          stdout: formatJson(res.body, compact),
          stderr: "",
        });
      }
      try {
        const doc = readLocalState(currentPath);
        const exported = {
          revision: revisionForConfigDocument(doc),
          content_sha256: doc.content_sha256,
          config: doc,
        };
        if (outPath !== undefined) {
          writeAtomicJson(outPath, doc, compact);
        }
        return finish({
          exitCode: CLI_EXIT_CODES.OK,
          stdout: formatJson(exported, compact),
          stderr: "",
        });
      } catch (error) {
        if (error instanceof LocalFileNotFoundError) {
          return finish(
            errorEnvelope(CLI_EXIT_CODES.NOT_FOUND, "FILE_NOT_FOUND", error.message, compact),
          );
        }
        if (error instanceof UnsafeFileTargetError) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "WRITE_REFUSED",
              error.message,
              compact,
            ),
          );
        }
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
            "CONFIG_INVALID",
            error instanceof Error ? error.message : "Failed to read local config",
            compact,
          ),
        );
      }
    }

    if (sub === "validate") {
      if (!arg1) {
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.DRIFT_OR_USAGE,
            "INVALID_ARGUMENTS",
            "Usage: archway-reviews config validate <config.json> [--overlay <overlay.json>]",
            compact,
          ),
        );
      }
      const docRead = readJsonFile(arg1, compact);
      if (!docRead.ok) return finish(docRead.result);

      let overlay: Record<string, unknown> | null = null;
      const overlayPath = stringFlag(parsed.flags, "overlay");
      if (overlayPath !== undefined) {
        const ovRead = readJsonFile(overlayPath, compact);
        if (!ovRead.ok) return finish(ovRead.result);
        if (!isPlainObject(ovRead.value)) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "INVALID_OVERLAY",
              "Overlay file must contain a JSON object",
              compact,
            ),
          );
        }
        overlay = ovRead.value;
      }

      const checked = validateReviewsConfigV1(docRead.value, { overlay });
      return finish({
        exitCode: checked.valid ? CLI_EXIT_CODES.OK : CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
        stdout: formatJson(checked, compact),
        stderr: "",
      });
    }

    if (sub === "diff" || sub === "drift") {
      if (!arg1) {
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.DRIFT_OR_USAGE,
            "INVALID_ARGUMENTS",
            `Usage: archway-reviews config ${sub} <desired.json> [--current <state.json> | --url <url>] [--overlay <overlay.json>] [--prune]`,
            compact,
          ),
        );
      }
      const docRead = readJsonFile(arg1, compact);
      if (!docRead.ok) return finish(docRead.result);

      let overlay: Record<string, unknown> | null = null;
      const overlayPath = stringFlag(parsed.flags, "overlay");
      if (overlayPath !== undefined) {
        const ovRead = readJsonFile(overlayPath, compact);
        if (!ovRead.ok) return finish(ovRead.result);
        if (!isPlainObject(ovRead.value)) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "INVALID_OVERLAY",
              "Overlay file must contain a JSON object",
              compact,
            ),
          );
        }
        overlay = ovRead.value;
      }

      const prune = parsed.flags.prune === true;
      const baseUrl = remoteBaseUrl(parsed.flags, env);
      const currentPath = stringFlag(parsed.flags, "current");

      if (baseUrl && currentPath === undefined) {
        const res = await fetchJson(
          fetchImpl,
          `${baseUrl}/v1/config/diff`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({
              config: docRead.value,
              ...(overlay ? { overlay } : {}),
              prune,
            }),
          },
          compact,
          env,
        );
        if (!res.ok) return finish(res.result);
        const hasChanges = isPlainObject(res.body) && res.body.has_changes === true;
        return finish({
          exitCode: hasChanges ? CLI_EXIT_CODES.DRIFT_OR_USAGE : CLI_EXIT_CODES.OK,
          stdout: formatJson(res.body, compact),
          stderr: "",
        });
      }

      try {
        const current = readLocalState(currentPath);
        const plan = diffReviewsConfigV1(current, docRead.value, { overlay, prune });
        return finish({
          exitCode: plan.has_changes ? CLI_EXIT_CODES.DRIFT_OR_USAGE : CLI_EXIT_CODES.OK,
          stdout: formatJson(plan, compact),
          stderr: "",
        });
      } catch (error) {
        if (error instanceof LocalFileNotFoundError) {
          return finish(
            errorEnvelope(CLI_EXIT_CODES.NOT_FOUND, "FILE_NOT_FOUND", error.message, compact),
          );
        }
        const code =
          error instanceof ReviewError && error.code === "profile_contains_secret"
            ? "RAW_SECRET_FORBIDDEN"
            : "CONFIG_INVALID";
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
            code,
            error instanceof Error ? error.message : "Diff failed",
            compact,
            error instanceof ReviewError ? { details: error.detail } : {},
          ),
        );
      }
    }

    if (sub === "apply") {
      const confirm = parsed.flags.confirm === true;
      const explicitDryRun = parsed.flags["dry-run"] === true;
      dryRun = explicitDryRun || !confirm;

      if (!arg1) {
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.DRIFT_OR_USAGE,
            "INVALID_ARGUMENTS",
            "Usage: archway-reviews config apply <desired.json> [--current <state.json> | --url <url>] [--confirm --expected-revision <rev> --plan-hash <hash>]",
            compact,
          ),
        );
      }

      const prune = parsed.flags.prune === true;
      const authorizeDestructive = parsed.flags["authorize-destructive"] === true;

      let expectedRevision: string | undefined;
      if (Object.hasOwn(parsed.flags, "expected-revision")) {
        const revCheck = parseExpectedRevisionValue(parsed.flags["expected-revision"]);
        if (!revCheck.ok) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.DRIFT_OR_USAGE,
              "INVALID_PRECONDITION",
              revCheck.message,
              compact,
            ),
          );
        }
        expectedRevision = revCheck.value;
      }

      let planHash: string | undefined;
      if (Object.hasOwn(parsed.flags, "plan-hash")) {
        const hashCheck = parsePlanHashValue(parsed.flags["plan-hash"]);
        if (!hashCheck.ok) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.DRIFT_OR_USAGE,
              "INVALID_PRECONDITION",
              hashCheck.message,
              compact,
            ),
          );
        }
        planHash = hashCheck.value;
      }

      let idempotencyKey: string | undefined;
      if (Object.hasOwn(parsed.flags, "idempotency-key")) {
        const idemCheck = parseIdempotencyKeyValue(parsed.flags["idempotency-key"]);
        if (!idemCheck.ok) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.DRIFT_OR_USAGE,
              "INVALID_PRECONDITION",
              idemCheck.message,
              compact,
            ),
          );
        }
        idempotencyKey = idemCheck.value;
      }

      if (!dryRun && (planHash === undefined || expectedRevision === undefined)) {
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.DRIFT_OR_USAGE,
            "APPROVAL_REQUIRED",
            "Live apply with --confirm requires both --plan-hash and --expected-revision from config diff",
            compact,
          ),
        );
      }

      const docRead = readJsonFile(arg1, compact);
      if (!docRead.ok) return finish(docRead.result);

      let overlay: Record<string, unknown> | null = null;
      const overlayPath = stringFlag(parsed.flags, "overlay");
      if (overlayPath !== undefined) {
        const ovRead = readJsonFile(overlayPath, compact);
        if (!ovRead.ok) return finish(ovRead.result);
        if (!isPlainObject(ovRead.value)) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "INVALID_OVERLAY",
              "Overlay file must contain a JSON object",
              compact,
            ),
          );
        }
        overlay = ovRead.value;
      }

      const baseUrl = remoteBaseUrl(parsed.flags, env);
      const currentPath = stringFlag(parsed.flags, "current");

      if (baseUrl && currentPath === undefined) {
        // A retried live apply of the same reviewed plan replays the server's stored receipt
        // instead of applying twice. --idempotency-key overrides the derived key.
        const derivedKey =
          !dryRun && idempotencyKey === undefined && planHash !== undefined
            ? planIdempotencyKey(planHash)
            : undefined;
        idempotencyKey ??= derivedKey;
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (expectedRevision !== undefined) headers["if-match"] = `"${expectedRevision}"`;
        if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
        const res = await fetchJson(
          fetchImpl,
          `${baseUrl}/v1/config/apply`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              config: docRead.value,
              ...(overlay ? { overlay } : {}),
              dry_run: dryRun,
              prune,
              ...(authorizeDestructive ? { authorize_destructive: true } : {}),
              ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
              ...(planHash !== undefined ? { plan_hash: planHash } : {}),
              ...(idempotencyKey !== undefined ? { idempotency_key: idempotencyKey } : {}),
            }),
          },
          compact,
          env,
        );
        if (!res.ok) return finish(res.result);
        mutated = !dryRun && isPlainObject(res.body) && res.body.applied === true;
        const replayedDerivedKey =
          derivedKey !== undefined &&
          isPlainObject(res.body) &&
          res.body.idempotent_replay === true;
        return finish({
          exitCode: CLI_EXIT_CODES.OK,
          stdout: formatJson(res.body, compact),
          // Receipts are kept forever, so re-applying the same plan after a rollback replays too.
          stderr: replayedDerivedKey
            ? `This plan was already applied with idempotency key ${derivedKey}; the stored ` +
              "result was returned and nothing changed. To apply it again, pass a new " +
              "--idempotency-key.\n"
            : "",
        });
      }

      if (!dryRun && currentPath === undefined) {
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.DRIFT_OR_USAGE,
            "TARGET_REQUIRED",
            "Live apply requires either --url / REVIEWS_URL or --current <state.json>",
            compact,
          ),
        );
      }

      try {
        const current = readLocalState(currentPath);
        const plan = diffReviewsConfigV1(current, docRead.value, { overlay, prune });
        if (expectedRevision !== undefined && expectedRevision !== plan.base_revision) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.CONFLICT,
              "REVISION_CONFLICT",
              `Expected revision ${expectedRevision} does not match current revision ${plan.base_revision}`,
              compact,
            ),
          );
        }
        if (planHash !== undefined && planHash !== plan.plan_hash) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.CONFLICT,
              "PLAN_HASH_CONFLICT",
              `Expected plan_hash ${planHash} does not match computed ${plan.plan_hash}`,
              compact,
            ),
          );
        }
        if (dryRun) {
          return finish({
            exitCode: CLI_EXIT_CODES.OK,
            stdout: formatJson(
              {
                schema: REVIEWS_CONFIG_SCHEMA_ID,
                schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
                adapted_from: plan.adapted_from,
                dry_run: true,
                applied: false,
                idempotent_replay: false,
                revision: plan.base_revision,
                before_revision: plan.base_revision,
                after_revision: plan.desired_revision,
                content_sha256: current.content_sha256,
                plan,
                config: current,
                rollback_snapshot: current,
              },
              compact,
            ),
            stderr: "",
          });
        }
        if (plan.summary.delete > 0 && !authorizeDestructive) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.AUTH,
              "DESTRUCTIVE_NOT_AUTHORIZED",
              "Destructive config apply requires --authorize-destructive confirmation.",
              compact,
            ),
          );
        }
        const nextDoc = plan.effective_desired;
        if (currentPath !== undefined && plan.has_changes) {
          writeAtomicJson(currentPath, nextDoc, false);
        }
        mutated = plan.has_changes;
        const afterRevision = revisionForConfigDocument(nextDoc);
        return finish({
          exitCode: CLI_EXIT_CODES.OK,
          stdout: formatJson(
            {
              schema: REVIEWS_CONFIG_SCHEMA_ID,
              schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
              adapted_from: plan.adapted_from,
              dry_run: false,
              applied: plan.has_changes,
              idempotent_replay: false,
              revision: afterRevision,
              before_revision: plan.base_revision,
              after_revision: afterRevision,
              content_sha256: nextDoc.content_sha256,
              plan,
              config: nextDoc,
              rollback_snapshot: current,
            },
            compact,
          ),
          stderr: "",
        });
      } catch (error) {
        if (error instanceof LocalFileNotFoundError) {
          return finish(
            errorEnvelope(CLI_EXIT_CODES.NOT_FOUND, "FILE_NOT_FOUND", error.message, compact),
          );
        }
        if (error instanceof UnsafeFileTargetError) {
          return finish(
            errorEnvelope(
              CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
              "WRITE_REFUSED",
              error.message,
              compact,
            ),
          );
        }
        return finish(
          errorEnvelope(
            CLI_EXIT_CODES.VALIDATION_OR_AUDIT,
            "CONFIG_INVALID",
            error instanceof Error ? error.message : "Apply failed",
            compact,
          ),
        );
      }
    }
  }

  return finish(
    errorEnvelope(
      CLI_EXIT_CODES.DRIFT_OR_USAGE,
      "UNKNOWN_COMMAND",
      "Unknown command. Run archway-reviews --help for supported commands.",
      compact,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Stdio JSON-RPC 2.0 MCP server. Without REVIEWS_URL it is offline: the 4 config tools run against
// REVIEWS_CONFIG_FILE, next to the config schema resource. With REVIEWS_URL, tools/list and every
// tools/call go to POST ${REVIEWS_URL}/v1/mcp, so the agent sees exactly the tools that server
// enables and its checks. Requests carry the CLI's admin auth: REVIEWS_ADMIN_TOKEN Bearer, else a
// per-request HMAC signature for an agent (see hmacIdentity).
// ---------------------------------------------------------------------------------------------

const STDIO_CONFIG_TOOLS = REVIEWS_MCP_TOOLS.filter((tool) =>
  tool.name.startsWith("reviews_config_"),
);

/** One tools/list entry, annotated the way src/api/mcp.ts annotates it. */
function stdioToolListing(tool: McpToolDefinition) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.readOnly,
      destructiveHint: !tool.readOnly,
      personOnly: tool.personOnly,
      approvalRequired: !tool.readOnly,
    },
  };
}

export interface StdioMcpResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

function isValidRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function mcpToolResult(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

interface RemoteMcp {
  readonly fetchImpl: typeof fetch;
  readonly baseUrl: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const JSON_SCHEMA_TYPES: ReadonlySet<unknown> = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

/** How deep a remote tool's schema may nest. The shipped tools nest 5 deep. */
const MAX_JSON_SCHEMA_DEPTH = 12;
/** How many schemas one remote tool's schema may hold in all, so a wide one cannot stall the CLI. */
const MAX_JSON_SCHEMA_NODES = 1000;

/** A list with no repeats whose every item passes `item`. */
const isUniqueList = (value: unknown, item: (entry: unknown) => boolean): value is unknown[] =>
  Array.isArray(value) && value.every(item) && new Set(value).size === value.length;

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isString = (value: unknown): value is string => typeof value === "string";
/** Property names: a list of non-blank strings with no repeats. */
const isNameList = (value: unknown) => isUniqueList(value, isNonBlankString);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function compiles(pattern: string, flags: string): boolean {
  try {
    return new RegExp(pattern, flags) instanceof RegExp;
  } catch {
    return false;
  }
}

/** An ECMA-262 regular expression, the dialect JSON Schema names for `pattern`. */
const isRegExpSource = (value: unknown): value is string =>
  typeof value === "string" && (compiles(value, "u") || compiles(value, ""));

/** Lower and upper bounds that must not cross when a schema gives both. */
const JSON_SCHEMA_BOUNDS = [
  ["minLength", "maxLength"],
  ["minItems", "maxItems"],
  ["minProperties", "maxProperties"],
  ["minContains", "maxContains"],
  ["minimum", "maximum"],
] as const;

/** The JSON Schema dialects a remote `inputSchema` may name in `$schema`. */
type JsonSchemaDialect = "2020-12" | "2019-09" | "draft-07";

interface JsonSchemaDialectRules {
  /** The meta-schema URI, with or without an empty fragment, over http or https. */
  readonly uri: RegExp;
  /** Whether `items` may list one schema per position, as Draft 2020-12 `prefixItems` does. */
  readonly tupleItems: boolean;
  /** The plain names `$anchor` and `$dynamicAnchor` may take, in a dialect that has them. */
  readonly anchor?: RegExp;
  /** Keywords of another dialect, refused so a schema means one thing to every reader. */
  readonly foreign: ReadonlySet<string>;
}

const JSON_SCHEMA_DIALECTS: Readonly<Record<JsonSchemaDialect, JsonSchemaDialectRules>> = {
  "2020-12": {
    uri: /^https?:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/,
    tupleItems: false,
    anchor: /^[A-Za-z_][A-Za-z0-9._-]*$/,
    foreign: new Set(["additionalItems", "dependencies"]),
  },
  "2019-09": {
    uri: /^https?:\/\/json-schema\.org\/draft\/2019-09\/schema#?$/,
    tupleItems: true,
    anchor: /^[A-Za-z][A-Za-z0-9._:-]*$/,
    foreign: new Set(["prefixItems", "$dynamicRef", "$dynamicAnchor"]),
  },
  "draft-07": {
    uri: /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/,
    tupleItems: true,
    foreign: new Set([
      "prefixItems",
      "$defs",
      "dependentSchemas",
      "dependentRequired",
      "unevaluatedItems",
      "unevaluatedProperties",
      "$anchor",
      "$dynamicRef",
      "$dynamicAnchor",
      "minContains",
      "maxContains",
      "$vocabulary",
      "$recursiveRef",
      "$recursiveAnchor",
    ]),
  },
};

/** The dialect a `$schema` value names, or undefined for one this does not support. */
const jsonSchemaDialect = (uri: unknown): JsonSchemaDialect | undefined =>
  typeof uri === "string"
    ? (Object.keys(JSON_SCHEMA_DIALECTS) as JsonSchemaDialect[]).find((dialect) =>
        JSON_SCHEMA_DIALECTS[dialect].uri.test(uri),
      )
    : undefined;

/** A URI reference for `$id`, `$ref` and `$dynamicRef`: not empty and no whitespace. */
const isUriReference = (value: unknown) =>
  typeof value === "string" && value.length > 0 && !/\s/.test(value);

/**
 * Whether a JSON Schema is well formed under the dialect its `$schema` names, checked through
 * every nested schema. Without `$schema` it is Draft 2020-12, the dialect MCP uses. A `$schema`
 * naming anything but these three fails, at the root or nested, and a nested one sets the dialect
 * for its own subschemas:
 * - Draft 2020-12 (`https://json-schema.org/draft/2020-12/schema`): `items` is one schema and
 *   tuples use `prefixItems`; `additionalItems` and `dependencies` fail; `$anchor` and
 *   `$dynamicAnchor` match `^[A-Za-z_][A-Za-z0-9._-]*$`.
 * - Draft 2019-09 (`https://json-schema.org/draft/2019-09/schema`): `items` is a schema or a
 *   list, with `additionalItems`; `prefixItems`, `$dynamicRef` and `$dynamicAnchor` fail;
 *   `$anchor` matches `^[A-Za-z][A-Za-z0-9._:-]*$`.
 * - Draft-07 (`http://json-schema.org/draft-07/schema#`): `items` is a schema or a list, with
 *   `additionalItems`, `definitions` and `dependencies`; the keywords 2019-09 and 2020-12 added
 *   (`prefixItems`, `$defs`, `dependentSchemas`, `dependentRequired`, `unevaluatedItems`,
 *   `unevaluatedProperties`, `$anchor`, `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`,
 *   `$recursiveAnchor`, `minContains`, `maxContains`, `$vocabulary`) fail.
 *
 * In every dialect each subschema keyword holds a schema or a boolean (or a non-empty list or a
 * map of them), `$id`, `$ref` and `$dynamicRef` are non-empty and hold no whitespace,
 * `patternProperties` keys and `pattern` compile as regular expressions, counts are whole numbers
 * of zero or more, numeric bounds are finite, `multipleOf` is above zero, paired bounds do not
 * cross, and names, strings and flags have their types. Beyond crossed bounds it does not ask
 * whether any value satisfies the schema, and it does not resolve `$ref` or check `format` names.
 * Draft-04's boolean `exclusiveMinimum` and `exclusiveMaximum` fail. A keyword no dialect here
 * knows passes, as JSON Schema ignores it, and its contents are not read. Schemas may nest
 * `MAX_JSON_SCHEMA_DEPTH` deep and hold `MAX_JSON_SCHEMA_NODES` object schemas in all.
 */
function isValidJsonSchema(root: unknown): boolean {
  let nodes = 0;
  const isSchema = (node: unknown, depth: number, outer: JsonSchemaDialect): boolean => {
    if (isBoolean(node)) return true;
    if (depth > MAX_JSON_SCHEMA_DEPTH || !isPlainObject(node)) return false;
    if (++nodes > MAX_JSON_SCHEMA_NODES) return false;
    const dialect = node.$schema === undefined ? outer : jsonSchemaDialect(node.$schema);
    if (!dialect) return false;
    const rules = JSON_SCHEMA_DIALECTS[dialect];
    if (Object.keys(node).some((keyword) => rules.foreign.has(keyword))) return false;
    const schema = (value: unknown) => isSchema(value, depth + 1, dialect);
    const schemaList = (value: unknown) =>
      Array.isArray(value) && value.length > 0 && value.every(schema);
    const schemaMap = (value: unknown) =>
      isPlainObject(value) && Object.values(value).every(schema);
    const anchor = (value: unknown) =>
      typeof value === "string" && rules.anchor?.test(value) === true;
    // Pairs, not an object literal: an object with a `then` key is a thenable.
    const keywords: readonly (readonly [string, (value: unknown) => boolean])[] = [
      [
        "type",
        (value) =>
          JSON_SCHEMA_TYPES.has(value) ||
          (isUniqueList(value, (type) => JSON_SCHEMA_TYPES.has(type)) && value.length > 0),
      ],
      ["enum", (value) => Array.isArray(value) && value.length > 0],
      ["required", isNameList],
      [
        "dependentRequired",
        (value) => isPlainObject(value) && Object.values(value).every(isNameList),
      ],
      [
        "dependencies",
        (value) =>
          isPlainObject(value) &&
          Object.values(value).every((dep) => schema(dep) || isNameList(dep)),
      ],
      ["properties", schemaMap],
      [
        "patternProperties",
        (value) => schemaMap(value) && Object.keys(value as object).every(isRegExpSource),
      ],
      ["$defs", schemaMap],
      ["definitions", schemaMap],
      ["dependentSchemas", schemaMap],
      ["allOf", schemaList],
      ["anyOf", schemaList],
      ["oneOf", schemaList],
      ["prefixItems", schemaList],
      ["items", rules.tupleItems ? (value) => schema(value) || schemaList(value) : schema],
      ...(
        [
          "additionalItems",
          "additionalProperties",
          "unevaluatedItems",
          "unevaluatedProperties",
          "contains",
          "propertyNames",
          "not",
          "if",
          "then",
          "else",
          "contentSchema",
        ] as const
      ).map((keyword) => [keyword, schema] as const),
      ...(
        [
          "minLength",
          "maxLength",
          "minItems",
          "maxItems",
          "minProperties",
          "maxProperties",
          "minContains",
          "maxContains",
        ] as const
      ).map((keyword) => [keyword, isCount] as const),
      ...(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const).map(
        (keyword) => [keyword, isFiniteNumber] as const,
      ),
      ["multipleOf", (value) => isFiniteNumber(value) && value > 0],
      ["pattern", isRegExpSource],
      ["$id", isUriReference],
      ["$ref", isUriReference],
      ["$dynamicRef", isUriReference],
      ["$anchor", anchor],
      ["$dynamicAnchor", anchor],
      ["format", isNonBlankString],
      ...(["$comment", "title", "description", "contentEncoding", "contentMediaType"] as const).map(
        (keyword) => [keyword, isString] as const,
      ),
      ...(["uniqueItems", "readOnly", "writeOnly", "deprecated"] as const).map(
        (keyword) => [keyword, isBoolean] as const,
      ),
      ["examples", Array.isArray],
      ["$vocabulary", (value) => isPlainObject(value) && Object.values(value).every(isBoolean)],
    ];
    return (
      keywords.every(([keyword, valid]) => node[keyword] === undefined || valid(node[keyword])) &&
      JSON_SCHEMA_BOUNDS.every(
        ([low, high]) =>
          node[low] === undefined ||
          node[high] === undefined ||
          (node[low] as number) <= (node[high] as number),
      )
    );
  };
  return isSchema(root, 0, "2020-12");
}

/** A tool's `inputSchema` as MCP requires it: an object schema, well formed all the way down. */
const isValidMcpInputSchema = (schema: unknown) =>
  isPlainObject(schema) && schema.type === "object" && isValidJsonSchema(schema);

/** An entry of a remote `tools/list`: a named tool with a valid `inputSchema`, as MCP requires. */
const isRemoteMcpTool = (value: unknown) =>
  isPlainObject(value) &&
  isNonBlankString(value.name) &&
  (value.description === undefined || typeof value.description === "string") &&
  isValidMcpInputSchema(value.inputSchema);

/** A JSON-RPC answer from the API: a result object, or an error object. */
const isRpcAnswer = (body: unknown) =>
  isPlainObject(body) && (isPlainObject(body.result) || isPlainObject(body.error));

/** Forwards one JSON-RPC request to POST ${REVIEWS_URL}/v1/mcp and relays its answer. */
async function callRemoteMcp(
  { fetchImpl, baseUrl, env }: RemoteMcp,
  id: StdioMcpResponse["id"],
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
  failure: string,
): Promise<StdioMcpResponse> {
  const res = await fetchJson(
    fetchImpl,
    `${baseUrl}/v1/mcp`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    },
    false,
    env,
    {
      caller: "agent",
      accepts: (body) =>
        method === "tools/list"
          ? isPlainObject(body) && isPlainObject(body.result)
            ? Array.isArray(body.result.tools) && body.result.tools.every(isRemoteMcpTool)
            : isRpcAnswer(body)
          : isRpcAnswer(body),
    },
  );
  if (!res.ok) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: failure, data: JSON.parse(res.result.stdout) },
    };
  }
  const body = res.body as Record<string, unknown>;
  if (isPlainObject(body.result)) return { jsonrpc: "2.0", id, result: body.result };
  const error = body.error as Record<string, unknown>;
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: typeof error.code === "number" ? error.code : -32000,
      message: typeof error.message === "string" ? error.message : failure,
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}

function findUnknownArgKey(
  args: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return key;
  }
  return null;
}

export async function handleStdioMcpRequest(
  rawReq: unknown,
  options: CliRuntimeOptions = {},
): Promise<StdioMcpResponse | null> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (!isPlainObject(rawReq)) {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  }
  const hasId = Object.hasOwn(rawReq, "id") && rawReq.id !== undefined;
  const id = hasId && isValidRpcId(rawReq.id) ? rawReq.id : null;
  if (
    rawReq.jsonrpc !== "2.0" ||
    typeof rawReq.method !== "string" ||
    (hasId && !isValidRpcId(rawReq.id))
  ) {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }
  if (!hasId || rawReq.method.startsWith("notifications/")) {
    return null;
  }

  if (rawReq.params !== undefined && !isPlainObject(rawReq.params)) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "params must be a JSON object" },
    };
  }
  const params = isPlainObject(rawReq.params) ? rawReq.params : {};
  let baseUrl: string | undefined;
  try {
    baseUrl = env.REVIEWS_URL?.trim() ? parseApiBaseUrl(env.REVIEWS_URL) : undefined;
  } catch (error) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: error instanceof Error ? error.message : "Invalid REVIEWS_URL",
      },
    };
  }
  const statePath = env.REVIEWS_CONFIG_FILE?.trim() || undefined;
  const remote = baseUrl ? { fetchImpl, baseUrl, env } : undefined;

  switch (rawReq.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "archway-reviews", version: CLI_VERSION },
        },
      };

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "resources/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: CONFIG_SCHEMA_RESOURCE_URI,
              name: "Archway Reviews Config v1 JSON Schema",
              description: "Draft 2020-12 JSON Schema for archway.reviews.config.v1.",
              mimeType: "application/schema+json",
            },
          ],
        },
      };

    case "resources/read": {
      if (params.uri !== CONFIG_SCHEMA_RESOURCE_URI) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown resource: ${String(params.uri)}` },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [
            {
              uri: CONFIG_SCHEMA_RESOURCE_URI,
              mimeType: "application/schema+json",
              text: JSON.stringify(getReviewsConfigJsonSchema(), null, 2),
            },
          ],
        },
      };
    }

    case "tools/list":
      if (remote) return callRemoteMcp(remote, id, "tools/list", params, "tools_list_failed");
      return { jsonrpc: "2.0", id, result: { tools: STDIO_CONFIG_TOOLS.map(stdioToolListing) } };

    case "tools/call": {
      if (typeof params.name !== "string") {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "params.name is required" } };
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "params.arguments must be a JSON object" },
        };
      }
      const args = isPlainObject(params.arguments) ? params.arguments : {};
      if (!remote && !STDIO_CONFIG_TOOLS.some((tool) => tool.name === params.name)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${params.name}` },
        };
      }
      if (remote) {
        return callRemoteMcp(
          remote,
          id,
          "tools/call",
          { name: params.name, arguments: args },
          "tool_call_failed",
        );
      }

      if (params.name === "reviews_config_export") {
        const unknown = findUnknownArgKey(args, STDIO_EXPORT_ARG_KEYS);
        if (unknown) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown argument "${unknown}"` },
          };
        }
        try {
          const doc = readLocalState(statePath);
          return {
            jsonrpc: "2.0",
            id,
            result: mcpToolResult({
              revision: revisionForConfigDocument(doc),
              content_sha256: doc.content_sha256,
              config: doc,
            }),
          };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: error instanceof Error ? error.message : "Failed to read local config",
            },
          };
        }
      }

      if (params.name === "reviews_config_validate") {
        const unknown = findUnknownArgKey(args, STDIO_VALIDATE_ARG_KEYS);
        if (unknown) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown argument "${unknown}"` },
          };
        }
        if (!Object.hasOwn(args, "config")) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "config is required" } };
        }
        if (args.overlay !== undefined && args.overlay !== null && !isPlainObject(args.overlay)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "overlay must be a JSON object" },
          };
        }
        const overlay = isPlainObject(args.overlay) ? args.overlay : null;
        return {
          jsonrpc: "2.0",
          id,
          result: mcpToolResult(validateReviewsConfigV1(args.config, { overlay })),
        };
      }

      if (params.name === "reviews_config_diff") {
        const unknown = findUnknownArgKey(args, STDIO_DIFF_ARG_KEYS);
        if (unknown) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown argument "${unknown}"` },
          };
        }
        if (!Object.hasOwn(args, "config")) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "config is required" } };
        }
        if (args.overlay !== undefined && args.overlay !== null && !isPlainObject(args.overlay)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "overlay must be a JSON object" },
          };
        }
        if (args.prune !== undefined && typeof args.prune !== "boolean") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "prune must be a boolean" },
          };
        }
        const overlay = isPlainObject(args.overlay) ? args.overlay : null;
        const prune = args.prune === true;
        try {
          const current = readLocalState(statePath);
          const plan = diffReviewsConfigV1(current, args.config, { overlay, prune });
          return { jsonrpc: "2.0", id, result: mcpToolResult(plan) };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: error instanceof Error ? error.message : "Invalid config",
              ...(error instanceof ReviewError ? { data: error.detail } : {}),
            },
          };
        }
      }

      if (params.name === "reviews_config_apply") {
        const unknown = findUnknownArgKey(args, STDIO_APPLY_ARG_KEYS);
        if (unknown) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown argument "${unknown}"` },
          };
        }
        if (!Object.hasOwn(args, "config")) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: "config is required" } };
        }
        if (args.overlay !== undefined && args.overlay !== null && !isPlainObject(args.overlay)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "overlay must be a JSON object" },
          };
        }
        if (args.dry_run !== undefined && typeof args.dry_run !== "boolean") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "dry_run must be a boolean" },
          };
        }
        if (args.confirm !== undefined && typeof args.confirm !== "boolean") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "confirm must be a boolean" },
          };
        }
        if (args.prune !== undefined && typeof args.prune !== "boolean") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "prune must be a boolean" },
          };
        }
        if (
          args.authorize_destructive !== undefined &&
          typeof args.authorize_destructive !== "boolean"
        ) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "authorize_destructive must be a boolean" },
          };
        }
        const dryRun = args.dry_run !== false;
        const confirm = args.confirm === true;
        const prune = args.prune === true;
        const authorizeDestructive = args.authorize_destructive === true;

        let expectedRevision: string | undefined;
        if (Object.hasOwn(args, "expected_revision") && args.expected_revision !== undefined) {
          const parsedRev = parseExpectedRevisionValue(args.expected_revision);
          if (!parsedRev.ok) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: parsedRev.message } };
          }
          expectedRevision = parsedRev.value;
        }

        let planHash: string | undefined;
        if (Object.hasOwn(args, "plan_hash") && args.plan_hash !== undefined) {
          const parsedHash = parsePlanHashValue(args.plan_hash);
          if (!parsedHash.ok) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: parsedHash.message } };
          }
          planHash = parsedHash.value;
        }

        // Offline, the local file has no receipts to replay, so a valid key changes nothing.
        if (Object.hasOwn(args, "idempotency_key") && args.idempotency_key !== undefined) {
          const parsedIdem = parseIdempotencyKeyValue(args.idempotency_key);
          if (!parsedIdem.ok) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: parsedIdem.message } };
          }
        }

        if (!dryRun && (!confirm || expectedRevision === undefined || planHash === undefined)) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message:
                "Live reviews_config_apply requires dry_run: false, confirm: true, expected_revision, and plan_hash",
            },
          };
        }
        const overlay = isPlainObject(args.overlay) ? args.overlay : null;

        if (!dryRun && statePath === undefined) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Persisted reviews_config_apply requires REVIEWS_URL or REVIEWS_CONFIG_FILE",
            },
          };
        }

        try {
          const current = readLocalState(statePath);
          const plan = diffReviewsConfigV1(current, args.config, { overlay, prune });
          if (expectedRevision !== undefined && expectedRevision !== plan.base_revision) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "REVISION_CONFLICT" },
            };
          }
          if (planHash !== undefined && planHash !== plan.plan_hash) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: "PLAN_HASH_CONFLICT" },
            };
          }
          if (dryRun) {
            return {
              jsonrpc: "2.0",
              id,
              result: mcpToolResult({
                schema: REVIEWS_CONFIG_SCHEMA_ID,
                schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
                adapted_from: plan.adapted_from,
                dry_run: true,
                applied: false,
                idempotent_replay: false,
                revision: plan.base_revision,
                before_revision: plan.base_revision,
                after_revision: plan.desired_revision,
                content_sha256: current.content_sha256,
                plan,
                config: current,
                rollback_snapshot: current,
              }),
            };
          }
          if (plan.summary.delete > 0 && !authorizeDestructive) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32001, message: "DESTRUCTIVE_NOT_AUTHORIZED" },
            };
          }
          const nextDoc = plan.effective_desired;
          if (statePath !== undefined && plan.has_changes) {
            writeAtomicJson(statePath, nextDoc, false);
          }
          const afterRevision = revisionForConfigDocument(nextDoc);
          return {
            jsonrpc: "2.0",
            id,
            result: mcpToolResult({
              schema: REVIEWS_CONFIG_SCHEMA_ID,
              schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
              adapted_from: plan.adapted_from,
              dry_run: false,
              applied: plan.has_changes,
              idempotent_replay: false,
              revision: afterRevision,
              before_revision: plan.base_revision,
              after_revision: afterRevision,
              content_sha256: nextDoc.content_sha256,
              plan,
              config: nextDoc,
              rollback_snapshot: current,
            }),
          };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: error instanceof Error ? error.message : "Invalid config",
              ...(error instanceof ReviewError ? { data: error.detail } : {}),
            },
          };
        }
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Unknown tool: ${params.name}` },
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${rawReq.method}` },
      };
  }
}

export async function runStdioMcpServer(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  options: CliRuntimeOptions = {},
): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      continue;
    }
    try {
      const response = await handleStdioMcpRequest(parsed, options);
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    } catch (error) {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal error",
          },
        })}\n`,
      );
    }
  }
}
