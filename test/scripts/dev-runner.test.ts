import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

type Test = (name: string, callback: () => Promise<void>) => unknown;
const { test } = (process.env.VITEST
  ? await import("vitest")
  : await import("node:test")) as unknown as { test: Test };
const script = fileURLToPath(new URL("../../scripts/dev.mjs", import.meta.url));
const init = fileURLToPath(new URL("../../scripts/init-env.mjs", import.meta.url));
const execute = promisify(execFile);

async function fixture(fn: (cwd: string, env: NodeJS.ProcessEnv) => Promise<void>, response = "N") {
  const cwd = mkdtempSync(join(tmpdir(), "dev-runner-"));
  const server = createServer((socket) => socket.once("data", () => socket.end(response)));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address === "object");
    execFileSync(process.execPath, [init], { cwd });
    await fn(cwd, {
      PATH: `${cwd}:${process.env.PATH}`,
      DATABASE_URL: `postgresql://app:private-value@127.0.0.1:${address.port}/reviews`,
    });
  } finally {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("help lists setup, ports and check mode without requiring credentials", async () => {
  const { stdout } = await execute(process.execPath, [script, "--help"], { env: {} });
  for (const value of ["--check", "DATABASE_URL", "3000/docs", "5173"])
    assert(stdout.includes(value));
});

test("check reads generated secrets, honors shell overrides, and starts no servers", async () => {
  await fixture(async (cwd, env) => {
    writeFileSync(join(cwd, ".env.api"), "DATABASE_URL=invalid\n");
    const { stdout } = await execute(process.execPath, [script, "--check"], { cwd, env });
    assert.match(stdout, /listener reachable/);
    assert(!stdout.includes("private-value"));
  });
});

test("check reports missing settings and unavailable PostgreSQL without exposing credentials", async () => {
  await fixture(async (cwd, env) => {
    await assert.rejects(
      execute(process.execPath, [script, "--check"], { cwd, env: {} }),
      /DATABASE_URL/,
    );
    env.DATABASE_URL = "postgres://app:private-value@127.0.0.1:1/reviews";
    await assert.rejects(
      execute(process.execPath, [script, "--check"], { cwd, env }),
      (error: Error) => {
        assert.match(error.message, /PostgreSQL is unreachable/);
        assert(!error.message.includes("private-value"));
        return true;
      },
    );
  });
});

test("check rejects an unrelated TCP service on the database port", async () => {
  await fixture(async (cwd, env) => {
    await assert.rejects(
      execute(process.execPath, [script, "--check"], { cwd, env }),
      /PostgreSQL is unreachable/,
    );
  }, "HTTP/1.1 400 Bad Request");
});

if (process.platform !== "win32")
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`${signal} stops the watcher, Studio server and Vite`, async () => {
      await fixture(async (cwd, env) => {
        const fake = 'console.log("started",process.pid); setInterval(()=>{},1000);';
        for (const path of ["src/runtime", "apps/admin/src/studio"])
          mkdirSync(join(cwd, path), { recursive: true });
        for (const path of ["src/runtime/server.ts", "apps/admin/src/studio/server.ts"])
          writeFileSync(join(cwd, path), fake);
        writeFileSync(
          join(cwd, "pnpm"),
          `#!${process.execPath}\nconsole.log(process.argv.slice(2).join(' '));` + fake,
          { mode: 0o755 },
        );
        const child = spawn(process.execPath, [script], { cwd, env, timeout: 3500 });
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          if (output.match(/started \d+/g)?.length === 3) child.kill(signal);
        });
        child.stderr.on("data", (chunk) => {
          output += chunk;
        });
        const [code] = await once(child, "close");
        assert.equal(code, signal === "SIGTERM" ? 143 : 130, output);
        assert.match(output, /\[api\] started/);
        assert.match(output, /\[studio\] --filter @archway-ai\/reviews-admin dev/);
        const pids = [...output.matchAll(/started (\d+)/g)];
        assert.equal(pids.length, 3, output);
        for (const match of pids)
          assert.throws(() => process.kill(Number(match[1]), 0), { code: "ESRCH" });
      });
    });
  }
