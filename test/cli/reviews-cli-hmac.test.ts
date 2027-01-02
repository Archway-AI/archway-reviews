import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createAdminAuthenticator } from "../../src/api/auth.ts";
import {
  createMcpHttpHandler,
  createReviewsMcpServer,
  type ReviewsMcpServerDeps,
} from "../../src/api/mcp.ts";

const run = promisify(execFile);
const SECRET = "standalone-hmac-secret-for-tests";
const TENANT = "0f6c1c2e-8f0e-4c55-9d2b-5d9d3f7a1b11";
const CLI_MAIN = "src/cli/reviews-cli-main.ts";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  identity: unknown;
  request: Request;
}

const servers: Server[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!.close();
});

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** A local API that authenticates each request with the real admin authenticator. */
async function startApi(seen: Seen[], now: () => Date = () => new Date()) {
  const authenticate = createAdminAuthenticator({
    clock: { now },
    adminHmacSecret: SECRET,
  });
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const url = `http://${req.headers.host}${req.url}`;
    const method = req.method ?? "GET";
    const init = { method, headers, ...(method === "GET" ? {} : { body }) };
    const identity = await authenticate(new Request(url, init));
    seen.push({
      method,
      url,
      headers,
      body,
      identity,
      request: new Request(url, init),
    });
    res.statusCode = identity ? 200 : 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(identity ? { schema: "x" } : { error: { code: "UNAUTHORIZED" } }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function cli(args: string[], env: Record<string, string>, stdin?: string) {
  const child = run(process.execPath, [CLI_MAIN, ...args], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  if (stdin !== undefined) child.child.stdin?.end(stdin);
  try {
    const out = await child;
    return { code: 0, text: out.stdout + out.stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, text: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

/**
 * The real MCP HTTP handler behind the real HMAC verifier. Only `decide` is wired; `decided`
 * records each call that got past the server's person-only gate.
 */
async function startMcpApi(decided: unknown[]) {
  const mcp = createReviewsMcpServer({
    core: {
      decide: async (_tenant: string, reviewId: string, command: { action: string }) => {
        decided.push(command);
        return { id: "c-1", reviewId, action: command.action, evidence: null };
      },
    },
  } as unknown as ReviewsMcpServerDeps);
  const handle = createMcpHttpHandler({
    mcp,
    authenticate: createAdminAuthenticator({
      clock: { now: () => new Date() },
      adminHmacSecret: SECRET,
    }),
  });
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const response = await handle(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method ?? "GET",
        headers,
        ...(req.method === "GET" ? {} : { body }),
      }),
    );
    res.statusCode = response.status;
    res.setHeader("content-type", response.headers.get("content-type") ?? "application/json");
    res.end(await response.text());
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const DECIDE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: {
    name: "reviews_moderation_decide",
    arguments: {
      reviewId: "00000000-0000-4000-8000-0000000000a1",
      commandId: "decide-1",
      command: {
        action: "reject",
        revision: 2,
        reason: "fake",
        evidence: { kind: "note", text: "The order number does not exist in the store." },
      },
    },
  },
});

const verifierAt = (now: Date) =>
  createAdminAuthenticator({ clock: { now: () => now }, adminHmacSecret: SECRET });

const HMAC_ENV = { REVIEWS_ADMIN_HMAC_SECRET: SECRET, REVIEWS_TENANT_ID: TENANT };

describe(
  "archway-reviews CLI standalone HMAC admin auth (real verifier)",
  { timeout: 90_000 },
  () => {
    it("authenticates export and remote mcp requests without a Bearer token", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      await cli(["config", "export", "--url", url, "--json"], HMAC_ENV);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.authorization).toBeUndefined();
      expect(seen[0]!.headers["x-archway-actor-kind"]).toBe("person");
      expect(seen[0]!.identity).toEqual({
        tenantId: TENANT,
        actor: { kind: "person", id: "cli-operator", role: "lead" },
      });
    });

    it("signs CLI commands as a person even when REVIEWS_ADMIN_ACTOR_KIND says agent", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      await cli(["config", "export", "--url", url, "--json"], {
        ...HMAC_ENV,
        REVIEWS_ADMIN_ACTOR_KIND: "agent",
        REVIEWS_ADMIN_ROLE: "moderator",
      });
      expect(seen[0]!.identity).toEqual({
        tenantId: TENANT,
        actor: { kind: "person", id: "cli-operator", role: "moderator" },
      });
    });

    it("honours role and actor id, and rejects tampering and replay against the signed request", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      await cli(["config", "export", "--url", url, "--json"], {
        ...HMAC_ENV,
        REVIEWS_ADMIN_ROLE: "moderator",
        REVIEWS_ADMIN_ACTOR_ID: "ci",
      });
      const call = seen[0]!;
      expect(call.identity).toEqual({
        tenantId: TENANT,
        actor: { kind: "person", id: "ci", role: "moderator" },
      });
      const withInit = (target: string) =>
        new Request(target, { method: call.method, headers: call.headers });
      const fresh = verifierAt(new Date());
      expect(await fresh(withInit(`${call.url}?tampered=1`))).toBeNull();
      expect(await fresh(withInit(call.url.replace("/v1/config/export", "/v1/other")))).toBeNull();
      expect(await verifierAt(new Date(Date.now() + 10 * 60_000))(withInit(call.url))).toBeNull();
      expect(await fresh(withInit(call.url))).not.toBeNull();
      expect(await fresh(withInit(call.url))).toBeNull(); // replayed nonce
    });

    it("signs the POST body of remote mcp calls", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      const rpc = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      });
      await cli(["mcp"], { ...HMAC_ENV, REVIEWS_URL: url }, rpc + "\n");
      const call = seen.find((s) => s.method === "POST");
      expect(call?.url).toBe(`${url}/v1/mcp`);
      expect(call?.identity).toMatchObject({ tenantId: TENANT });
      const verify = createAdminAuthenticator({
        clock: { now: () => new Date(Date.now() + 1000) },
        adminHmacSecret: SECRET,
      });
      const tampered = new Request(call!.url, {
        method: "POST",
        headers: call!.headers,
        body: call!.body.replace("reviews_config_export", "reviews_config_apply"),
      });
      expect(await verify(tampered)).toBeNull();
    });

    it("signs proxied non-config tool calls so the real verifier accepts them", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      const rpc = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "reviews_moderation_queue", arguments: {} },
      });
      await cli(["mcp"], { ...HMAC_ENV, REVIEWS_URL: url }, rpc + "\n");
      const call = seen.find((s) => s.method === "POST");
      expect(call?.url).toBe(`${url}/v1/mcp`);
      expect(call?.headers.authorization).toBeUndefined();
      expect(call?.headers["x-archway-actor-kind"]).toBe("agent");
      expect(call?.headers["x-archway-role"]).toBe("agent");
      expect(call?.identity).toEqual({
        tenantId: TENANT,
        actor: { kind: "agent", id: "mcp-agent" },
      });
      expect(JSON.parse(call!.body).params).toEqual({
        name: "reviews_moderation_queue",
        arguments: {},
      });
    });

    it("signs mcp as an agent, so the real server refuses person-only tools", async () => {
      const decided: unknown[] = [];
      const url = await startMcpApi(decided);
      const out = await cli(["mcp"], { ...HMAC_ENV, REVIEWS_URL: url }, DECIDE + "\n");
      const response = JSON.parse(out.text.trim()) as { result?: unknown; error?: unknown };
      expect(response.result).toBeUndefined();
      expect(JSON.stringify(response.error)).toContain("actor_not_allowed");
      expect(decided).toEqual([]);

      // A role alone never turns the agent into a person.
      const roleOnly = await cli(
        ["mcp"],
        { ...HMAC_ENV, REVIEWS_URL: url, REVIEWS_ADMIN_ROLE: "lead" },
        DECIDE + "\n",
      );
      expect(roleOnly.text).toContain("REVIEWS_ADMIN_ACTOR_KIND=person");
      const kindOnly = await cli(
        ["mcp"],
        { ...HMAC_ENV, REVIEWS_URL: url, REVIEWS_ADMIN_ACTOR_KIND: "person" },
        DECIDE + "\n",
      );
      expect(kindOnly.text).toContain("REVIEWS_ADMIN_ROLE");
      expect(decided).toEqual([]);
    });

    it("lets a person run mcp as a person only with REVIEWS_ADMIN_ACTOR_KIND=person and a role", async () => {
      const decided: unknown[] = [];
      const url = await startMcpApi(decided);
      const out = await cli(
        ["mcp"],
        {
          ...HMAC_ENV,
          REVIEWS_URL: url,
          REVIEWS_ADMIN_ACTOR_KIND: "person",
          REVIEWS_ADMIN_ROLE: "lead",
          REVIEWS_ADMIN_ACTOR_ID: "ana",
        },
        DECIDE + "\n",
      );
      const response = JSON.parse(out.text.trim()) as { result?: unknown; error?: unknown };
      expect(response.error).toBeUndefined();
      expect(decided).toHaveLength(1);

      const seen: Seen[] = [];
      const echo = await startApi(seen);
      await cli(
        ["mcp"],
        {
          ...HMAC_ENV,
          REVIEWS_URL: echo,
          REVIEWS_ADMIN_ACTOR_KIND: "person",
          REVIEWS_ADMIN_ROLE: "moderator",
          REVIEWS_ADMIN_ACTOR_ID: "ana",
        },
        DECIDE + "\n",
      );
      expect(seen[0]!.identity).toEqual({
        tenantId: TENANT,
        actor: { kind: "person", id: "ana", role: "moderator" },
      });
    });

    it("uses a fresh nonce and signature per request", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      await Promise.all([
        cli(["config", "export", "--url", url, "--json"], HMAC_ENV),
        cli(["config", "export", "--url", url, "--json"], HMAC_ENV),
      ]);
      expect(seen).toHaveLength(2);
      expect(seen[0]!.headers["x-archway-nonce"]).not.toBe(seen[1]!.headers["x-archway-nonce"]);
      expect(seen[0]!.headers["x-archway-admin-signature"]).not.toBe(
        seen[1]!.headers["x-archway-admin-signature"],
      );
      expect(seen.every((s) => s.identity !== null)).toBe(true);
    });

    it("names the missing variable and never prints the secret", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      const args = ["config", "export", "--url", url, "--json"];
      const [noTenant, noSecret, badRole] = await Promise.all([
        cli(args, { REVIEWS_ADMIN_HMAC_SECRET: SECRET }),
        cli(args, { REVIEWS_TENANT_ID: TENANT }),
        cli(args, { ...HMAC_ENV, REVIEWS_ADMIN_ROLE: "root" }),
      ]);
      expect(noTenant.code).toBe(3);
      expect(noTenant.text).toContain("REVIEWS_TENANT_ID");
      expect(noTenant.text).not.toContain(SECRET);
      expect(noSecret.code).toBe(3);
      expect(noSecret.text).toContain("REVIEWS_ADMIN_HMAC_SECRET");
      expect(badRole.code).toBe(3);
      expect(badRole.text).toContain("REVIEWS_ADMIN_ROLE");
      expect(seen).toEqual([]);
    });

    it("prefers the Bearer token over HMAC", async () => {
      const seen: Seen[] = [];
      const url = await startApi(seen);
      await cli(["config", "export", "--url", url, "--json"], {
        ...HMAC_ENV,
        REVIEWS_ADMIN_TOKEN: "tok",
      });
      expect(seen[0]!.headers.authorization).toBe("Bearer tok");
      expect(Object.keys(seen[0]!.headers).filter((k) => k.startsWith("x-archway-"))).toEqual([]);
    });
  },
);
