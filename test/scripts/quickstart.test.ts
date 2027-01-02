// Runs under `node --test` and under vitest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

type TestContext = { skip(note?: string): void };
type TestFn = (name: string, fn: (t: TestContext) => void | Promise<void>) => unknown;
const { test } = (process.env.VITEST
  ? await import("vitest")
  : await import("node:test")) as unknown as { test: TestFn };

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/quickstart.mjs");
const UUID_A = "11111111-2222-4333-8444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const PUBLIC_KEY = "pk_test_quickstart";

const FAKE_DOCKER = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + "\\n");
if (args.includes("up") && !args.includes("studio")) {
  process.loadEnvFile(".env");
  console.log("Compose inputs:", process.env.PORT, process.env.APP_BASE_URL ?? "(default)");
}
if (args[0] === "compose" && args.includes("config")) {
  if (!process.env.FAKE_COMPOSE_CONFIG || process.env.FAKE_COMPOSE_CONFIG === "__FAIL__") {
    console.error("no configuration file provided: not found");
    process.exit(1);
  }
  console.log(process.env.FAKE_COMPOSE_CONFIG);
  process.exit(0);
}
if (args[0] === "volume" && args[1] === "inspect") {
  if (process.env.FAKE_DAEMON_DOWN) {
    console.error("Cannot connect to the Docker daemon. Is the docker daemon running?");
    process.exit(1);
  }
  if (process.env.FAKE_VOLUME_EXISTS === args[2]) process.exit(0);
  console.error("Error response from daemon: get " + args[2] + ": no such volume");
  process.exit(1);
}
if (args.includes("tenant") && args.includes("create")) {
  if (process.env.FAKE_DOCKER_GARBAGE) {
    console.log("not json at all");
  } else {
    console.log(JSON.stringify({
      tenantId: process.env.FAKE_TENANT_ID,
      publicKey: "${PUBLIC_KEY}",
      host: "commerce",
      shopKey: "demo",
      created: true,
      demo: true,
    }));
  }
}
`;

type Fixture = { work: string; dir: string; log: string; cleanup: () => void };

function fixture(): Fixture {
  const work = mkdtempSync(join(tmpdir(), "quickstart-"));
  const bin = join(work, "bin");
  const dir = join(work, "project");
  const docker = join(bin, "docker");
  for (const path of [bin, dir]) mkdirSync(path, { recursive: true });
  writeFileSync(docker, FAKE_DOCKER);
  chmodSync(docker, 0o755);
  return {
    work,
    dir,
    log: join(work, "docker.log"),
    cleanup: () => rmSync(work, { recursive: true, force: true }),
  };
}

const composeConfig = (
  volumeKey: string,
  volumeName: string,
  projectName = "archway-reviews",
  target = "/var/lib/postgresql",
) =>
  JSON.stringify({
    name: projectName,
    services: {
      postgres: {
        volumes: [{ type: "volume", source: volumeKey, target }],
      },
    },
    volumes: { [volumeKey]: { name: volumeName } },
  });

const DEFAULT_CONFIG = composeConfig("postgres-data", "archway-reviews_postgres-data");

function run(f: Fixture, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, "--dir", f.dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PORT: undefined,
      APP_BASE_URL: undefined,
      STUDIO_PORT: undefined,
      PATH: `${join(f.work, "bin")}:${process.env.PATH}`,
      FAKE_DOCKER_LOG: f.log,
      FAKE_TENANT_ID: UUID_A,
      COMPOSE_PROJECT_NAME: "",
      FAKE_COMPOSE_CONFIG: DEFAULT_CONFIG,
      ...env,
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function cat(path: string): string {
  const result = spawnSync("cat", [path], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function dockerCalls(f: Fixture): string[][] {
  if (!existsSync(f.log)) return [];
  return cat(f.log)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

const studioEnvPath = (f: Fixture) => join(f.dir, "apps", "admin", ".env");

function secretValues(f: Fixture): string[] {
  return [".env", ".env.api", join("apps", "admin", ".env")].flatMap((file) =>
    cat(join(f.dir, file))
      .split("\n")
      .map((line) => /^([A-Z][A-Z0-9_]*)=(.+)$/.exec(line))
      .filter(
        (m): m is RegExpExecArray =>
          m !== null && m[1] !== "STUDIO_DEFAULT_TENANT_ID" && !m[1]!.startsWith("REVIEWS_PUBLIC_"),
      )
      .map((m) => m[2]!)
      .filter((value) => value.length >= 12),
  );
}

function tenantLines(f: Fixture): string[] {
  return cat(studioEnvPath(f))
    .split("\n")
    .filter((line) => /STUDIO_DEFAULT_TENANT_ID=/.test(line));
}

const EXPECTED_CALLS = [
  ["compose", "up", "-d", "--build", "--wait"],
  [
    "compose",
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
  ],
  ["compose", "up", "-d", "--wait", "studio"],
];

test("a fresh directory goes from nothing to a running demo store", () => {
  const f = fixture();
  try {
    const { status, output } = run(f, []);
    assert.equal(status, 0, output);
    assert.deepEqual(dockerCalls(f), EXPECTED_CALLS);
    assert.deepEqual(tenantLines(f), [`STUDIO_DEFAULT_TENANT_ID=${UUID_A}`]);
    assert.equal(statSync(studioEnvPath(f)).mode & 0o777, 0o600);
    for (const expected of [
      "http://localhost:3000/readyz",
      "http://localhost:4420",
      "http://localhost:3000/docs",
      "nw-mug, nw-blanket, nw-organizer",
      "grep ^STUDIO_ADMIN_PASSWORD= apps/admin/.env",
      `pnpm demo:playground --api http://localhost:3000 --public-key ${PUBLIC_KEY} --product nw-mug`,
      UUID_A,
      PUBLIC_KEY,
      "apps/admin/.env",
    ])
      assert.ok(output.includes(expected), `output lacks ${expected}`);
    const secrets = secretValues(f);
    assert.ok(secrets.length >= 8);
    for (const secret of secrets) assert.ok(!output.includes(secret), "a secret is printed");
  } finally {
    f.cleanup();
  }
});

test("a rerun keeps the secrets and replaces the store id line", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const secretsBefore = secretValues(f);
    const { status, output } = run(f, [], { FAKE_TENANT_ID: UUID_B });
    assert.equal(status, 0, output);
    assert.deepEqual(secretValues(f), secretsBefore);
    assert.deepEqual(tenantLines(f), [`STUDIO_DEFAULT_TENANT_ID=${UUID_B}`]);
    assert.equal(statSync(studioEnvPath(f)).mode & 0o777, 0o600);
    assert.equal(dockerCalls(f).length, EXPECTED_CALLS.length * 2);

    assert.equal(run(f, [], { FAKE_TENANT_ID: UUID_B }).status, 0);
    assert.deepEqual(tenantLines(f), [`STUDIO_DEFAULT_TENANT_ID=${UUID_B}`]);
  } finally {
    f.cleanup();
  }
});

test("partial env files stop the run before any docker command", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.dir, ".env"), "POSTGRES_PASSWORD=keep-me-as-is\n");
    const { status, output } = run(f, []);
    assert.notEqual(status, 0);
    assert.match(output, /--force/);
    assert.deepEqual(dockerCalls(f), []);
    assert.equal(cat(join(f.dir, ".env")), "POSTGRES_PASSWORD=keep-me-as-is\n");
  } finally {
    f.cleanup();
  }
});

test("--dry-run lists the commands and changes nothing", () => {
  const f = fixture();
  try {
    const { status, output } = run(f, ["--dry-run"]);
    assert.equal(status, 0, output);
    assert.deepEqual(readdirSync(f.dir), []);
    assert.deepEqual(dockerCalls(f), []);
    assert.match(output, /docker compose up -d --wait\b/);
    assert.match(output, /docker compose exec -T api .*tenant create/);
    assert.match(output, /docker compose up -d --wait studio/);
  } finally {
    f.cleanup();
  }
});

test("unusable tenant create output fails without touching Studio", () => {
  const f = fixture();
  try {
    const { status, output } = run(f, [], { FAKE_DOCKER_GARBAGE: "1" });
    assert.notEqual(status, 0, output);
    assert.equal(dockerCalls(f).length, 2);
    assert.ok(!dockerCalls(f).some((call) => call.includes("studio")));
    assert.deepEqual(tenantLines(f), ["# STUDIO_DEFAULT_TENANT_ID="]);
  } finally {
    f.cleanup();
  }
});

test("a tenant id that is not a UUID is rejected", () => {
  const f = fixture();
  try {
    const { status } = run(f, [], { FAKE_TENANT_ID: "not-a-uuid" });
    assert.notEqual(status, 0);
    assert.deepEqual(tenantLines(f), ["# STUDIO_DEFAULT_TENANT_ID="]);
    assert.equal(dockerCalls(f).length, 2);
  } finally {
    f.cleanup();
  }
});

test("a missing docker binary is reported clearly", () => {
  const f = fixture();
  try {
    const result = spawnSync(process.execPath, [SCRIPT, "--dir", f.dir], {
      encoding: "utf8",
      env: { ...process.env, PATH: join(f.work, "empty") },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /docker/i);
  } finally {
    f.cleanup();
  }
});

const VOLUME = "archway-reviews_postgres-data";
const VOLUME_CHECK = ["volume", "inspect", VOLUME];
const CONFIG_CALL = ["compose", "config", "--format", "json"];
const ENV_FILES = [".env", ".env.api", join("apps", "admin", ".env")];
const envSnapshot = (f: Fixture) => ENV_FILES.map((file) => cat(join(f.dir, file)));
const backups = (f: Fixture) =>
  ENV_FILES.flatMap((file) => {
    const parent = dirname(join(f.dir, file));
    const base = file.split("/").at(-1)!;
    return readdirSync(parent)
      .filter(
        (name) =>
          name.startsWith(`${base}.`) && /^\d{4}-[\dT-]+Z\.bak$/.test(name.slice(base.length + 1)),
      )
      .map((name) => join(parent, name));
  });
const composeCalls = (f: Fixture) =>
  dockerCalls(f).filter((call) => call[0] === "compose" && call[1] !== "config");

test("bare --force on an existing installation refuses and keeps every secret", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    const callsBefore = composeCalls(f).length;
    const { status, output } = run(f, ["--force"], { FAKE_TENANT_ID: UUID_B });
    assert.notEqual(status, 0, output);
    assert.match(output, /--rotate-studio-password/);
    assert.match(output, /--force --confirm-reset-secrets/);
    assert.deepEqual(envSnapshot(f), before);
    assert.deepEqual(tenantLines(f), [`STUDIO_DEFAULT_TENANT_ID=${UUID_A}`]);
    assert.deepEqual(backups(f), []);
    assert.equal(composeCalls(f).length, callsBefore, "a compose command ran");
    for (const secret of secretValues(f))
      assert.ok(!output.includes(secret), "a secret is printed");
  } finally {
    f.cleanup();
  }
});

test("--force stops while the database volume exists, even with --confirm-reset-secrets", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    for (const args of [["--force"], ["--force", "--confirm-reset-secrets"]]) {
      const { status, output } = run(f, args, { FAKE_VOLUME_EXISTS: VOLUME });
      assert.notEqual(status, 0, output);
      assert.match(output, new RegExp(`${VOLUME} already exists`));
      assert.match(output, /docker compose down -v/);
      assert.deepEqual(dockerCalls(f).at(-1), VOLUME_CHECK);
    }
    assert.deepEqual(envSnapshot(f), before);
    assert.deepEqual(backups(f), []);
    assert.equal(composeCalls(f).length, EXPECTED_CALLS.length);
  } finally {
    f.cleanup();
  }
});

test("--force --confirm-reset-secrets after a wipe backs up and replaces the env files", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const studio = studioEnvPath(f);
    const custom = "REVIEWS_PUBLIC_API_URL=https://reviews.example.com";
    writeFileSync(studio, cat(studio).replace(/^REVIEWS_PUBLIC_API_URL=.*$/m, custom));
    const before = envSnapshot(f);
    writeFileSync(join(f.work, "docker.log"), "");
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
      FAKE_TENANT_ID: UUID_B,
    });
    assert.equal(status, 0, output);
    assert.deepEqual(dockerCalls(f), [CONFIG_CALL, VOLUME_CHECK, ...EXPECTED_CALLS]);
    assert.ok(cat(studio).split("\n").includes(custom));
    const saved = backups(f);
    assert.equal(saved.length, ENV_FILES.length);
    for (const backup of saved) assert.equal(statSync(backup).mode & 0o777, 0o600, backup);
    assert.deepEqual(saved.map((backup) => cat(backup)).toSorted(), before.toSorted());
    envSnapshot(f).forEach((content, i) => assert.notEqual(content, before[i], ENV_FILES[i]));
    assert.deepEqual(tenantLines(f), [`STUDIO_DEFAULT_TENANT_ID=${UUID_B}`]);
    for (const secret of secretValues(f))
      assert.ok(!output.includes(secret), "a secret is printed");
  } finally {
    f.cleanup();
  }
});

test("--force inspects the volume of a custom project name that compose config resolves", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    const customVolume = "acme-reviews_postgres-data";
    writeFileSync(f.log, "");
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
      FAKE_COMPOSE_CONFIG: composeConfig("postgres-data", customVolume, "acme-reviews"),
      FAKE_VOLUME_EXISTS: customVolume,
    });
    assert.notEqual(status, 0, output);
    assert.match(output, new RegExp(`${customVolume} already exists`));
    assert.deepEqual(dockerCalls(f), [CONFIG_CALL, ["volume", "inspect", customVolume]]);
    assert.deepEqual(envSnapshot(f), before);
    assert.deepEqual(backups(f), []);
  } finally {
    f.cleanup();
  }
});

test("--force stops when Docker cannot say whether the database volume exists", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
      FAKE_DAEMON_DOWN: "1",
    });
    assert.notEqual(status, 0, output);
    assert.match(output, /Could not check whether the database volume/);
    assert.deepEqual(envSnapshot(f), before);
    assert.deepEqual(backups(f), []);
    assert.equal(composeCalls(f).length, EXPECTED_CALLS.length);
  } finally {
    f.cleanup();
  }
});

test("--confirm-reset-secrets without --force is a usage error", () => {
  const f = fixture();
  try {
    const { status, output } = run(f, ["--confirm-reset-secrets"]);
    assert.equal(status, 2, output);
    assert.deepEqual(readdirSync(f.dir), []);
    assert.deepEqual(dockerCalls(f), []);
  } finally {
    f.cleanup();
  }
});

test("--force --dry-run lists the volume check first and runs nothing", () => {
  const f = fixture();
  try {
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets", "--dry-run"]);
    assert.equal(status, 0, output);
    assert.match(output, /1\. .*docker volume inspect .*docker compose config/);
    assert.match(output, /init-env\.mjs .*--force --confirm-reset-secrets/);
    assert.deepEqual(readdirSync(f.dir), []);
    assert.deepEqual(dockerCalls(f), []);
  } finally {
    f.cleanup();
  }
});

const REFUSED = /Refusing --force: could not work out the database volume name/;

test("--force refuses, and deletes nothing, when Compose cannot name the database volume", () => {
  const cases: [string, string, RegExp][] = [
    ["invalid config (non-zero exit)", "__FAIL__", /exited 1: no configuration file/],
    ["malformed JSON", "{not json", /not JSON/],
    ["empty object", "{}", /no services\.postgres definition/],
    [
      "project name without postgres service",
      JSON.stringify({ name: "acme" }),
      /no services\.postgres definition/,
    ],
    [
      "postgres service with no data mount",
      JSON.stringify({ name: "acme", services: { postgres: { volumes: [] } } }),
      /mounts no PostgreSQL data directory/,
    ],
    [
      "bind mount for postgres data",
      JSON.stringify({
        name: "acme",
        services: {
          postgres: {
            volumes: [{ type: "bind", source: "./pgdata", target: "/var/lib/postgresql" }],
          },
        },
      }),
      /uses bind instead of a named Docker volume/,
    ],
    [
      "anonymous volume for postgres data",
      JSON.stringify({
        name: "acme",
        services: {
          postgres: {
            volumes: [{ type: "volume", source: "", target: "/var/lib/postgresql" }],
          },
        },
      }),
      /instead of a named Docker volume/,
    ],
    [
      "declared volume missing effective name",
      JSON.stringify({
        name: "acme",
        services: {
          postgres: {
            volumes: [{ type: "volume", source: "postgres-data", target: "/var/lib/postgresql" }],
          },
        },
        volumes: { "postgres-data": {} },
      }),
      /does not specify an effective Docker volume name/,
    ],
    [
      "mounted volume missing from top-level volumes",
      JSON.stringify({
        name: "acme",
        services: {
          postgres: {
            volumes: [{ type: "volume", source: "pg-prod", target: "/var/lib/postgresql" }],
          },
        },
        volumes: { "postgres-data": { name: "acme_postgres-data" } },
      }),
      /mounted volume "pg-prod" is not declared/,
    ],
  ];
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    for (const [label, config, why] of cases) {
      writeFileSync(f.log, "");
      const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
        FAKE_COMPOSE_CONFIG: config,
        FAKE_VOLUME_EXISTS: "archway-reviews_postgres-data",
      });
      assert.notEqual(status, 0, label);
      assert.match(output, REFUSED, label);
      assert.match(output, why, label);
      assert.match(output, /Nothing was deleted or changed/, label);
      assert.deepEqual(dockerCalls(f), [CONFIG_CALL], `${label}: only the config call ran`);
      assert.deepEqual(envSnapshot(f), before, label);
      assert.deepEqual(backups(f), [], label);
    }
  } finally {
    f.cleanup();
  }
});

test("--force refuses when docker cannot be started", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    writeFileSync(f.log, "");
    // A docker whose interpreter is missing fails to spawn, like an unusable install.
    writeFileSync(join(f.work, "bin", "docker"), "#!/nonexistent/interpreter\n");
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
      PATH: join(f.work, "bin"),
    });
    assert.notEqual(status, 0, output);
    assert.match(output, /docker was not found on PATH/);
    assert.deepEqual(dockerCalls(f), []);
    assert.deepEqual(envSnapshot(f), before);
    assert.deepEqual(backups(f), []);
  } finally {
    f.cleanup();
  }
});

test("--force follows the actual mounted PostgreSQL volume key and explicit volume name", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);
    // The override renames the volume; the project name must not leak into it.
    writeFileSync(f.log, "");
    const { status, output } = run(f, ["--force", "--confirm-reset-secrets"], {
      FAKE_COMPOSE_CONFIG: composeConfig("postgres-data", "custom-pg", "archway-reviews"),
      FAKE_VOLUME_EXISTS: "custom-pg",
    });
    assert.notEqual(status, 0, output);
    assert.match(output, /custom-pg already exists/);
    assert.deepEqual(dockerCalls(f), [CONFIG_CALL, ["volume", "inspect", "custom-pg"]]);
    assert.deepEqual(envSnapshot(f), before);

    // Override mounts a different volume key (pg-prod) while postgres-data stays unused.
    const remapped = JSON.stringify({
      name: "archway-reviews",
      services: {
        postgres: {
          volumes: [{ type: "volume", source: "pg-prod", target: "/var/lib/postgresql" }],
        },
      },
      volumes: {
        "postgres-data": { name: "archway-reviews_postgres-data" },
        "pg-prod": { name: "archway-reviews_pg-prod" },
      },
    });
    writeFileSync(f.log, "");
    const second = run(f, ["--force", "--confirm-reset-secrets"], {
      FAKE_COMPOSE_CONFIG: remapped,
      FAKE_VOLUME_EXISTS: "archway-reviews_pg-prod",
    });
    assert.notEqual(second.status, 0, second.output);
    assert.match(second.output, /archway-reviews_pg-prod already exists/);
    assert.deepEqual(dockerCalls(f), [
      CONFIG_CALL,
      ["volume", "inspect", "archway-reviews_pg-prod"],
    ]);
    assert.deepEqual(envSnapshot(f), before);
  } finally {
    f.cleanup();
  }
});

const dualMountConfig = (environment: unknown) =>
  JSON.stringify({
    name: "acme",
    services: {
      postgres: {
        environment,
        volumes: [
          { type: "volume", source: "postgres-data", target: "/var/lib/postgresql" },
          { type: "volume", source: "pg-prod", target: "/data/pg" },
        ],
      },
    },
    volumes: {
      "postgres-data": { name: "acme_postgres-data" },
      "pg-prod": { name: "custom-pg" },
    },
  });

test("--force treats explicit PGDATA as authoritative and refuses unrelated, child-only, relative or ambiguous mounts", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const before = envSnapshot(f);

    // Explicit PGDATA=/data//pg/18/docker with both /var/lib/postgresql and /data/pg mounted:
    // must inspect ONLY custom-pg (ignoring unrelated acme_postgres-data).
    for (const envShape of [
      { PGDATA: "/data//pg/18/docker" },
      ["PGDATA=/data//pg/../pg/18/docker"],
    ]) {
      writeFileSync(f.log, "");
      const res = run(f, ["--force", "--confirm-reset-secrets"], {
        FAKE_COMPOSE_CONFIG: dualMountConfig(envShape),
        FAKE_VOLUME_EXISTS: "custom-pg",
      });
      assert.notEqual(res.status, 0, res.output);
      assert.match(res.output, /custom-pg already exists/);
      assert.deepEqual(dockerCalls(f), [CONFIG_CALL, ["volume", "inspect", "custom-pg"]]);
      assert.deepEqual(envSnapshot(f), before);
    }

    const refuseCases: [string, string, RegExp][] = [
      [
        "explicit PGDATA outside the only /var/lib/postgresql mount",
        JSON.stringify({
          name: "acme",
          services: {
            postgres: {
              environment: { PGDATA: "/data/pg/18/docker" },
              volumes: [{ type: "volume", source: "postgres-data", target: "/var/lib/postgresql" }],
            },
          },
          volumes: { "postgres-data": { name: "acme_postgres-data" } },
        }),
        /mounts no volume covering PGDATA/,
      ],
      [
        "child-only mount beneath PGDATA",
        JSON.stringify({
          name: "acme",
          services: {
            postgres: {
              environment: { PGDATA: "/data/pg" },
              volumes: [{ type: "volume", source: "pg-wal", target: "/data/pg/pg_wal" }],
            },
          },
          volumes: { "pg-wal": { name: "acme_pg-wal" } },
        }),
        /mounts no volume covering PGDATA/,
      ],
      [
        "relative PGDATA path",
        JSON.stringify({
          name: "acme",
          services: {
            postgres: {
              environment: { PGDATA: "pgdata" },
              volumes: [{ type: "volume", source: "postgres-data", target: "/var/lib/postgresql" }],
            },
          },
          volumes: { "postgres-data": { name: "acme_postgres-data" } },
        }),
        /not a valid absolute POSIX path/,
      ],
      [
        "deepest covering mount for PGDATA is a bind mount",
        JSON.stringify({
          name: "acme",
          services: {
            postgres: {
              environment: { PGDATA: "/data/pg/18/docker" },
              volumes: [
                { type: "volume", source: "root-vol", target: "/data" },
                { type: "bind", source: "./pg", target: "/data/pg" },
              ],
            },
          },
          volumes: { "root-vol": { name: "acme_root-vol" } },
        }),
        /uses bind instead of a named Docker volume/,
      ],
      [
        "ambiguous multiple PostgreSQL data mounts",
        JSON.stringify({
          name: "acme",
          services: {
            postgres: {
              volumes: [
                { type: "volume", source: "pg-a", target: "/var/lib/postgresql" },
                { type: "volume", source: "pg-b", target: "/var/lib/postgresql/data" },
              ],
            },
          },
          volumes: {
            "pg-a": { name: "acme_pg-a" },
            "pg-b": { name: "acme_pg-b" },
          },
        }),
        /has 2 PostgreSQL data mounts/,
      ],
    ];

    for (const [label, config, why] of refuseCases) {
      writeFileSync(f.log, "");
      const res = run(f, ["--force", "--confirm-reset-secrets"], {
        FAKE_COMPOSE_CONFIG: config,
      });
      assert.notEqual(res.status, 0, label);
      assert.match(res.output, REFUSED, label);
      assert.match(res.output, why, label);
      assert.deepEqual(dockerCalls(f), [CONFIG_CALL], `${label}: must not inspect or run init`);
      assert.deepEqual(envSnapshot(f), before, label);
      assert.deepEqual(backups(f), [], label);
    }
  } finally {
    f.cleanup();
  }
});

test("scripts/quickstart.sh works with zero args under /bin/bash (Bash 3.2 set -u safe)", () => {
  const dir = mkdtempSync(join(tmpdir(), "quickstart-sh-"));
  try {
    const stubNode = join(dir, "node");
    writeFileSync(stubNode, '#!/bin/sh\nprintf "NODE_STUB:%s\\n" "$*"\n', { mode: 0o755 });
    const res = spawnSync("/bin/bash", [join(ROOT, "scripts", "quickstart.sh")], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /NODE_STUB:.*quickstart\.mjs$/);
    const withUp = spawnSync(
      "/bin/bash",
      [join(ROOT, "scripts", "quickstart.sh"), "--up", "--dry-run"],
      {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: `${dir}:/usr/bin:/bin`, HOME: dir },
      },
    );
    assert.equal(withUp.status, 0, withUp.stderr);
    assert.match(withUp.stdout.trim(), /NODE_STUB:.*quickstart\.mjs --dry-run$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Compose defaults customer links to the published API port and honors APP_BASE_URL", () => {
  const compose = cat(join(ROOT, "compose.yaml"));
  assert.equal(
    /^      APP_BASE_URL: (.+)$/m.exec(compose)?.[1],
    "${APP_BASE_URL:-http://localhost:${PORT:-3000}}",
  );
  const f = fixture();
  try {
    const local = run(f, [], { PORT: "3100" });
    assert.equal(local.status, 0, local.output);
    assert.ok(local.output.includes("Compose inputs: 3100 (default)"));
    assert.ok(local.output.includes("http://localhost:3100/readyz"));

    const root = join(f.dir, ".env");
    writeFileSync(root, cat(root) + "PORT=3100\nAPP_BASE_URL=https://reviews.example.com\n");
    const file = run(f, []);
    assert.equal(file.status, 0, file.output);
    assert.ok(file.output.includes("Compose inputs: 3100 https://reviews.example.com"));
    const override = run(f, [], { APP_BASE_URL: "https://api.example.com" });
    assert.equal(override.status, 0, override.output);
    assert.ok(override.output.includes("Compose inputs: 3100 https://api.example.com"));
  } finally {
    f.cleanup();
  }
});

test("quickstart follows Compose ports and preserves a custom public API URL", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const root = join(f.dir, ".env");
    writeFileSync(root, cat(root) + 'PORT="3100"\nSTUDIO_PORT=4520\n');
    const studio = studioEnvPath(f);
    const local = run(f, []);
    assert.equal(local.status, 0, local.output);
    for (const expected of [
      "Compose inputs: 3100 (default)",
      "http://localhost:3100/readyz",
      "http://localhost:3100/docs",
      "http://localhost:4520",
      "pnpm demo:playground --api http://localhost:3100 ",
    ])
      assert.ok(local.output.includes(expected), `output lacks ${expected}`);
    assert.match(cat(studio), /^REVIEWS_PUBLIC_API_URL=http:\/\/localhost:3100$/m);

    const custom = 'export REVIEWS_PUBLIC_API_URL="https://reviews.example.com"';
    writeFileSync(studio, cat(studio).replace(/^REVIEWS_PUBLIC_API_URL=.*$/m, custom));
    const override = run(f, [], { PORT: "3200", STUDIO_PORT: "4620" });
    assert.equal(override.status, 0, override.output);
    assert.ok(override.output.includes("http://localhost:3200/readyz"));
    assert.ok(override.output.includes("http://localhost:4620"));
    assert.deepEqual(
      cat(studio)
        .split("\n")
        .filter((line) => line.includes("REVIEWS_PUBLIC_API_URL")),
      [custom],
    );
  } finally {
    f.cleanup();
  }
});

test("invalid ports stop quickstart before Compose starts", () => {
  const f = fixture();
  try {
    for (const [key, value] of [
      ["PORT", "65536"],
      ["PORT", "0"],
      ["STUDIO_PORT", "1.5"],
    ] as const) {
      const result = run(f, [], { [key]: value });
      assert.notEqual(result.status, 0);
      assert.ok(result.output.includes(key));
      assert.deepEqual(dockerCalls(f), []);
    }
  } finally {
    f.cleanup();
  }
});

test("Caddy routes /mcp/manifest to the API", () => {
  const config = cat(join(ROOT, "deploy/caddy/Caddyfile"));
  const paths = /^\s*@api\s+path\s+(.+)$/m.exec(config)?.[1]?.split(/\s+/);
  assert.ok(paths?.includes("/mcp/manifest"));
  assert.match(config, /handle\s+@api\s*\{\s*reverse_proxy\s+api:3000\s/);
});

test("reruns normalize duplicate widget settings without changing other Studio options", () => {
  const f = fixture();
  try {
    assert.equal(run(f, []).status, 0);
    const path = studioEnvPath(f);
    writeFileSync(
      path,
      cat(path) +
        "export REVIEWS_PUBLIC_KEY = stale\n# REVIEWS_PUBLIC_API_URL=old\nSTUDIO_TIMEZONE=UTC",
    );
    chmodSync(path, 0o644);
    assert.equal(run(f, []).status, 0);
    const updated = cat(path);
    assert.deepEqual(
      updated.split("\n").filter((line) => line.includes("REVIEWS_PUBLIC_")),
      [`REVIEWS_PUBLIC_KEY=${PUBLIC_KEY}`, "REVIEWS_PUBLIC_API_URL=http://localhost:3000"],
    );
    assert.match(updated, /STUDIO_TIMEZONE=UTC/);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(run(f, []).status, 0);
    assert.equal(cat(path), updated);
  } finally {
    f.cleanup();
  }
});

test("--pull uses both files for the whole demo and still protects existing volumes", () => {
  const f = fixture();
  try {
    const prefix = ["compose", "-f", "compose.yaml", "-f", "compose.prod.yaml"];
    const plan = run(f, ["--pull", "--dry-run"]);
    assert.ok(
      plan.output.includes("docker " + prefix.join(" ") + " up -d --no-build --pull always"),
    );
    assert.deepEqual(readdirSync(f.dir), []);
    const result = run(f, ["--pull"]);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(dockerCalls(f), [
      [...prefix, "up", "-d", "--no-build", "--pull", "always", "--wait"],
      [...prefix, ...EXPECTED_CALLS[1]!.slice(1)],
      [...prefix, "up", "-d", "--wait", "studio"],
    ]);
    const before = secretValues(f);
    const guard = run(f, ["--force", "--confirm-reset-secrets", "--pull"], {
      FAKE_VOLUME_EXISTS: "archway-reviews_postgres-data",
    });
    assert.notEqual(guard.status, 0);
    assert.match(guard.output, /already exists/);
    assert.deepEqual(secretValues(f), before);
  } finally {
    f.cleanup();
  }
});
