#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, parseEnv } from "node:util";
import {
  ADMIN_DEFAULT_PORT,
  ADMIN_ENTRYPOINT,
  API_DEFAULT_PORT,
  API_ENTRYPOINT,
} from "../apps/admin/src/studio/build-contract.ts";

const help = `Usage: node scripts/dev.mjs [--check] [--help]

Run pnpm install and pnpm init:env. Set DATABASE_URL in .env to a migrated
PostgreSQL 18 database reachable from this machine (pnpm migrate as owner).
Shell settings take precedence over .env, then .env.api.

  --check  Validate runtime configuration and probe the database listener without starting servers.
  --help   Show this guide.

API http://localhost:${API_DEFAULT_PORT}   Docs http://localhost:${API_DEFAULT_PORT}/docs (when available)
Studio HMR http://localhost:5173 proxies /api to Studio on port ${ADMIN_DEFAULT_PORT}.
Set STUDIO_DEFAULT_TENANT_ID in apps/admin/.env for live data, otherwise
Studio uses sample data. Ctrl+C stops all three processes.`;

const readEnv = (file) => (existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {});

async function checkDatabase(connectionString) {
  const url = new URL(connectionString);
  const host = url.searchParams.get("host") || url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.searchParams.get("port") || url.port || 5432);
  const endpoint = host.startsWith("/") ? { path: `${host}/.s.PGSQL.${port}` } : { host, port };
  await new Promise((accept, reject) => {
    const socket = createConnection(endpoint);
    const fail = () => {
      socket.destroy();
      reject(new Error("PostgreSQL is unreachable. Start PostgreSQL and check DATABASE_URL."));
    };
    socket.setTimeout(3000, fail);
    socket.once("error", fail);
    socket.once("end", fail);
    // PostgreSQL SSLRequest probes the protocol without sending credentials.
    socket.once("connect", () => socket.write(Buffer.from("0000000804d2162f", "hex")));
    socket.once("data", (reply) => {
      if (!["S", "N"].includes(reply.toString())) return fail();
      socket.destroy();
      accept();
    });
  });
}

function run(services) {
  const children = [];
  const groups = process.platform !== "win32";
  let stopping = false;
  function stop(code) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    // Stop descendants too. Both pnpm and node --watch supervise another process.
    for (const child of children) {
      if (!child.pid) continue;
      try {
        if (groups) process.kill(-child.pid, "SIGTERM");
        else spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  }
  process.on("SIGINT", () => stop(130));
  process.on("SIGTERM", () => stop(143));
  for (const { name, command, args, env } of services) {
    const child = spawn(command, args, {
      env,
      detached: groups,
      stdio: ["ignore", "pipe", "pipe"],
      shell: !groups && command === "pnpm",
    });
    children.push(child);
    for (const [input, output] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      const prefix =
        output.isTTY && !process.env.NO_COLOR
          ? `\x1b[${name === "api" ? 36 : 35}m[${name}]\x1b[0m`
          : `[${name}]`;
      createInterface({ input }).on("line", (line) => output.write(`${prefix} ${line}\n`));
    }
    child.once("error", (error) => {
      console.error(`[${name}] ${error.message}`);
      stop(1);
    });
    child.once("exit", (code) => stop(code ?? 1));
  }
}

async function main() {
  const { values } = parseArgs({
    options: { help: { type: "boolean", short: "h" }, check: { type: "boolean" } },
  });
  if (values.help) return console.log(help);
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 11)) throw new Error("Use Node.js 24.11 or later.");

  const api = { ...readEnv(".env.api"), ...readEnv(".env"), ...process.env };
  const base = `http://localhost:${api.PORT ?? API_DEFAULT_PORT}`;
  api.APP_BASE_URL ??= base;
  // Translate init-env's Compose settings for a native Node process.
  if (!api.KEYRING_JSON && api.KEYRING_MASTER_KEY) {
    api.KEYRING_JSON = JSON.stringify({ k1: api.KEYRING_MASTER_KEY });
    api.KEYRING_PRIMARY_KEY_ID ??= "k1";
  }
  if (api.MEDIA_STORAGE_DIR === "/var/lib/archway-reviews/media") {
    api.MEDIA_STORAGE_DIR = resolve("node_modules/.cache/reviews-media");
  }
  const { parseRuntimeConfig } = await import("../src/runtime/config.ts");
  const config = parseRuntimeConfig(api);
  await checkDatabase(config.databaseUrl);
  if (values.check) return console.log("Configuration valid. PostgreSQL listener reachable.");

  const studio = {
    ...readEnv("apps/admin/.env"),
    ...process.env,
    PORT: String(ADMIN_DEFAULT_PORT),
  };
  if (studio.STUDIO_DEFAULT_TENANT_ID) studio.REVIEWS_API_URL ??= base;
  console.log(
    `API ${base}   Docs ${base}/docs (when available)   Studio HMR http://localhost:5173`,
  );
  run([
    {
      name: "api",
      command: process.execPath,
      args: [
        "--watch",
        "--env-file-if-exists=.env.api",
        "--env-file-if-exists=.env",
        API_ENTRYPOINT,
      ],
      env: api,
    },
    { name: "studio", command: process.execPath, args: [ADMIN_ENTRYPOINT], env: studio },
    {
      name: "studio",
      command: "pnpm",
      args: ["--filter", "@archway-ai/reviews-admin", "dev", "--strictPort"],
    },
  ]);
}

main().catch((error) => {
  console.error(error.message);
  console.error("Run node scripts/dev.mjs --help for setup.");
  process.exitCode = 1;
});
