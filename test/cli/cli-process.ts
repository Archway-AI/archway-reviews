import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const CLI_MAIN = join(import.meta.dirname, "../../src/cli/reviews-cli-main.ts");

export interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs the real `archway-reviews` binary with only PATH and `env` set. */
export function runCliProcess(
  args: readonly string[],
  options: { env?: Record<string, string>; cwd?: string; stdin?: string } = {},
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [CLI_MAIN, ...args],
      { env: { PATH: process.env.PATH ?? "", ...options.env }, cwd: options.cwd },
      (error, stdout, stderr) => {
        const code = error ? (error as { code?: unknown }).code : 0;
        if (typeof code !== "number") reject(error);
        else resolve({ exitCode: code, stdout, stderr });
      },
    );
    child.stdin?.end(options.stdin ?? "");
  });
}

/** Sends JSON-RPC requests to `archway-reviews mcp` over stdio and returns one response per line. */
export async function stdioMcp(
  requests: readonly unknown[],
  env: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  const run = await runCliProcess(["mcp"], {
    env,
    stdin: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
  });
  return run.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type FakeRoutes = Record<string, { status: number; body: unknown }>;

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A loopback API that answers by path (404 otherwise) and records every request. */
export async function startFakeApi(routes: FakeRoutes) {
  const seen: SeenRequest[] = [];
  const state = { routes };
  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const url = `http://${req.headers.host}${req.url}`;
    const path = new URL(url).pathname;
    seen.push({ method: req.method ?? "GET", url, path, headers, body });
    const route = state.routes[path] ?? { status: 404, body: {} };
    res.statusCode = route.status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(route.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    /** Replaces the routes for later requests. */
    setRoutes(next: FakeRoutes) {
      state.routes = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
