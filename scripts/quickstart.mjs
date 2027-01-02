#!/usr/bin/env node
// One-command local quickstart: automates the Docker Compose flow in the README.
//   1. write the env files (scripts/init-env.mjs)   2. docker compose up -d --build --wait
//   3. create the demo store                       4. save its id in apps/admin/.env
//   5. restart Studio so password sign-in turns on
//
// Usage: node scripts/quickstart.mjs [--dir <path>] [--pull] [--force [--confirm-reset-secrets]] [--dry-run]
//
// Safe to repeat: existing secrets are kept and the store id line is replaced, never duplicated.
// Docker commands run with the chosen directory as cwd. No secret value is ever printed.
//
// --force asks init-env.mjs for new secrets. New database passwords or a new KEYRING_MASTER_KEY
// cannot open an existing database volume or its encrypted data, so --force first stops if the
// compose PostgreSQL volume still exists, and init-env.mjs refuses to replace env files that
// already name an installation unless --confirm-reset-secrets is also given.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "./init-env.mjs";
import { parseArgs, parseEnv } from "node:util";
import {
  ADMIN_DEFAULT_PORT,
  API_DEFAULT_PORT,
  API_READY_PATH,
} from "../apps/admin/src/studio/build-contract.ts";

const INIT_ENV = join(dirname(fileURLToPath(import.meta.url)), "init-env.mjs");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USAGE = `Usage: node scripts/quickstart.mjs [options]
  --dir <path>     Compose project directory (default current directory)
  --pull           Pull published GHCR images instead of building locally
  --dry-run        Show the plan without running commands or writing files
  --force --confirm-reset-secrets
                   Replace secrets only after the database volume is gone
  -h, --help       Show this help

1. Generate or reuse local secrets.
2. Start PostgreSQL, migrations, API and Studio and wait for readiness.
3. Create or reuse the seeded demo store.
4. Save its UUID, public widget key and API URL in apps/admin/.env.
5. Restart Studio to apply the settings.

Rotate only the Studio password and session secret:
  node scripts/init-env.mjs --rotate-studio-password`;

class Failure extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function localUrls(dir) {
  const env = parseEnv(readFileSync(join(dir, ".env"), "utf8"));
  function port(key, fallback) {
    // Compose uses ${VAR:-default}, so an empty override selects the default.
    const raw = process.env[key] ?? env[key];
    if (!raw) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > 65535)
      throw new Failure(`${key} must be an integer from 1 to 65535.`);
    return value;
  }
  return {
    apiUrl: `http://localhost:${port("PORT", API_DEFAULT_PORT)}`,
    studioUrl: `http://localhost:${port("STUDIO_PORT", ADMIN_DEFAULT_PORT)}`,
  };
}

function customPublicUrl(content) {
  const url = parseEnv(content).REVIEWS_PUBLIC_API_URL;
  return url && !/^http:\/\/localhost(?::\d+)?(?:[/?#]|$)/i.test(url);
}

function configureStudio(dir, { tenantId, publicKey, apiUrl }) {
  const path = join(dir, "apps", "admin", ".env");
  const settings = new Map([
    ["STUDIO_DEFAULT_TENANT_ID", tenantId],
    ["REVIEWS_PUBLIC_KEY", publicKey],
  ]);
  try {
    const content = readFileSync(path, "utf8");
    if (!customPublicUrl(content)) settings.set("REVIEWS_PUBLIC_API_URL", apiUrl);
    const lines = content
      .split(/\r?\n/)
      .filter((line) => !settings.has(/^\s*#?\s*(?:export\s+)?(\w+)\s*=/.exec(line)?.[1]));
    if (lines.at(-1) === "") lines.pop();
    for (const [key, value] of settings) lines.push(`${key}=${value}`);
    writeAtomic(path, lines.join("\n") + "\n");
  } catch {
    throw new Failure(`Cannot update apps/admin/.env in ${dir}.`);
  }
}

function parseTenant(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw new Failure("Step 3 printed output that is not JSON, so the store id is unknown.");
  }
  if (typeof result?.tenantId !== "string" || !UUID.test(result.tenantId))
    throw new Failure("Step 3 did not return a valid tenantId (a UUID).");
  if (typeof result.publicKey !== "string" || !/^pk_[a-zA-Z0-9_-]+$/.test(result.publicKey))
    throw new Failure("Step 3 did not return a publicKey.");
  return { tenantId: result.tenantId, publicKey: result.publicKey };
}

function normalizeMount(entry) {
  if (typeof entry === "string") {
    const parts = entry.split(":");
    if (parts.length === 1 && parts[0]) {
      return { type: "anonymous", source: "", target: parts[0] };
    }
    if (parts.length < 2) return null;
    const source = parts[0];
    const target = parts[1];
    const type =
      !source || source.startsWith("/") || source.startsWith(".") || source.startsWith("~")
        ? source
          ? "bind"
          : "anonymous"
        : "volume";
    return { type, source, target };
  }
  if (entry && typeof entry === "object") {
    return {
      type: typeof entry.type === "string" ? entry.type : "",
      source: typeof entry.source === "string" ? entry.source : "",
      target: typeof entry.target === "string" ? entry.target : "",
    };
  }
  return null;
}

const stripTrailingSlashes = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** Normalizes an absolute POSIX path. Returns null for empty, relative, root, or ambiguous paths. */
function normalizeAbsolutePosix(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/")) return null;
  const normalized = stripTrailingSlashes(posix.normalize(raw));
  if (!normalized.startsWith("/") || normalized === "/") return null;
  return normalized;
}

function readPgDataEnv(environment) {
  if (!environment) return null;
  if (Array.isArray(environment)) {
    for (const entry of environment) {
      if (typeof entry === "string" && entry.startsWith("PGDATA=")) {
        const value = entry.slice("PGDATA=".length);
        return value === "" ? null : value;
      }
    }
    return null;
  }
  if (typeof environment === "object") {
    const value = environment.PGDATA;
    return typeof value === "string" && value !== "" ? value : null;
  }
  return null;
}

/** True when a mount at `mountTarget` actually covers `dataDir` (never child-only mounts). */
const mountCoversDir = (mountTarget, dataDir) =>
  mountTarget === dataDir || dataDir.startsWith(`${mountTarget}/`);

/**
 * The actual PostgreSQL Docker volume name mounted by `services.postgres` in `dir`.
 * `docker compose config --format json` resolves every Compose file, override, `COMPOSE_PROJECT_NAME`,
 * `.env` entry and explicit volume `name:`. When `PGDATA` is explicitly set, it is authoritative:
 * we normalize the POSIX path and require a single named Docker volume covering that directory
 * (ignoring unrelated mounts and refusing child-only mounts). Otherwise we inspect the default
 * `/var/lib/postgresql` data mount. We fail closed on bind mounts, anonymous volumes, missing or
 * ambiguous mounts, or undeclared volumes so `--force` can never replace secrets while an active
 * database volume exists under another name.
 */
function resolvePostgresVolume(dir, compose) {
  const refuse = (why) =>
    new Failure(
      `Refusing --force: could not work out the database volume name (${why}), so the reset ` +
        "stopped. Nothing was deleted or changed. Fix the Compose configuration, " +
        "then run this again.",
    );
  const result = spawnSync("docker", [...compose, "config", "--format", "json"], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  if (result.error?.code === "ENOENT")
    throw new Failure("docker was not found on PATH. Install Docker, then run this again.");
  if (result.error) throw refuse(`docker compose config: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr ?? "").trim().split("\n")[0];
    throw refuse(
      `docker compose config exited ${result.status ?? "by signal"}${detail ? `: ${detail}` : ""}`,
    );
  }
  let config;
  try {
    config = JSON.parse(result.stdout);
  } catch {
    throw refuse("docker compose config printed output that is not JSON");
  }
  const pgService = config?.services?.postgres;
  if (!pgService || typeof pgService !== "object")
    throw refuse("Compose configuration has no services.postgres definition");
  const rawPgData = readPgDataEnv(pgService.environment);
  const rawVolumes = Array.isArray(pgService.volumes) ? pgService.volumes : [];
  const mounts = rawVolumes
    .map(normalizeMount)
    .map((m) => {
      if (!m) return null;
      const target = normalizeAbsolutePosix(m.target);
      return target ? { ...m, target } : null;
    })
    .filter(Boolean);

  let dataMounts;
  if (rawPgData !== null) {
    const pgData = normalizeAbsolutePosix(rawPgData);
    if (!pgData)
      throw refuse(`services.postgres PGDATA (${rawPgData}) is not a valid absolute POSIX path`);
    const covering = mounts.filter((m) => mountCoversDir(m.target, pgData));
    if (covering.length === 0)
      throw refuse(`services.postgres mounts no volume covering PGDATA (${pgData})`);
    const deepest = Math.max(...covering.map((m) => m.target.length));
    dataMounts = covering.filter((m) => m.target.length === deepest);
  } else {
    dataMounts = mounts.filter(
      (m) => m.target === "/var/lib/postgresql" || m.target.startsWith("/var/lib/postgresql/"),
    );
  }
  if (dataMounts.length === 0)
    throw refuse("services.postgres mounts no PostgreSQL data directory");
  if (dataMounts.length > 1)
    throw refuse(
      `services.postgres has ${dataMounts.length} PostgreSQL data mounts; cannot safely identify one volume`,
    );
  const [mount] = dataMounts;
  if (mount.type !== "volume" || !mount.source)
    throw refuse(
      `services.postgres data mount (${mount.target}) uses ${mount.type || "an unsupported mount"} instead of a named Docker volume`,
    );
  const declared = config?.volumes?.[mount.source];
  if (!declared || typeof declared !== "object")
    throw refuse(`mounted volume "${mount.source}" is not declared in Compose volumes`);
  if (typeof declared.name === "string" && declared.name !== "") return declared.name;
  if (declared.external === true) return mount.source;
  throw refuse(`Compose volumes.${mount.source} does not specify an effective Docker volume name`);
}

/** Fails when the PostgreSQL volume exists: it keeps the passwords from its first boot. */
function refuseExistingVolume(volume) {
  const result = spawnSync("docker", ["volume", "inspect", volume], {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
  });
  if (result.error?.code === "ENOENT")
    throw new Failure("docker was not found on PATH. Install Docker, then run this again.");
  if (result.error) throw new Failure(`Checking for ${volume}: ${result.error.message}`);
  // Only a definite "no such volume" lets --force go on; an unreachable daemon fails closed.
  if (result.status !== 0 && /no such volume/i.test(result.stderr ?? "")) return;
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? "");
    throw new Failure(
      `Could not check whether the database volume ${volume} exists, so --force stopped. ` +
        "Start Docker, then run this again.",
    );
  }
  throw new Failure(`Refusing --force: the database volume ${volume} already exists.

New POSTGRES_PASSWORD, REVIEWS_APP_PASSWORD or KEYRING_MASTER_KEY values cannot open that
database or decrypt its review data. Nothing was changed.

  To keep this installation, run without --force: existing secrets are kept.
  To change only Studio's sign-in password and session secret:
    node scripts/init-env.mjs --rotate-studio-password
  To start over and delete every store and review in it:
    docker compose down -v
    node scripts/quickstart.mjs --force --confirm-reset-secrets`);
}

// Each step is a command (`argv`) or an in-process action (`action`). The real run and
// --dry-run both walk this one list, so the printed plan is the executed sequence.
function buildSteps({ dir, force, confirmReset, pull }) {
  const compose = pull ? ["compose", "-f", "compose.yaml", "-f", "compose.prod.yaml"] : ["compose"];
  const docker = (...args) => ({
    argv: ["docker", ...compose, ...args],
    // The local demo uses HTTP even when it runs the production images.
    env: pull ? { ...process.env, ARCHWAY_REVIEWS_ENV: "development" } : process.env,
  });
  const resetFlags = force ? ["--force", ...(confirmReset ? ["--confirm-reset-secrets"] : [])] : [];
  return [
    ...(force
      ? [
          {
            name: "Check that no database volume is left",
            describe:
              "docker volume inspect <volume named by docker compose config --format json> " +
              "(stop if it exists, or if Compose cannot name it)",
            action: (state) => {
              // Explicit -f skips local overrides. Protect both projects' secrets.
              const volume = resolvePostgresVolume(dir, compose);
              refuseExistingVolume(volume);
              if (pull) {
                const local = resolvePostgresVolume(dir, ["compose"]);
                if (local !== volume) refuseExistingVolume(local);
              }
              // init-env replaces all three files on a reset. Keep the operator's URL assignment.
              const path = join(dir, "apps", "admin", ".env");
              if (existsSync(path)) {
                const content = readFileSync(path, "utf8");
                if (customPublicUrl(content))
                  state.publicUrlLine = content
                    .split(/\r?\n/)
                    .findLast((line) => /^\s*(?:export\s+)?REVIEWS_PUBLIC_API_URL\s*=/.test(line));
              }
            },
          },
        ]
      : []),
    {
      name: "Write the env files",
      argv: [process.execPath, INIT_ENV, "--dir", dir, ...resetFlags],
      capture: true,
      onSuccess: (out, state) => {
        if (state.publicUrlLine) {
          const path = join(dir, "apps", "admin", ".env");
          writeAtomic(path, readFileSync(path, "utf8") + "\n" + state.publicUrlLine + "\n");
        }
        Object.assign(state, localUrls(dir));
        state.envSummary = out.stdout.split("\n")[0];
      },
    },
    {
      name: "Start the stack",
      ...docker("up", "-d", ...(pull ? ["--no-build", "--pull", "always"] : ["--build"]), "--wait"),
    },
    {
      name: "Create the demo store",
      ...docker(
        "exec",
        "-T",
        "api",
        "node",
        "src/cli/reviews-cli-main.ts",
        "tenant",
        "create",
        "--host",
        "commerce",
        "--shop",
        "demo",
        "--seed-demo",
        "--json",
      ),
      capture: true,
      onSuccess: (out, state) => Object.assign(state, parseTenant(out.stdout)),
    },
    {
      name: "Configure Studio sign-in and widgets",
      describe:
        "set STUDIO_DEFAULT_TENANT_ID, REVIEWS_PUBLIC_KEY and REVIEWS_PUBLIC_API_URL in apps/admin/.env",
      action: (state) => configureStudio(dir, state),
    },
    { name: "Restart Studio", ...docker("up", "-d", "--wait", "studio") },
  ];
}

function runCommand(step, dir) {
  const [file, ...args] = step.argv;
  const result = spawnSync(file, args, {
    env: step.env,
    cwd: dir,
    encoding: "utf8",
    stdio: step.capture ? ["inherit", "pipe", "pipe"] : "inherit",
  });
  if (result.error?.code === "ENOENT" && file === "docker")
    throw new Failure("docker was not found on PATH. Install Docker, then run this again.");
  if (result.error) throw new Failure(`${step.name}: ${result.error.message}`);
  if (result.status !== 0) {
    if (step.capture) process.stderr.write(result.stderr ?? "");
    throw new Failure(
      `${step.name} failed (exit ${result.status ?? "signal"}).`,
      result.status || 1,
    );
  }
  return { stdout: result.stdout ?? "" };
}

function describe(step) {
  return step.describe ?? step.argv.join(" ");
}

function finish(state) {
  console.log(`
Archway Reviews is running.
  API ready check: ${state.apiUrl}${API_READY_PATH}
  OpenAPI explorer: ${state.apiUrl}/docs (when provided by the API build)
  Studio:          ${state.studioUrl}
  Store id:        ${state.tenantId}
  Public widget key: ${state.publicKey}

  Demo products: nw-mug, nw-blanket, nw-organizer

Inspect your Studio password locally:
  grep ^STUDIO_ADMIN_PASSWORD= apps/admin/.env
Launch the live playground (run pnpm install and pnpm build:widgets first):
  pnpm demo:playground --api ${state.apiUrl} --public-key ${state.publicKey} --product nw-mug`);
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        dir: { type: "string", default: "." },
        pull: { type: "boolean" },
        force: { type: "boolean", default: false },
        "confirm-reset-secrets": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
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
  if (values["confirm-reset-secrets"] && !values.force) {
    console.error(`--confirm-reset-secrets only applies together with --force.\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const dir = resolve(values.dir);
  const steps = buildSteps({
    dir,
    pull: values.pull,
    force: values.force,
    confirmReset: values["confirm-reset-secrets"],
  });
  if (values["dry-run"]) {
    console.log(`Dry run in ${dir}. Nothing will be run or changed. Steps:`);
    steps.forEach((step, i) => console.log(`  ${i + 1}. ${step.name}: ${describe(step)}`));
    return;
  }
  const state = {};
  try {
    steps.forEach((step, i) => {
      console.log(`[${i + 1}/${steps.length}] ${step.name}`);
      if (step.action) step.action(state);
      else {
        const out = runCommand(step, dir);
        step.onSuccess?.(out, state);
      }
      if (step.argv?.[1] === INIT_ENV && state.envSummary) console.log(state.envSummary);
    });
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    console.error(error.message);
    process.exitCode = error.exitCode;
    return;
  }
  finish(state);
}

main();
