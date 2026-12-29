import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

function normalizePg18SchemaDump(raw: string): string {
  return (
    raw
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => {
        if (line.startsWith("--")) return false;
        if (/^\\(?:un)?restrict\b/.test(line)) return false;
        if (
          /^SET\s+(?:transaction_timeout|idle_in_transaction_session_timeout|default_table_access_method)\s*=/.test(
            line,
          )
        ) {
          return false;
        }
        if (line.includes("pg_attver")) return false;
        return true;
      })
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim() + "\n"
  );
}

function findLocalPg18Dump(): string | null {
  const candidates: string[] = [];
  if (process.env.PG_BIN) candidates.push(join(process.env.PG_BIN, "pg_dump"));
  candidates.push(
    "/opt/homebrew/opt/postgresql@18/bin/pg_dump",
    "/usr/local/opt/postgresql@18/bin/pg_dump",
    "/usr/lib/postgresql/18/bin/pg_dump",
    "pg_dump",
  );
  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    try {
      const version = execFileSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = version.match(/\(PostgreSQL\)\s+(\d+)/);
      if (match && Number(match[1]) >= 18) return candidate;
    } catch {
      // Continue searching candidates.
    }
  }
  return null;
}

function findDockerPg18Image(): string {
  if (process.env.TEST_POSTGRES_IMAGE) return process.env.TEST_POSTGRES_IMAGE;
  try {
    const out = execFileSync("docker", ["images", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const tagged18 = lines.find((l) => /^postgres:18\b/.test(l));
    if (tagged18) return tagged18.split(" ")[0]!;
    const digestPostgres = lines.find((l) => /^postgres:<none>\s/.test(l));
    if (digestPostgres) return digestPostgres.split(" ")[1]!;
  } catch {
    // Fall back to canonical tag.
  }
  return "postgres:18";
}

export function dumpNormalizedSchema(connectionString: string): string {
  const parsed = new URL(connectionString);
  const password = decodeURIComponent(parsed.password);
  parsed.password = "";
  const extraArgs = [
    "--schema-only",
    "--no-owner",
    "--no-privileges",
    "--exclude-table=public.schema_migrations",
  ];
  const localPgDump = findLocalPg18Dump();
  if (localPgDump) {
    const raw = execFileSync(localPgDump, [...extraArgs, "--dbname", parsed.toString()], {
      encoding: "utf8",
      maxBuffer: 32 << 20,
      env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
    });
    return normalizePg18SchemaDump(raw);
  }
  if (
    process.platform === "darwin" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  ) {
    parsed.hostname = "host.docker.internal";
  }
  const image = findDockerPg18Image();
  const dockerArgs = ["run", "--rm", "--network", "host"];
  if (password) dockerArgs.push("-e", "PGPASSWORD");
  dockerArgs.push(image, "pg_dump", ...extraArgs, "--dbname", parsed.toString());
  const raw = execFileSync("docker", dockerArgs, {
    encoding: "utf8",
    maxBuffer: 32 << 20,
    env: { ...process.env, ...(password ? { PGPASSWORD: password } : {}) },
  });
  return normalizePg18SchemaDump(raw);
}
