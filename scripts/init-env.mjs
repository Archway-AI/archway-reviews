#!/usr/bin/env node
// Writes the three local env files compose.yaml reads, each with fresh random secrets:
//   .env             compose interpolation (database passwords, keyring, signing secrets)
//   .env.api         extra API settings (admin HMAC secret, sender domain)
//   apps/admin/.env  Studio built-in password sign-in
//
// Usage: node scripts/init-env.mjs [--dir <path>]
//                                  [--force --confirm-reset-secrets | --rotate-studio-password]
//
// It writes all three or none. When every file already exists it changes nothing and exits 0.
// When only some exist it refuses, because a new ADMIN_HMAC_SECRET would not match the old one.
//
// POSTGRES_PASSWORD and REVIEWS_APP_PASSWORD are baked into the PostgreSQL volume on first boot,
// and KEYRING_MASTER_KEY encrypts stored data under the fixed key id k1. Replacing any of them on
// an existing installation locks the API out of its database and its encrypted data, so --force
// refuses once the files hold them unless --confirm-reset-secrets says the database was wiped.
// --rotate-studio-password replaces only the Studio sign-in password and session secret.
// Every file replaced is first copied to <file>.<timestamp>.bak (mode 0600).
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const hex = (bytes) => randomBytes(bytes).toString("hex");
const studioPassword = () => randomBytes(18).toString("base64url");
const sessionSecret = () => hex(32);

const STUDIO_ENV = "apps/admin/.env";
// Values that tie the files to a database volume, encrypted data or a store.
const INSTALL_KEYS = ["POSTGRES_PASSWORD", "KEYRING_MASTER_KEY"];
const STUDIO_ROTATED_KEYS = ["STUDIO_ADMIN_PASSWORD", "STUDIO_SESSION_SECRET"];

function envFiles() {
  const adminHmacSecret = hex(32);
  return [
    {
      path: ".env",
      header: "Read by compose.yaml. Keep it out of version control.",
      entries: [
        ["POSTGRES_PASSWORD", hex(24)],
        ["REVIEWS_APP_PASSWORD", hex(24)],
        ["KEYRING_MASTER_KEY", randomBytes(32).toString("base64")],
        ["CHECKOUT_SIGNING_SECRET", hex(32)],
        ["SENDER_HMAC_SECRET", hex(32)],
        ["BILLING_MODE", "disabled"],
        ["MEDIA_STORAGE_DIR", "/var/lib/archway-reviews/media"],
      ],
    },
    {
      path: ".env.api",
      header:
        "Extra API settings (see .env.example). compose.yaml sets NODE_ENV, APP_BASE_URL,\n" +
        "# BILLING_MODE and MEDIA_STORAGE_DIR itself, so change those in .env instead.",
      entries: [
        ["ADMIN_HMAC_SECRET", adminHmacSecret],
        ["DEFAULT_SENDER_DOMAIN", "reviews.example.com"],
      ],
    },
    {
      path: STUDIO_ENV,
      header:
        "Studio built-in password sign-in (see apps/admin/.env.example, section 2b).\n" +
        "# Sign in at http://localhost:4420 with STUDIO_ADMIN_PASSWORD.",
      entries: [
        ["STUDIO_ADMIN_PASSWORD", studioPassword()],
        ["STUDIO_SESSION_SECRET", sessionSecret()],
        ["ADMIN_HMAC_SECRET", adminHmacSecret],
      ],
      footer:
        "# Sign-in stays off until this names a store. Paste the UUID `pnpm tenant:create` prints,\n" +
        "# then run `docker compose up -d` again.\n" +
        "# STUDIO_DEFAULT_TENANT_ID=\n" +
        "# REVIEWS_PUBLIC_KEY=\n" +
        "# REVIEWS_PUBLIC_API_URL=http://localhost:3000",
    },
  ];
}

function render(file) {
  const lines = [`# ${file.header}`, ...file.entries.map(([key, value]) => `${key}=${value}`)];
  if (file.footer) lines.push("", file.footer);
  return `${lines.join("\n")}\n`;
}

/** Active (uncommented) KEY=value assignments, last one wins like compose and dotenv. */
function parseEnv(content) {
  const env = new Map();
  for (const line of content.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) env.set(match[1], match[2].replace(/^(["'])(.*)\1$/, "$2"));
  }
  return env;
}

/** Why the existing files belong to an installation that new secrets would break, if they do. */
function initializedBy(dir, paths) {
  const reasons = [];
  for (const path of paths) {
    const env = parseEnv(readFileSync(join(dir, path), "utf8"));
    for (const key of INSTALL_KEYS) if (env.get(key)) reasons.push(`${path} sets ${key}`);
    if (path === STUDIO_ENV && env.get("STUDIO_DEFAULT_TENANT_ID"))
      reasons.push(`${path} sets STUDIO_DEFAULT_TENANT_ID`);
  }
  return reasons;
}

const timestamp = () => new Date().toISOString().replace(/[:.]/g, "-");

/** Writes through a 0600 temp file and a rename, so a reader never sees a half-written file. */
export function writeAtomic(target, content) {
  const temp = `${target}.${process.pid}.${hex(4)}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  chmodSync(temp, 0o600);
  renameSync(temp, target);
}

/** Copies each existing file to <file>.<stamp>.bak (0600) and returns the backup paths. */
function backUp(dir, paths, stamp) {
  return paths.map((path) => {
    const backup = `${path}.${stamp}.bak`;
    writeAtomic(join(dir, backup), readFileSync(join(dir, path)));
    return backup;
  });
}

const NEXT_STEPS = `Next:
  docker compose up -d
  pnpm tenant:create --host commerce --shop demo --seed-demo

Inspect the Studio password with grep ^STUDIO_ADMIN_PASSWORD= apps/admin/.env
Rotate it with node scripts/init-env.mjs --rotate-studio-password`;

const refuseReset = (
  reasons,
) => `Refusing --force: this directory already has an installation (${reasons.join(", ")}).

Replacing POSTGRES_PASSWORD, REVIEWS_APP_PASSWORD or KEYRING_MASTER_KEY breaks an existing
database and its encrypted review data: PostgreSQL keeps the passwords from its first boot, and
stored data stays encrypted under the old key. Nothing was changed.

  To change only Studio's sign-in password and session secret (database credentials and
  KEYRING_MASTER_KEY stay as they are):
    node scripts/init-env.mjs --rotate-studio-password

  Only for a fresh or wiped deployment, after \`docker compose down -v\` deleted the database:
    node scripts/init-env.mjs --force --confirm-reset-secrets
  Each replaced file is first copied to <file>.<timestamp>.bak.`;

function initEnv({ dir, force, confirmReset }) {
  const files = envFiles();
  const existing = files.filter((file) => existsSync(join(dir, file.path))).map((f) => f.path);
  if (!force && existing.length === files.length) {
    return {
      exitCode: 0,
      message: `All env files already exist. Nothing changed.\n\n${NEXT_STEPS}`,
    };
  }
  if (!force && existing.length > 0) {
    return {
      exitCode: 1,
      message:
        `Refusing to write: ${existing.join(", ")} already exist, and new secrets would not match ` +
        "them. Restore the missing files from a backup, or, only for a fresh deployment with no " +
        "database yet, pass --force --confirm-reset-secrets to replace all three files.",
    };
  }
  if (force && !confirmReset) {
    const reasons = initializedBy(dir, existing);
    if (reasons.length > 0) return { exitCode: 1, message: refuseReset(reasons) };
  }
  const backups = backUp(dir, existing, timestamp());
  const staged = files.map((file) => {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.${hex(4)}.tmp`;
    writeFileSync(temp, render(file), { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    return { temp, target };
  });
  for (const { temp, target } of staged) renameSync(temp, target);
  const saved = backups.length > 0 ? `Backed up ${backups.join(", ")}.\n` : "";
  return {
    exitCode: 0,
    message: `Wrote ${files.map((f) => f.path).join(", ")} in ${dir}.\n${saved}\n${NEXT_STEPS}`,
  };
}

/** Replaces STUDIO_ADMIN_PASSWORD and STUDIO_SESSION_SECRET in apps/admin/.env, nothing else. */
function rotateStudioPassword({ dir }) {
  const target = join(dir, STUDIO_ENV);
  if (!existsSync(target)) {
    return {
      exitCode: 1,
      message: `${STUDIO_ENV} does not exist in ${dir}. Run node scripts/init-env.mjs first.`,
    };
  }
  const fresh = { STUDIO_ADMIN_PASSWORD: studioPassword(), STUDIO_SESSION_SECRET: sessionSecret() };
  const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
  const replaced = new Set();
  const lines = readFileSync(target, "utf8")
    .split("\n")
    .flatMap((line) => {
      const key = assignment.exec(line)?.[1];
      if (!STUDIO_ROTATED_KEYS.includes(key)) return [line];
      if (replaced.has(key)) return [];
      replaced.add(key);
      return [`${key}=${fresh[key]}`];
    });
  const missing = STUDIO_ROTATED_KEYS.filter((key) => !replaced.has(key));
  if (missing.length > 0) {
    const end = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    lines.splice(end, 0, ...missing.map((key) => `${key}=${fresh[key]}`));
  }
  let content = lines.join("\n");
  if (!content.endsWith("\n")) content += "\n";
  const [backup] = backUp(dir, [STUDIO_ENV], timestamp());
  writeAtomic(target, content);
  return {
    exitCode: 0,
    message: `Rotated STUDIO_ADMIN_PASSWORD and STUDIO_SESSION_SECRET in ${STUDIO_ENV}.
Backed up ${backup}. Database passwords, KEYRING_MASTER_KEY, ADMIN_HMAC_SECRET and
STUDIO_DEFAULT_TENANT_ID are unchanged. Existing Studio sessions are signed out.

Next:
  docker compose up -d studio

The new Studio password is STUDIO_ADMIN_PASSWORD in apps/admin/.env.`,
  };
}

const USAGE =
  "Usage: node scripts/init-env.mjs [--dir <path>]\n" +
  "                                 [--force --confirm-reset-secrets | --rotate-studio-password]";

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        force: { type: "boolean", default: false },
        "confirm-reset-secrets": { type: "boolean", default: false },
        "rotate-studio-password": { type: "boolean", default: false },
        "rotate-session": { type: "boolean", default: false },
        dir: { type: "string", default: "." },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    console.error(`${error.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const rotate = values["rotate-studio-password"] || values["rotate-session"];
  const confirmReset = values["confirm-reset-secrets"];
  let usageError;
  if (rotate && (values.force || confirmReset))
    usageError =
      "--rotate-studio-password keeps every other secret, so it cannot be combined with --force.";
  else if (confirmReset && !values.force)
    usageError = "--confirm-reset-secrets only applies together with --force.";
  if (usageError) {
    console.error(`${usageError}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const dir = resolve(values.dir);
  const result = rotate
    ? rotateStudioPassword({ dir })
    : initEnv({ dir, force: values.force, confirmReset });
  (result.exitCode === 0 ? console.log : console.error)(result.message);
  process.exitCode = result.exitCode;
}

if (import.meta.main) main();
