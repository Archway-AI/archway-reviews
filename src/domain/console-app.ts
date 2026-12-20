/** Schema id of the Console app manifest (`@archwayai/console-kit/manifest`). */
export const CONSOLE_APP_SCHEMA_ID = "archway.console-app.v1";

export const CONSOLE_APP_CATEGORIES = [
  "commerce",
  "growth",
  "data",
  "support",
  "content",
  "analytics",
  "platform",
] as const;
export type ConsoleAppCategory = (typeof CONSOLE_APP_CATEGORIES)[number];

export type ConsoleStoreScopeMode = "required" | "optional" | "none";
export type ConsoleActorKind = "person" | "agent";
export type ConsoleRole = "owner" | "admin" | "member" | "viewer";

/** Every field is required: Reviews fills the optional kit fields too. */
export interface ConsoleAppManifest {
  readonly schema: typeof CONSOLE_APP_SCHEMA_ID;
  readonly appSlug: string;
  readonly displayName: string;
  readonly category: ConsoleAppCategory;
  readonly tier: 1 | 2 | 3;
  readonly launcherOrder: number;
  readonly storeScope: ConsoleStoreScopeMode;
  readonly surfaces: {
    readonly studioUrl: string;
    readonly apiBaseUrl: string;
    readonly healthPath: string;
    readonly readyPath: string;
    readonly configBasePath: string;
    readonly mcpPath: string;
  };
  readonly auth: {
    readonly mode: "oidc_jwt_v1";
    readonly actorKinds: readonly ConsoleActorKind[];
    readonly allowedRoles: readonly ConsoleRole[];
    readonly roleMap: Readonly<Partial<Record<ConsoleRole, string>>>;
  };
  readonly config: {
    readonly schema: string;
    readonly supportsPlanHash: boolean;
    readonly supportsDryRun: boolean;
  };
  readonly deepLinks: Readonly<Record<string, string>>;
  readonly pairedApps: readonly string[];
}

/** `ok: true` carries the normalized manifest; `ok: false` carries every violation found. */
export type ConsoleAppManifestResult =
  | { readonly ok: true; readonly manifest: ConsoleAppManifest }
  | { readonly ok: false; readonly errors: readonly string[] };

export interface ValidateConsoleAppManifestOptions {
  /** Allow `http://127.0.0.1`, `http://localhost` and `http://[::1]` origins (local dev only). */
  readonly allowLoopbackHttp?: boolean | undefined;
}

export const CONSOLE_IDENTIFIER_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const SLUG = /^[a-z][a-z0-9_-]{1,63}$/;
const CONFIG_SCHEMA = /^archway\.[a-z][a-z0-9_-]{1,47}\.config\.v[1-9]\d*$/;
const ROUTE_PATH = /^\/[A-Za-z0-9._~/-]{0,127}$/;
const LOCAL_ROLE = /^[a-z][a-z0-9_:-]{0,63}$/;
const DEEP_LINK_KEY = /^[a-z][a-z0-9_-]{0,47}$/;
const DEEP_LINK_STATIC_SEG = /^[A-Za-z0-9._~-]{1,64}$/;
const DEEP_LINK_PARAM_SEG = /^\{([A-Za-z][A-Za-z0-9_]{0,31})\}$/;
const DEEP_LINK_PARAM_VALUE = CONSOLE_IDENTIFIER_RE;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASCII_URL = /^[\x21-\x7e]+$/;
const HTTPS_AUTHORITY = /^https:\/\/[^/:@]+(?:\/|$)/;
const LOOPBACK_HTTP = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/|$)/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];
const SECRET_KEY = /secret|token|password|credential|api[_-]?key|private[_-]?key/i;
const SECRET_VALUE = /(?:^|[^a-z0-9])sk_|-----BEGIN|\beyJ[\w-]*\.[\w-]+\.[\w-]*|\bBearer\s/i;
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

const TOP_KEYS = new Set([
  "schema",
  "appSlug",
  "displayName",
  "category",
  "tier",
  "launcherOrder",
  "storeScope",
  "surfaces",
  "auth",
  "config",
  "deepLinks",
  "pairedApps",
]);
const SURFACE_KEYS = new Set([
  "studioUrl",
  "apiBaseUrl",
  "healthPath",
  "readyPath",
  "configBasePath",
  "mcpPath",
]);
const AUTH_KEYS = new Set(["mode", "actorKinds", "allowedRoles", "roleMap"]);
const CONFIG_KEYS = new Set(["schema", "supportsPlanHash", "supportsDryRun"]);
const STORE_SCOPES: readonly string[] = ["required", "optional", "none"];
const ACTOR_KINDS: readonly ConsoleActorKind[] = ["person", "agent"];
const ROLES: readonly ConsoleRole[] = ["owner", "admin", "member", "viewer"];

/** Lower-cases a canonical 8-4-4-4-12 hex UUID; returns null for anything else. */
export function normalizeUuidLower(value: unknown): string | null {
  return typeof value === "string" && UUID_SHAPE.test(value) ? value.toLowerCase() : null;
}

/** UUID store ids become lowercase, other kit identifiers stay exact, anything else is null. */
export function canonicalConsoleStoreId(value: unknown): string | null {
  const uuid = normalizeUuidLower(value);
  if (uuid !== null) return uuid;
  return typeof value === "string" && CONSOLE_IDENTIFIER_RE.test(value) ? value : null;
}

/** `store:<canonical store id>`. Throws on an invalid identifier. */
export function buildStoreScope(storeId: string): string {
  const id = canonicalConsoleStoreId(storeId);
  if (id === null) throw new Error("Invalid storeId for store scope.");
  return `store:${id}`;
}

/** Returns the canonical store id from a `store:<id>` scope token, else null. */
export function parseStoreScope(scope: string): string | null {
  if (typeof scope !== "string" || !scope.startsWith("store:")) return null;
  return canonicalConsoleStoreId(scope.slice("store:".length));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasDotSegment(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return true;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return false;
  return rawUrl
    .slice(pathStart)
    .split("/")
    .some((seg) => [".", "..", "%2e", ".%2e", "%2e.", "%2e%2e"].includes(seg.toLowerCase()));
}

function isBlockedIpv4(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseCanonicalUrl(raw: unknown, allowLoopbackHttp: boolean): URL | null {
  if (
    typeof raw !== "string" ||
    raw === "" ||
    raw.length > 512 ||
    !ASCII_URL.test(raw) ||
    /[\\?#]/.test(raw) ||
    hasDotSegment(raw)
  ) {
    return null;
  }
  const isHttps = HTTPS_AUTHORITY.test(raw);
  const loopback = allowLoopbackHttp ? LOOPBACK_HTTP.exec(raw) : null;
  if (!isHttps && !loopback) return null;
  if (loopback && Number(loopback[1]) > 65_535) return null;
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || url.pathname.includes("//")) {
    return null;
  }
  if (raw !== (raw.endsWith("/") || url.pathname !== "/" ? url.href : url.origin)) return null;
  if (!isHttps) return url.protocol === "http:" && url.port !== "" ? url : null;
  if (url.protocol !== "https:" || url.port !== "") return null;
  const host = url.hostname;
  if (host === "" || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return null;
  }
  if (IPV4_HOST.test(host)) return isBlockedIpv4(host) ? null : url;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  return labels.every((label) => !label.startsWith("xn--") && DNS_LABEL.test(label)) ? url : null;
}

function endpointBase(url: URL): string {
  const path = url.pathname.replace(/\/+$/, "");
  return path ? `${url.origin}${path}` : url.origin;
}

/** The one deep link template grammar, used by manifest validation and resolution. Null means valid. */
function deepLinkTemplateProblem(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 160 ||
    !value.startsWith("/") ||
    value.includes("//") ||
    /[?#\\%]/.test(value) ||
    hasControlChar(value) ||
    (value.length > 1 && value.endsWith("/"))
  ) {
    return "must be a clean root-relative path with optional {param} segments (e.g. /reviews/{id})";
  }
  if (value === "/") return null;
  const seen = new Set<string>();
  for (const segment of value.slice(1).split("/")) {
    if (segment === "." || segment === "..") return "must not contain dot segments";
    const name = DEEP_LINK_PARAM_SEG.exec(segment)?.[1];
    if (name === undefined) {
      if (!DEEP_LINK_STATIC_SEG.test(segment)) return `invalid path segment ${segment}`;
    } else if (RESERVED_KEYS.has(name)) {
      return `reserved parameter {${name}}`;
    } else if (seen.has(name)) {
      return `duplicate parameter {${name}}`;
    } else {
      seen.add(name);
    }
  }
  return null;
}

function routePathProblem(value: unknown): string | null {
  const ok =
    typeof value === "string" &&
    ROUTE_PATH.test(value) &&
    !value.includes("//") &&
    !(value.length > 1 && value.endsWith("/")) &&
    !value.split("/").some((segment) => segment === "." || segment === "..");
  return ok ? null : "must be a clean root-relative URL path without trailing slash";
}

function scanSecrets(value: unknown, path: string, errors: string[]): void {
  if (typeof value === "string") {
    if (SECRET_VALUE.test(value)) errors.push(`${path}: value looks like a credential`);
  } else if (Array.isArray(value)) {
    value.forEach((child, i) => scanSecrets(child, `${path}[${i}]`, errors));
  } else if (isPlainRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      if (SECRET_KEY.test(key)) errors.push(`${childPath}: secret-like key is not allowed`);
      scanSecrets(child, childPath, errors);
    }
  }
}

function checkKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) errors.push(`${path === "" ? key : `${path}.${key}`}: unknown field`);
  }
}

function checkEnumList<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  errors: string[],
): T[] {
  const out: T[] = [];
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${path}: must be a non-empty array`);
    return out;
  }
  for (const item of value) {
    if (typeof item !== "string" || !(allowed as readonly string[]).includes(item)) {
      errors.push(`${path}: unsupported entry`);
    } else if (!out.includes(item as T)) {
      out.push(item as T);
    }
  }
  return out;
}

function checkEndpoint(value: unknown, path: string, loopback: boolean, errors: string[]): string {
  const url = parseCanonicalUrl(value, loopback);
  if (url === null) {
    errors.push(
      `${path}: must be a canonical public HTTPS URL without query, fragment, userinfo or dot segments`,
    );
    return "";
  }
  return endpointBase(url);
}

function checkPath(value: unknown, path: string, errors: string[]): string {
  const problem = routePathProblem(value);
  if (problem !== null) errors.push(`${path}: ${problem}`);
  return problem === null ? (value as string) : "";
}

/**
 * Validates a parsed `archway.console-app.v1` manifest like `@archwayai/console-kit` 0.1.0, then
 * applies Reviews policy: every optional kit field is required and no field may look like a secret.
 */
export function validateConsoleAppManifest(
  input: unknown,
  options: ValidateConsoleAppManifestOptions = {},
): ConsoleAppManifestResult {
  if (!isPlainRecord(input)) return { ok: false, errors: ["manifest: must be an object"] };
  const errors: string[] = [];
  const loopback = options.allowLoopbackHttp === true;
  scanSecrets(input, "", errors);
  checkKeys(input, TOP_KEYS, "", errors);

  if (input["schema"] !== CONSOLE_APP_SCHEMA_ID) {
    errors.push(`schema: must equal ${CONSOLE_APP_SCHEMA_ID}`);
  }
  const appSlug = typeof input["appSlug"] === "string" ? input["appSlug"] : "";
  if (!SLUG.test(appSlug)) errors.push("appSlug: invalid slug");
  const displayName = typeof input["displayName"] === "string" ? input["displayName"].trim() : "";
  if (displayName.length < 1 || displayName.length > 80 || hasControlChar(displayName)) {
    errors.push("displayName: must be 1 to 80 printable characters");
  }
  const category = typeof input["category"] === "string" ? input["category"] : "";
  if (!(CONSOLE_APP_CATEGORIES as readonly string[]).includes(category)) {
    errors.push(`category: must be one of ${CONSOLE_APP_CATEGORIES.join(", ")}`);
  }
  const tier = input["tier"];
  if (tier !== 1 && tier !== 2 && tier !== 3) errors.push("tier: must be 1, 2 or 3");
  const launcherOrder = input["launcherOrder"];
  if (
    typeof launcherOrder !== "number" ||
    !Number.isSafeInteger(launcherOrder) ||
    launcherOrder < 0 ||
    launcherOrder > 999
  ) {
    errors.push("launcherOrder: must be an integer 0..999");
  }
  const storeScope = typeof input["storeScope"] === "string" ? input["storeScope"] : "";
  if (!STORE_SCOPES.includes(storeScope)) {
    errors.push(`storeScope: must be one of ${STORE_SCOPES.join(", ")}`);
  }

  const rawSurfaces = input["surfaces"];
  const surfaces = isPlainRecord(rawSurfaces) ? rawSurfaces : {};
  if (!isPlainRecord(rawSurfaces)) {
    errors.push("surfaces: must be an object");
  } else {
    checkKeys(rawSurfaces, SURFACE_KEYS, "surfaces", errors);
  }
  const studioUrl = checkEndpoint(surfaces["studioUrl"], "surfaces.studioUrl", loopback, errors);
  const apiBaseUrl = checkEndpoint(surfaces["apiBaseUrl"], "surfaces.apiBaseUrl", loopback, errors);
  const healthPath = checkPath(surfaces["healthPath"], "surfaces.healthPath", errors);
  const readyPath = checkPath(surfaces["readyPath"], "surfaces.readyPath", errors);
  const configBasePath = checkPath(surfaces["configBasePath"], "surfaces.configBasePath", errors);
  const mcpPath = checkPath(surfaces["mcpPath"], "surfaces.mcpPath", errors);

  const rawAuth = input["auth"];
  const auth = isPlainRecord(rawAuth) ? rawAuth : {};
  if (!isPlainRecord(rawAuth)) {
    errors.push("auth: must be an object");
  } else {
    checkKeys(rawAuth, AUTH_KEYS, "auth", errors);
  }
  if (auth["mode"] !== "oidc_jwt_v1") errors.push("auth.mode: must be oidc_jwt_v1");
  const actorKinds = checkEnumList(auth["actorKinds"], ACTOR_KINDS, "auth.actorKinds", errors);
  const allowedRoles = checkEnumList(auth["allowedRoles"], ROLES, "auth.allowedRoles", errors);
  const roleMap: Partial<Record<ConsoleRole, string>> = {};
  const rawRoleMap = auth["roleMap"];
  if (!isPlainRecord(rawRoleMap)) {
    errors.push("auth.roleMap: must be an object");
  } else {
    for (const [role, local] of Object.entries(rawRoleMap)) {
      if (!(ROLES as readonly string[]).includes(role)) {
        errors.push(`auth.roleMap.${role}: unknown Console role`);
      } else if (!(allowedRoles as readonly string[]).includes(role)) {
        errors.push(`auth.roleMap.${role}: role is not listed in auth.allowedRoles`);
      } else if (typeof local !== "string" || !LOCAL_ROLE.test(local)) {
        errors.push(`auth.roleMap.${role}: must match ${LOCAL_ROLE.source}`);
      } else {
        roleMap[role as ConsoleRole] = local;
      }
    }
    for (const role of allowedRoles) {
      if (!Object.hasOwn(roleMap, role)) errors.push(`auth.roleMap: missing entry for ${role}`);
    }
  }

  const rawConfig = input["config"];
  const config = isPlainRecord(rawConfig) ? rawConfig : {};
  if (!isPlainRecord(rawConfig)) {
    errors.push("config: must be an object");
  } else {
    checkKeys(rawConfig, CONFIG_KEYS, "config", errors);
  }
  const configSchema = typeof config["schema"] === "string" ? config["schema"] : "";
  if (!CONFIG_SCHEMA.test(configSchema)) {
    errors.push("config.schema: must match archway.<app>.config.v<N>");
  }
  for (const key of ["supportsPlanHash", "supportsDryRun"] as const) {
    if (typeof config[key] !== "boolean") errors.push(`config.${key}: must be a boolean`);
  }

  const deepLinks: Record<string, string> = {};
  const rawLinks = input["deepLinks"];
  if (!isPlainRecord(rawLinks)) {
    errors.push("deepLinks: must be an object");
  } else if (Object.keys(rawLinks).length > 32) {
    errors.push("deepLinks: cannot exceed 32 entries");
  } else {
    for (const [key, template] of Object.entries(rawLinks)) {
      const problem = deepLinkTemplateProblem(template);
      if (!DEEP_LINK_KEY.test(key) || RESERVED_KEYS.has(key)) {
        errors.push(`deepLinks.${key}: key must match ${DEEP_LINK_KEY.source} and not be reserved`);
      } else if (problem !== null) {
        errors.push(`deepLinks.${key}: ${problem}`);
      } else {
        deepLinks[key] = template as string;
      }
    }
  }

  const pairedApps: string[] = [];
  const rawPaired = input["pairedApps"];
  if (!Array.isArray(rawPaired) || rawPaired.length > 16) {
    errors.push("pairedApps: must be an array of up to 16 slugs");
  } else {
    rawPaired.forEach((slug: unknown, i) => {
      if (typeof slug !== "string" || !SLUG.test(slug)) {
        errors.push(`pairedApps[${i}]: invalid slug`);
      } else if (slug === appSlug) {
        errors.push(`pairedApps[${i}]: an app cannot list itself`);
      } else if (!pairedApps.includes(slug)) {
        pairedApps.push(slug);
      }
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: Object.freeze({
      schema: CONSOLE_APP_SCHEMA_ID,
      appSlug,
      displayName,
      category: category as ConsoleAppCategory,
      tier: tier as 1 | 2 | 3,
      launcherOrder: launcherOrder as number,
      storeScope: storeScope as ConsoleStoreScopeMode,
      surfaces: Object.freeze({
        studioUrl,
        apiBaseUrl,
        healthPath,
        readyPath,
        configBasePath,
        mcpPath,
      }),
      auth: Object.freeze({
        mode: "oidc_jwt_v1" as const,
        actorKinds: Object.freeze(actorKinds),
        allowedRoles: Object.freeze(allowedRoles),
        roleMap: Object.freeze(roleMap),
      }),
      config: Object.freeze({
        schema: configSchema,
        supportsPlanHash: config["supportsPlanHash"] === true,
        supportsDryRun: config["supportsDryRun"] === true,
      }),
      deepLinks: Object.freeze(deepLinks),
      pairedApps: Object.freeze(pairedApps),
    }),
  };
}

/**
 * Resolves `manifest.deepLinks[linkKey]` to an absolute canonical Studio URL like the kit.
 * Revalidates the template and `surfaces.studioUrl`, then substitutes `{name}` segments from
 * `params`. Throws on any violation.
 */
export function resolveAppDeepLink(
  manifest: ConsoleAppManifest,
  linkKey: string,
  params: Readonly<Record<string, string>> = {},
  options: ValidateConsoleAppManifestOptions = {},
): string {
  if (!isPlainRecord(manifest)) throw new Error("Manifest must be a plain object.");
  if (!isPlainRecord(params)) throw new Error("Deep link params must be a plain object.");
  const links: unknown = manifest.deepLinks;
  if (
    typeof linkKey !== "string" ||
    !DEEP_LINK_KEY.test(linkKey) ||
    RESERVED_KEYS.has(linkKey) ||
    !isPlainRecord(links) ||
    !Object.hasOwn(links, linkKey)
  ) {
    throw new Error(`Unknown deep link "${String(linkKey)}".`);
  }
  const template = links[linkKey];
  if (typeof template !== "string" || deepLinkTemplateProblem(template) !== null) {
    throw new Error(`Invalid deep link template for "${linkKey}".`);
  }
  const studio = isPlainRecord(manifest.surfaces) ? manifest.surfaces["studioUrl"] : undefined;
  const studioUrl = parseCanonicalUrl(studio, options.allowLoopbackHttp === true);
  if (studioUrl === null) throw new Error("Invalid studioUrl on manifest.");
  const base = endpointBase(studioUrl);
  if (template === "/") {
    if (Object.keys(params).length > 0) {
      throw new Error(`Unexpected deep link parameters for "${linkKey}".`);
    }
    return base;
  }
  const used = new Set<string>();
  const segments = template
    .slice(1)
    .split("/")
    .map((segment) => {
      const name = DEEP_LINK_PARAM_SEG.exec(segment)?.[1];
      if (name === undefined) return segment;
      used.add(name);
      if (!Object.hasOwn(params, name)) throw new Error(`Missing deep link parameter "${name}".`);
      const value = params[name];
      if (
        typeof value !== "string" ||
        !DEEP_LINK_PARAM_VALUE.test(value) ||
        /^\.{1,2}$/.test(value)
      ) {
        throw new Error(`Invalid deep link parameter value for "${name}".`);
      }
      return encodeURIComponent(value);
    });
  for (const name of Object.keys(params)) {
    if (!used.has(name)) throw new Error(`Unexpected deep link parameter "${name}".`);
  }
  return `${base}/${segments.join("/")}`;
}
