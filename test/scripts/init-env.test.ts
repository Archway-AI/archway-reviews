// Runs under `node --test` and under vitest.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type TestContext = { skip(note?: string): void };
type TestFn = (name: string, fn: (t: TestContext) => void | Promise<void>) => unknown;
const { test } = (process.env.VITEST
  ? await import("vitest")
  : await import("node:test")) as unknown as { test: TestFn };

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/init-env.mjs");

function run(dir: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [SCRIPT, "--dir", dir, ...args], {
    encoding: "utf8",
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function parseEnv(content: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) env.set(match[1]!, match[2]!);
  }
  return env;
}

test("writes all three env files with strong, matching secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    const { status, output } = run(dir);
    assert.equal(status, 0, output);
    assert.match(output, /docker compose up -d/);
    assert.match(output, /pnpm tenant:create/);
    assert.ok(output.includes("grep ^STUDIO_ADMIN_PASSWORD= apps/admin/.env"));
    assert.ok(output.includes("node scripts/init-env.mjs --rotate-studio-password"));

    for (const path of [
      join(dir, ".env"),
      join(dir, ".env.api"),
      join(dir, "apps", "admin", ".env"),
    ])
      assert.equal(statSync(path).mode & 0o777, 0o600, path);
    const compose = parseEnv(readFileSync(join(dir, ".env"), "utf8"));
    const api = parseEnv(readFileSync(join(dir, ".env.api"), "utf8"));
    const studio = parseEnv(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"));

    for (const key of [
      "POSTGRES_PASSWORD",
      "REVIEWS_APP_PASSWORD",
      "CHECKOUT_SIGNING_SECRET",
      "SENDER_HMAC_SECRET",
    ]) {
      assert.ok(Buffer.byteLength(compose.get(key) ?? "") >= 32, key);
      assert.ok(!output.includes(compose.get(key)!), `${key} is printed`);
    }
    const master = compose.get("KEYRING_MASTER_KEY") ?? "";
    assert.equal(Buffer.from(master, "base64").length, 32);
    assert.equal(Buffer.from(master, "base64").toString("base64"), master);
    assert.equal(compose.get("BILLING_MODE"), "disabled");
    assert.equal(compose.get("MEDIA_STORAGE_DIR"), "/var/lib/archway-reviews/media");

    assert.equal(api.get("DEFAULT_SENDER_DOMAIN"), "reviews.example.com");
    assert.ok(Buffer.byteLength(api.get("ADMIN_HMAC_SECRET") ?? "") >= 32);
    assert.equal(studio.get("ADMIN_HMAC_SECRET"), api.get("ADMIN_HMAC_SECRET"));
    assert.ok(Buffer.byteLength(studio.get("STUDIO_SESSION_SECRET") ?? "") >= 32);
    const password = studio.get("STUDIO_ADMIN_PASSWORD") ?? "";
    assert.ok(password.length >= 12 && password.length <= 1024);
    assert.ok(!output.includes(password), "the Studio password is printed");

    const values = [...compose.values(), ...api.values(), ...studio.values()];
    assert.ok(values.every((value) => !/^(?:REPLACE_WITH_|CHANGE_ME)/i.test(value)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each run generates different secrets", () => {
  const first = mkdtempSync(join(tmpdir(), "init-env-"));
  const second = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(first);
    run(second);
    const a = parseEnv(readFileSync(join(first, ".env"), "utf8"));
    const b = parseEnv(readFileSync(join(second, ".env"), "utf8"));
    assert.notEqual(a.get("POSTGRES_PASSWORD"), b.get("POSTGRES_PASSWORD"));
    assert.notEqual(a.get("KEYRING_MASTER_KEY"), b.get("KEYRING_MASTER_KEY"));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("a second run changes nothing and succeeds", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const composeBefore = readFileSync(join(dir, ".env"), "utf8");
    const apiBefore = readFileSync(join(dir, ".env.api"), "utf8");
    const studioBefore = readFileSync(join(dir, "apps", "admin", ".env"), "utf8");
    const { status, output } = run(dir);
    assert.equal(status, 0, output);
    assert.match(output, /Nothing changed/);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), composeBefore);
    assert.equal(readFileSync(join(dir, ".env.api"), "utf8"), apiBefore);
    assert.equal(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"), studioBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses to write when only some files exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const studioBefore = readFileSync(join(dir, "apps", "admin", ".env"), "utf8");
    rmSync(join(dir, ".env.api"));
    const { status, output } = run(dir);
    assert.equal(status, 1);
    assert.match(output, /--force/);
    assert.throws(() => statSync(join(dir, ".env.api")));
    assert.equal(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"), studioBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FILES = [".env", ".env.api", join("apps", "admin", ".env")];
const snapshot = (dir: string) => [
  readFileSync(join(dir, ".env"), "utf8"),
  readFileSync(join(dir, ".env.api"), "utf8"),
  readFileSync(join(dir, "apps", "admin", ".env"), "utf8"),
];
const STAMPED_BACKUP = /^\.\d{4}-\d{2}-\d{2}T[\d-]+Z\.bak$/;
type Backup = { name: string; mode: number; content: string };
/** Every `<file>.<timestamp>.bak` in `parent`. */
function backupsIn(parent: string): Backup[] {
  const found: Backup[] = [];
  for (const name of readdirSync(parent).filter((entry) => entry.endsWith(".bak"))) {
    found.push({
      name,
      mode: statSync(join(parent, name)).mode & 0o777,
      content: readFileSync(join(parent, name), "utf8"),
    });
  }
  return found;
}
/** The backups of `base` (".env" or ".env.api") among `found`. */
const backupsOf = (found: Backup[], base: string) =>
  found.filter(({ name }) => name.startsWith(base) && STAMPED_BACKUP.test(name.slice(base.length)));

test("bare --force refuses on an existing installation and changes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const before = snapshot(dir);
    const { status, output } = run(dir, "--force");
    assert.equal(status, 1, output);
    assert.match(output, /POSTGRES_PASSWORD, REVIEWS_APP_PASSWORD or KEYRING_MASTER_KEY/);
    assert.match(output, /--rotate-studio-password/);
    assert.match(output, /--force --confirm-reset-secrets/);
    assert.match(output, /docker compose down -v/);
    assert.deepEqual(snapshot(dir), before);
    assert.deepEqual(
      [
        backupsOf(backupsIn(dir), ".env"),
        backupsOf(backupsIn(dir), ".env.api"),
        backupsOf(backupsIn(join(dir, "apps", "admin")), ".env"),
      ],
      [[], [], []],
    );
    for (const value of parseEnv(before.join("\n")).values())
      if (value.length >= 12) assert.ok(!output.includes(value), "a secret is printed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bare --force refuses when only the store id marks the installation", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    mkdirSync(join(dir, "apps", "admin"), { recursive: true });
    const studio = `STUDIO_ADMIN_PASSWORD=\nSTUDIO_DEFAULT_TENANT_ID=${"1".repeat(8)}-2222-4333-8444-555555555555\n`;
    writeFileSync(join(dir, "apps", "admin", ".env"), studio);
    const { status, output } = run(dir, "--force");
    assert.equal(status, 1, output);
    assert.match(output, /STUDIO_DEFAULT_TENANT_ID/);
    assert.equal(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"), studio);
    assert.throws(() => statSync(join(dir, ".env")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bare --force still fills in env files that hold no installation secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    writeFileSync(join(dir, ".env"), "POSTGRES_PASSWORD=\n# KEYRING_MASTER_KEY=old\n");
    const { status, output } = run(dir, "--force");
    assert.equal(status, 0, output);
    assert.ok(parseEnv(readFileSync(join(dir, ".env"), "utf8")).get("POSTGRES_PASSWORD"));
    assert.equal(backupsOf(backupsIn(dir), ".env").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--force --confirm-reset-secrets backs up every file (0600) and replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const before = snapshot(dir);
    const { status, output } = run(dir, "--force", "--confirm-reset-secrets");
    assert.equal(status, 0, output);
    assert.match(output, /Backed up/);
    const after = snapshot(dir);
    const backups = [
      backupsOf(backupsIn(dir), ".env"),
      backupsOf(backupsIn(dir), ".env.api"),
      backupsOf(backupsIn(join(dir, "apps", "admin")), ".env"),
    ];
    backups.forEach((found, i) => {
      const file = FILES[i]!;
      assert.equal(found.length, 1, `${file} should have exactly one backup`);
      assert.equal(found[0]!.mode, 0o600, file);
      assert.equal(found[0]!.content, before[i], file);
      assert.notEqual(after[i], before[i], file);
    });
    for (const file of FILES) assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600, file);
    const [compose, api, studio] = snapshot(dir).map(parseEnv);
    const [oldCompose] = before.map(parseEnv);
    for (const key of ["POSTGRES_PASSWORD", "REVIEWS_APP_PASSWORD", "KEYRING_MASTER_KEY"])
      assert.notEqual(compose!.get(key), oldCompose!.get(key), key);
    assert.equal(studio!.get("ADMIN_HMAC_SECRET"), api!.get("ADMIN_HMAC_SECRET"));
    const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const untouched = (content: string) =>
  content.split("\n").filter((line) => !/^STUDIO_(ADMIN_PASSWORD|SESSION_SECRET)=/.test(line));

test("--rotate-studio-password rotates only the Studio password and session secret", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  const tenantId = "11111111-2222-4333-8444-555555555555";
  try {
    run(dir);
    const studioPath = join(dir, "apps", "admin", ".env");
    const original = readFileSync(studioPath, "utf8")
      .replace("# STUDIO_DEFAULT_TENANT_ID=", `STUDIO_DEFAULT_TENANT_ID=${tenantId}`)
      .replace("# REVIEWS_PUBLIC_KEY=", "REVIEWS_PUBLIC_KEY=pk_demo")
      .replace("# REVIEWS_PUBLIC_API_URL=", "REVIEWS_PUBLIC_API_URL=");
    writeFileSync(studioPath, original);
    const [composeBefore, apiBefore] = snapshot(dir);
    const old = parseEnv(original);

    const { status, output } = run(dir, "--rotate-studio-password");
    assert.equal(status, 0, output);
    assert.match(output, /docker compose up -d studio/);

    assert.equal(readFileSync(join(dir, ".env"), "utf8"), composeBefore);
    assert.equal(readFileSync(join(dir, ".env.api"), "utf8"), apiBefore);
    const rotated = readFileSync(studioPath, "utf8");
    const fresh = parseEnv(rotated);
    assert.equal(statSync(studioPath).mode & 0o777, 0o600);
    assert.notEqual(fresh.get("STUDIO_ADMIN_PASSWORD"), old.get("STUDIO_ADMIN_PASSWORD"));
    assert.notEqual(fresh.get("STUDIO_SESSION_SECRET"), old.get("STUDIO_SESSION_SECRET"));
    assert.ok((fresh.get("STUDIO_ADMIN_PASSWORD") ?? "").length >= 12);
    assert.ok(Buffer.byteLength(fresh.get("STUDIO_SESSION_SECRET") ?? "") >= 32);
    assert.ok(!output.includes(fresh.get("STUDIO_ADMIN_PASSWORD")!), "the new password is printed");
    assert.equal(fresh.get("ADMIN_HMAC_SECRET"), old.get("ADMIN_HMAC_SECRET"));
    assert.equal(fresh.get("STUDIO_DEFAULT_TENANT_ID"), tenantId);
    assert.deepEqual(untouched(rotated), untouched(original));

    const studioBackups = backupsOf(backupsIn(join(dir, "apps", "admin")), ".env");
    assert.equal(studioBackups.length, 1);
    assert.equal(studioBackups[0]!.mode, 0o600);
    assert.equal(studioBackups[0]!.content, original);
    assert.deepEqual(
      [backupsOf(backupsIn(dir), ".env"), backupsOf(backupsIn(dir), ".env.api")],
      [[], []],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--rotate-session is an alias and refuses to run without apps/admin/.env", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    const missing = run(dir, "--rotate-session");
    assert.equal(missing.status, 1);
    assert.match(missing.output, /init-env\.mjs first/);
    run(dir);
    const before = parseEnv(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"));
    assert.equal(run(dir, "--rotate-session").status, 0);
    const after = parseEnv(readFileSync(join(dir, "apps", "admin", ".env"), "utf8"));
    assert.notEqual(after.get("STUDIO_SESSION_SECRET"), before.get("STUDIO_SESSION_SECRET"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conflicting or orphaned reset flags are usage errors that change nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const before = snapshot(dir);
    assert.equal(run(dir, "--confirm-reset-secrets").status, 2);
    assert.equal(run(dir, "--rotate-studio-password", "--force").status, 2);
    assert.deepEqual(snapshot(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the generated .env satisfies every variable compose.yaml requires", () => {
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const env = parseEnv(readFileSync(join(dir, ".env"), "utf8"));
    const compose = readFileSync(join(ROOT, "compose.yaml"), "utf8");
    const required = [...compose.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]!);
    assert.ok(required.length >= 5, "compose.yaml declares its required variables");
    for (const name of required) assert.ok(env.get(name), `${name} missing from .env`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docker compose config accepts the generated .env", (t) => {
  try {
    execFileSync("docker", ["compose", "version"], { stdio: "ignore" });
  } catch {
    t.skip("docker compose is not installed");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "init-env-"));
  try {
    run(dir);
    const files: string[] = [];
    for (const file of ["compose.yaml", "compose.prod.yaml", "deploy/caddy/compose.caddy.yaml"]) {
      files.push("-f", join(ROOT, file));
      const result = spawnSync(
        "docker",
        ["compose", "--env-file", join(dir, ".env"), ...files, "config", "--format", "json"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ARCHWAY_REVIEWS_TAG: "test-tag",
            ARCHWAY_REVIEWS_ENV: "production",
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const { services } = JSON.parse(result.stdout);
      if (file === "compose.yaml") {
        assert.ok(services.api.build);
        continue;
      }
      for (const name of ["migrate", "api", "studio"]) {
        assert.equal(services[name].build, undefined);
        assert.equal(
          services[name].image,
          `ghcr.io/archway-ai/archway-reviews${name === "studio" ? "-studio" : ""}:test-tag`,
        );
      }
      assert.equal(services.api.environment.NODE_ENV, "production");
      if (services.caddy) {
        assert.equal(services.api.ports?.length ?? 0, 0);
        assert.equal(services.studio.ports?.length ?? 0, 0);
        assert.equal(services.api.environment.TRUST_PROXY_HOPS, "1");
        assert.equal(services.studio.environment.STUDIO_TRUST_PROXY, "true");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
