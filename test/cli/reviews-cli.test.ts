import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { auditReviewsPermissions, verifyReviewsAgentPack } from "../../src/cli/agent-pack.ts";
import {
  CLI_EXIT_CODES,
  handleStdioMcpRequest,
  runReviewsCli,
  planIdempotencyKey,
  runStdioMcpServer,
} from "../../src/cli/reviews-cli.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import { REVIEWS_MCP_TOOLS } from "../../src/domain/mcp-catalog.ts";
import { runCliProcess, startFakeApi, stdioMcp } from "./cli-process.ts";

const CLI_MAIN = join(import.meta.dirname, "../../src/cli/reviews-cli-main.ts");
const tempDirs: string[] = [];

function makeTempDir(prefix = "archway-reviews-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createValidTempPack(dir: string) {
  mkdirSync(join(dir, "reviews", "overlays"), { recursive: true });
  mkdirSync(join(dir, "reviews", "skills", "manage-reviews-config"), { recursive: true });
  mkdirSync(join(dir, "reviews", "templates"), { recursive: true });
  mkdirSync(join(dir, "reviews", "evals"), { recursive: true });

  const config = canonicalizeReviewsConfigV1({
    schema: REVIEWS_CONFIG_SCHEMA_ID,
    schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
    resources: {
      host: {
        kind: "shopify",
        shop_domain: "northwind-goods.myshopify.com",
        deployment: "production",
        storefront_base_url: "https://northwind-goods.example",
        secrets: {
          host_client_secret: { $secretRef: "env:REVIEWS_SHOPIFY_CLIENT_SECRET" },
          checkout_signing_secret: { $secretRef: "env:REVIEWS_CHECKOUT_SIGNING_SECRET" },
          revalidate_secret: null,
        },
      },
      publish_policy: {
        checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
        auto_publish_clean: false,
        decision_sla_hours: 48,
        deadline_days: 14,
      },
      request_policy: {
        enabled: true,
        delay_basis: "delivered",
        delay_days: 7,
        fallback_days: 14,
        reminders: 1,
        reminder_delay_days: 7,
        dedup_window_days: 7,
        max_products_per_request: 7,
        consent_mode: "subscribed_only",
        excluded_product_ids: [],
        sender_name: "Northwind Goods",
        sender_domain: "mail.northwind-goods.example",
        postal_address: "200 Harbor Way, Portland, OR 97201, USA",
        sender_adapter: "capture",
      },
    },
  });

  const stagingOverlay = {
    resources: {
      host: { deployment: "staging" },
      request_policy: { enabled: false },
    },
  };

  const files: Record<string, string> = {
    "AGENTS.md": "# Archway Reviews Agent Rules\n\nAlways validate and diff before apply.\n",
    "mcp.json":
      JSON.stringify(
        {
          schema: "archway.mcp-wiring.v1",
          mcpServers: {
            "archway-reviews": {
              transport: "stdio",
              command: "archway-reviews",
              args: ["mcp"],
              env: {
                REVIEWS_URL: "${REVIEWS_URL}",
                REVIEWS_ADMIN_TOKEN: "${REVIEWS_ADMIN_TOKEN}",
              },
              httpDiscovery: {
                manifestPath: "/mcp/manifest",
                configSchemaPath: "/v1/config/schema.json",
              },
            },
          },
        },
        null,
        2,
      ) + "\n",
    "permissions.json":
      JSON.stringify(
        {
          schema: "archway.permissions.v1",
          service: "archway-reviews",
          defaultPolicy: "deny",
          allow: [
            "reviews_config_export",
            "reviews_config_validate",
            "reviews_config_diff",
            "reviews_config_apply",
          ],
          requireApproval: {
            reviews_config_apply: true,
          },
          limits: {
            allowPruneWithoutExplicitFlag: false,
            forbidSelfApproval: true,
            requirePlanHashOnConfigApply: true,
          },
        },
        null,
        2,
      ) + "\n",
    "reviews/config.example.json": JSON.stringify(config, null, 2) + "\n",
    "reviews/overlays/staging.example.json": JSON.stringify(stagingOverlay, null, 2) + "\n",
    "reviews/skills/manage-reviews-config/SKILL.md": [
      "---",
      "name: manage-reviews-config",
      "description: Export, validate, diff, and apply declarative Reviews settings.",
      "allowed-tools: reviews_config_export reviews_config_validate reviews_config_diff reviews_config_apply",
      "---",
      "",
      "# Manage Reviews Config",
      "",
    ].join("\n"),
    "reviews/templates/review-request-email.md":
      "# Share your review\n\nThank you for your order.\n",
    "reviews/evals/config-pack-evals.json":
      JSON.stringify(
        {
          schema: "archway.agent-pack-evals.v1",
          cases: [
            {
              id: "valid-minimal-policy",
              kind: "config_validate",
              input: {
                schema: REVIEWS_CONFIG_SCHEMA_ID,
                schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
                resources: { publish_policy: { deadline_days: 7 } },
              },
              expectedValid: true,
            },
            {
              id: "reject-wildcard-allow",
              kind: "permissions_audit",
              input: {
                schema: "archway.permissions.v1",
                service: "archway-reviews",
                defaultPolicy: "deny",
                allow: ["*"],
                requireApproval: {},
              },
              expectedValid: false,
              expectedCode: "WILDCARD_ALLOW_FORBIDDEN",
            },
          ],
        },
        null,
        2,
      ) + "\n",
  };

  const manifestFiles: Record<string, { bytes: number; sha256: string }> = {};
  for (const [rel, content] of Object.entries(files).toSorted(([a], [b]) => a.localeCompare(b))) {
    const abs = join(dir, rel);
    writeFileSync(abs, content, "utf8");
    const buf = Buffer.from(content, "utf8");
    manifestFiles[rel] = {
      bytes: buf.byteLength,
      sha256: createHash("sha256").update(buf).digest("hex"),
    };
  }

  writeFileSync(
    join(dir, "archway.manifest.json"),
    JSON.stringify(
      {
        schema: "archway.agent-pack.v1",
        service: "archway-reviews",
        config_schema: REVIEWS_CONFIG_SCHEMA_ID,
        no_symlinks: true,
        files: manifestFiles,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
}

describe("archway-reviews agent-native CLI, permissions audit, pack verify, and stdio MCP", () => {
  it("emits --version JSON envelope, --compact formatting, and schema output", async () => {
    const ver = await runReviewsCli(["--version", "--json", "--compact"]);
    expect(ver.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(ver.stdout.trim()).not.toContain("\n");
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    expect(JSON.parse(ver.stdout)).toMatchObject({
      schema_version: "1",
      name: "archway-reviews",
      version: pkg.version,
      config_schema: REVIEWS_CONFIG_SCHEMA_ID,
    });

    const schema = await runReviewsCli(["config", "schema", "--json"]);
    expect(schema.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(schema.stdout)).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
    });
  });

  it("runs offline validate, diff, drift, dry-run apply (logging to stderr only), and live apply with stable exit codes", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const desiredPath = join(dir, "desired.json");
    const overlayPath = join(dir, "staging.json");
    const logPath = join(dir, "cli-invocations.jsonl");

    const initial = createDefaultReviewsConfigV1("shopify");
    writeFileSync(statePath, JSON.stringify(initial, null, 2), "utf8");
    writeFileSync(
      desiredPath,
      JSON.stringify(
        {
          schema: REVIEWS_CONFIG_SCHEMA_ID,
          schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
          resources: {
            publish_policy: { deadline_days: 7 },
            host: { deployment: "production" },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(
      overlayPath,
      JSON.stringify({ resources: { host: { deployment: "staging" } } }, null, 2),
      "utf8",
    );

    const env = {
      ARCHWAY_CLI_LOG_PATH: logPath,
      AGENT_TOOL_CALL_ID: "call-123",
    };

    // Validate with overlay
    const val = await runReviewsCli(
      ["config", "validate", desiredPath, "--overlay", overlayPath, "--json"],
      { env },
    );
    expect(val.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(val.stdout)).toMatchObject({
      valid: true,
      canonical: { resources: { host: { deployment: "staging" } } },
    });

    // Drift detected -> exit code 2
    const drift1 = await runReviewsCli(
      ["config", "drift", desiredPath, "--current", statePath, "--overlay", overlayPath, "--json"],
      { env },
    );
    expect(drift1.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    const plan = JSON.parse(drift1.stdout) as {
      base_revision: string;
      plan_hash: string;
      in_sync: boolean;
    };
    expect(plan.in_sync).toBe(false);

    // Dry-run apply (default): must NOT write to ARCHWAY_CLI_LOG_PATH, must log to stderr instead
    const logLinesBeforeDry = readFileSync(logPath, "utf8").trim().split("\n").length;
    const dryApply = await runReviewsCli(
      ["config", "apply", desiredPath, "--current", statePath, "--overlay", overlayPath, "--json"],
      { env },
    );
    expect(dryApply.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(dryApply.stdout)).toMatchObject({ dry_run: true, applied: false });
    expect(readFileSync(logPath, "utf8").trim().split("\n").length).toBe(logLinesBeforeDry);
    expect(dryApply.stderr.trim()).toContain('"mutated":false');
    expect(dryApply.stderr.trim()).toContain('"tool_call_id":"call-123"');

    // Live apply without --plan-hash -> usage exit code 2
    const missingHash = await runReviewsCli(
      ["config", "apply", desiredPath, "--current", statePath, "--confirm", "--json"],
      { env },
    );
    expect(missingHash.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(JSON.parse(missingHash.stdout)).toMatchObject({
      schema_version: "1",
      error: { code: "APPROVAL_REQUIRED" },
    });

    // Live apply with stale revision -> conflict exit code 5
    const staleRev = await runReviewsCli(
      [
        "config",
        "apply",
        desiredPath,
        "--current",
        statePath,
        "--overlay",
        overlayPath,
        "--confirm",
        "--expected-revision",
        "cfg_0000000000000000",
        "--plan-hash",
        plan.plan_hash,
        "--json",
      ],
      { env },
    );
    expect(staleRev.exitCode).toBe(CLI_EXIT_CODES.CONFLICT);

    // Live apply with matching expected-revision & plan-hash -> succeeds and logs to file
    const liveApply = await runReviewsCli(
      [
        "config",
        "apply",
        desiredPath,
        "--current",
        statePath,
        "--overlay",
        overlayPath,
        "--confirm",
        "--expected-revision",
        plan.base_revision,
        "--plan-hash",
        plan.plan_hash,
        "--idempotency-key",
        "cli-apply-1",
        "--json",
      ],
      { env },
    );
    expect(liveApply.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(liveApply.stdout)).toMatchObject({ dry_run: false, applied: true });
    expect(existsSync(logPath)).toBe(true);
    const lastLog = JSON.parse(readFileSync(logPath, "utf8").trim().split("\n").at(-1)!) as {
      mutated: boolean;
      tool_call_id: string;
    };
    expect(lastLog).toMatchObject({ mutated: true, tool_call_id: "call-123" });

    // Second drift check -> exit code 0 (in sync!)
    const drift2 = await runReviewsCli(
      ["config", "drift", desiredPath, "--current", statePath, "--overlay", overlayPath, "--json"],
      { env },
    );
    expect(drift2.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(drift2.stdout)).toMatchObject({ in_sync: true, has_changes: false });

    // Missing file -> exit code 4
    const missing = await runReviewsCli(["config", "validate", join(dir, "nope.json"), "--json"]);
    expect(missing.exitCode).toBe(CLI_EXIT_CODES.NOT_FOUND);
  });

  it("ships an agent-pack config example that validates with no warnings", () => {
    const examplePath = join(import.meta.dirname, "../../agent-pack/reviews/config.example.json");
    const raw = JSON.parse(readFileSync(examplePath, "utf8")) as { content_sha256: string };
    const result = validateReviewsConfigV1(raw);
    expect(result.issues).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.content_sha256).toBe(raw.content_sha256);
  });

  it("derives a deterministic Idempotency-Key for live remote config apply unless one is given", async () => {
    const dir = makeTempDir();
    const desiredPath = join(dir, "desired.json");
    writeFileSync(desiredPath, JSON.stringify(createDefaultReviewsConfigV1("shopify")));
    const planHash = `sha256:${"ab".repeat(32)}`;
    const revision = "cfg_0123456789abcdef";
    const sent: { header: string | undefined; body: Record<string, unknown> }[] = [];
    let replay = false;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
      req.on("end", () => {
        sent.push({
          header: req.headers["idempotency-key"] as string | undefined,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ applied: !replay, idempotent_replay: replay, dry_run: false }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    // The real CLI binary, so the header is what actually goes over the wire.
    const cli = (...args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
        execFile(
          process.execPath,
          [CLI_MAIN, "config", "apply", desiredPath, ...args, "--json"],
          {
            env: {
              PATH: process.env.PATH,
              REVIEWS_URL: `http://127.0.0.1:${port}`,
              REVIEWS_ADMIN_TOKEN: "t",
            },
          },
          (error, stdout, stderr) =>
            done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
        );
      });
    const live = ["--confirm", "--expected-revision", revision, "--plan-hash"];
    try {
      const expectedKey = `cli-plan-${"ab".repeat(16)}`;
      expect(planIdempotencyKey(planHash)).toBe(expectedKey);

      const first = await cli(...live, planHash);
      const retry = await cli(...live, planHash);
      expect(first.code, first.stderr).toBe(CLI_EXIT_CODES.OK);
      expect(retry.code, retry.stderr).toBe(CLI_EXIT_CODES.OK);
      expect(first.stderr).toBe("");
      expect(sent.map((s) => s.header)).toEqual([expectedKey, expectedKey]);
      expect(sent.map((s) => s.body.idempotency_key)).toEqual([expectedKey, expectedKey]);

      await cli(...live, `sha256:${"cd".repeat(32)}`);
      expect(sent.at(-1)!.header).toBe(`cli-plan-${"cd".repeat(16)}`);

      await cli(...live, planHash, "--idempotency-key", "my-run-7");
      expect(sent.at(-1)!.header).toBe("my-run-7");
      expect(sent.at(-1)!.body.idempotency_key).toBe("my-run-7");

      await cli("--dry-run");
      expect(sent.at(-1)!.header).toBeUndefined();
      expect(sent.at(-1)!.body).not.toHaveProperty("idempotency_key");

      replay = true;
      const replayed = await cli(...live, planHash);
      expect(replayed.code).toBe(CLI_EXIT_CODES.OK);
      expect(JSON.parse(replayed.stdout)).toMatchObject({ idempotent_replay: true });
      expect(replayed.stderr).toContain(expectedKey);
      expect(replayed.stderr).toContain("--idempotency-key");
      const explicitReplay = await cli(...live, planHash, "--idempotency-key", "k");
      expect(explicitReplay.stderr).toBe("");
      expect(sent).toHaveLength(7);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("maps HTTP auth (401/403 -> exit 3), conflict (409 -> exit 5), and upstream (503 -> exit 7) without logging tokens", async () => {
    const dir = makeTempDir();
    const logPath = join(dir, "http-cli.jsonl");
    const secretToken = "tok-super-sensitive-admin-bearer-xyz";

    const unauth = await runReviewsCli(
      ["config", "export", "--url", "https://reviews.invalid", "--json"],
      {
        env: { REVIEWS_ADMIN_TOKEN: secretToken, ARCHWAY_CLI_LOG_PATH: logPath },
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: "UNAUTHORIZED" } }), { status: 401 }),
      },
    );
    expect(unauth.exitCode).toBe(CLI_EXIT_CODES.AUTH);

    const upstream = await runReviewsCli(
      ["config", "export", "--url", "https://reviews.invalid", "--json"],
      {
        env: { REVIEWS_ADMIN_TOKEN: secretToken, ARCHWAY_CLI_LOG_PATH: logPath },
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: "UNAVAILABLE" } }), { status: 503 }),
      },
    );
    expect(upstream.exitCode).toBe(CLI_EXIT_CODES.UPSTREAM);

    // Zero secret leakage in invocation log
    const logContent = readFileSync(logPath, "utf8");
    expect(logContent).not.toContain(secretToken);
  });

  it("rejects unsafe API base URLs and fetches without redirects, with a timeout", async () => {
    const calls: RequestInit[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls.push(init ?? {});
      return Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 });
    };
    for (const url of [
      "http://reviews.example",
      "https://user:pw@reviews.example",
      "https://reviews.example?x=1",
      "https://reviews.example#f",
    ]) {
      const res = await runReviewsCli(["config", "export", "--url", url, "--json"], {
        env: { REVIEWS_ADMIN_TOKEN: "tok" },
        fetchImpl,
      });
      expect(res.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    }
    const mcp = await handleStdioMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { env: { REVIEWS_URL: "http://evil.example" }, fetchImpl },
    );
    expect(mcp).toMatchObject({ error: { code: -32603 } });
    expect(calls).toEqual([]);

    await runReviewsCli(["config", "export", "--url", "http://127.0.0.1:9", "--json"], {
      env: { REVIEWS_ADMIN_TOKEN: "tok" },
      fetchImpl,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("error");
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("passes permissions audit and pack verify on valid packs and fails on wildcard, missing approval, tamper, symlink, or raw secret", async () => {
    const dir = makeTempDir();
    createValidTempPack(dir);

    const permOk = await runReviewsCli([
      "permissions",
      "audit",
      join(dir, "permissions.json"),
      "--mcp",
      join(dir, "mcp.json"),
      "--manifest",
      join(dir, "archway.manifest.json"),
      "--json",
    ]);
    expect(permOk.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(permOk.stdout)).toMatchObject({ ok: true, issues: [] });

    const packOk = await runReviewsCli(["pack", "verify", dir, "--json"]);
    expect(packOk.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(packOk.stdout)).toMatchObject({ ok: true, issues: [] });

    // Wildcard in allow fails permissions audit
    const badPermDir = makeTempDir();
    createValidTempPack(badPermDir);
    writeFileSync(
      join(badPermDir, "permissions.json"),
      JSON.stringify({
        schema: "archway.permissions.v1",
        service: "archway-reviews",
        defaultPolicy: "deny",
        allow: ["*"],
        requireApproval: {},
      }),
      "utf8",
    );
    const wildcardAudit = auditReviewsPermissions(join(badPermDir, "permissions.json"));
    expect(wildcardAudit.ok).toBe(false);
    expect(wildcardAudit.issues.some((i) => i.code === "WILDCARD_ALLOW_FORBIDDEN")).toBe(true);

    // Missing approval gate on reviews_config_apply fails permissions audit
    writeFileSync(
      join(badPermDir, "permissions.json"),
      JSON.stringify({
        schema: "archway.permissions.v1",
        service: "archway-reviews",
        defaultPolicy: "deny",
        allow: ["reviews_config_export", "reviews_config_apply"],
        requireApproval: {},
      }),
      "utf8",
    );
    const missingGate = auditReviewsPermissions(join(badPermDir, "permissions.json"));
    expect(missingGate.ok).toBe(false);
    expect(missingGate.issues.some((i) => i.code === "MISSING_APPROVAL_GATE")).toBe(true);

    // Tampered file fails pack verify checksum
    const tamperedDir = makeTempDir();
    createValidTempPack(tamperedDir);
    writeFileSync(join(tamperedDir, "AGENTS.md"), "# Tampered\n", "utf8");
    const tamperedRes = verifyReviewsAgentPack(tamperedDir);
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.issues.some((i) => i.code === "CHECKSUM_MISMATCH")).toBe(true);

    // Symlink inside pack fails pack verify
    const symlinkDir = makeTempDir();
    createValidTempPack(symlinkDir);
    symlinkSync(join(symlinkDir, "AGENTS.md"), join(symlinkDir, "link-agents.md"));
    const symlinkRes = verifyReviewsAgentPack(symlinkDir);
    expect(symlinkRes.ok).toBe(false);
    expect(symlinkRes.issues.some((i) => i.code === "SYMLINK_FORBIDDEN")).toBe(true);

    // Raw secret inside pack fails pack verify
    const secretDir = makeTempDir();
    createValidTempPack(secretDir);
    const fakeSecret = ["shpat", "0123456789abcdef0123"].join("_");
    writeFileSync(join(secretDir, "AGENTS.md"), `# Bad\nToken: ${fakeSecret}\n`, "utf8");
    const secretRes = verifyReviewsAgentPack(secretDir);
    expect(secretRes.ok).toBe(false);
    expect(secretRes.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN")).toBe(true);
  });

  it("serves stdio JSON-RPC 2.0 MCP exposing all 4 canonical config tools and schema resource", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "mcp-state.json");
    writeFileSync(statePath, JSON.stringify(createDefaultReviewsConfigV1("shopify"), null, 2));

    const init = await handleStdioMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(init?.result).toMatchObject({ serverInfo: { name: "archway-reviews" } });

    const list = await handleStdioMcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(list).not.toBeNull();
    const toolNames = (list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(toolNames).toEqual([
      "reviews_config_export",
      "reviews_config_validate",
      "reviews_config_diff",
      "reviews_config_apply",
    ]);

    const patch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 6 } },
    };

    const diffResp = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "reviews_config_diff", arguments: { config: patch } },
      },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(diffResp).not.toBeNull();
    const plan = (
      diffResp!.result as { structuredContent: { base_revision: string; plan_hash: string } }
    ).structuredContent;

    // Live apply via stdio stream
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

    const serverPromise = runStdioMcpServer(input, output, {
      env: { REVIEWS_CONFIG_FILE: statePath },
    });
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: {
            config: patch,
            dry_run: false,
            confirm: true,
            expected_revision: plan.base_revision,
            plan_hash: plan.plan_hash,
          },
        },
      }) + "\n",
    );
    input.end();
    await serverPromise;

    const line = JSON.parse(chunks.join("").trim()) as {
      id: number;
      result: {
        structuredContent: {
          applied: boolean;
          config: { resources: { publish_policy: { deadline_days: number } } };
        };
      };
    };
    expect(line.id).toBe(4);
    expect(line.result.structuredContent.applied).toBe(true);
    expect(line.result.structuredContent.config.resources.publish_policy.deadline_days).toBe(6);
  });

  it("routes remote stdio MCP config tools through POST /v1/mcp and keeps local files offline", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
    let reply: { status: number; body: unknown } = { status: 200, body: {} };
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      calls.push({
        url: request.url,
        method: request.method,
        auth: request.headers.get("authorization"),
        body: await request.json(),
      });
      return Response.json(reply.body, { status: reply.status });
    };
    const env = { REVIEWS_URL: "https://reviews.example/", REVIEWS_ADMIN_TOKEN: "tok-stdio" };
    const call = (id: number, name: string, args: Record<string, unknown>, remote = true) =>
      handleStdioMcpRequest(
        { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
        remote ? { env, fetchImpl } : { env: { REVIEWS_CONFIG_FILE: statePath }, fetchImpl },
      );
    const dir = makeTempDir();
    const statePath = join(dir, "offline-state.json");
    writeFileSync(statePath, JSON.stringify(createDefaultReviewsConfigV1("shopify"), null, 2));
    const patch = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: { publish_policy: { deadline_days: 6 } },
    };
    expect((await call(16, "reviews_config_export", {}, false))?.error).toBeUndefined();
    const localDiff = await call(17, "reviews_config_diff", { config: patch }, false);
    const plan = (
      localDiff as { result: { structuredContent: { base_revision: string; plan_hash: string } } }
    ).result.structuredContent;
    const localApply = await call(
      18,
      "reviews_config_apply",
      {
        config: patch,
        dry_run: false,
        confirm: true,
        expected_revision: plan.base_revision,
        plan_hash: plan.plan_hash,
      },
      false,
    );
    expect(localApply?.result).toMatchObject({ structuredContent: { applied: true } });
    expect(calls).toEqual([]);

    const remoteResult = { content: [{ type: "text", text: "{}" }], structuredContent: { ok: 1 } };
    reply = { status: 200, body: { jsonrpc: "2.0", id: 0, result: remoteResult } };

    expect(await call(11, "reviews_config_export", {})).toEqual({
      jsonrpc: "2.0",
      id: 11,
      result: remoteResult,
    });
    expect((await call(12, "reviews_config_diff", { config: patch, prune: true }))?.result).toEqual(
      remoteResult,
    );
    const applyArgs = {
      config: patch,
      dry_run: false,
      confirm: true,
      expected_revision: plan.base_revision,
      plan_hash: plan.plan_hash,
      idempotency_key: "stdio-remote-apply",
    };
    expect((await call(13, "reviews_config_apply", applyArgs))?.result).toEqual(remoteResult);

    expect(calls.map(({ url, method, auth }) => ({ url, method, auth }))).toEqual(
      Array.from({ length: 3 }, () => ({
        url: "https://reviews.example/v1/mcp",
        method: "POST",
        auth: "Bearer tok-stdio",
      })),
    );
    expect(calls.map(({ body }) => body)).toEqual([
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "reviews_config_diff", arguments: { config: patch, prune: true } },
      },
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "reviews_config_apply", arguments: applyArgs },
      },
    ]);

    const denied = {
      code: -32000,
      message: "plan_upgrade_required",
      data: { detail: { capability: "mcpAccess" } },
    };
    reply = { status: 200, body: { jsonrpc: "2.0", id: 0, error: denied } };
    for (const [name, args] of [
      ["reviews_config_export", {}],
      ["reviews_config_diff", { config: patch }],
      ["reviews_config_apply", applyArgs],
    ] as const) {
      expect(await call(14, name, args)).toEqual({ jsonrpc: "2.0", id: 14, error: denied });
    }

    reply = { status: 401, body: { error: "unauthorized" } };
    expect((await call(15, "reviews_config_export", {}))?.error).toMatchObject({
      code: -32000,
      message: "tool_call_failed",
    });
  });

  it("with REVIEWS_URL, lists exactly the tools the API lists and forwards every call, config tools included", async () => {
    // An API without AI providers lists 40 tools, and may word a schema its own way.
    const AI_TOOLS = new Set(["reviews_ai_summary_generate", "reviews_ai_reply_draft"]);
    const remoteTools = REVIEWS_MCP_TOOLS.filter((tool) => !AI_TOOLS.has(tool.name)).map(
      (tool) => ({
        name: tool.name,
        description:
          tool.name === "reviews_moderation_queue" ? "Remote wording." : tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint: !tool.readOnly,
          personOnly: tool.personOnly,
          approvalRequired: !tool.readOnly,
        },
      }),
    );
    expect(remoteTools).toHaveLength(40);
    const api = await startFakeApi({
      "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 0, result: { tools: remoteTools } } },
    });
    try {
      const bearer = { REVIEWS_URL: api.url, REVIEWS_ADMIN_TOKEN: "tok-proxy" };
      const [list] = await stdioMcp(
        [{ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }],
        bearer,
      );
      expect(list).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: remoteTools } });
      expect(api.seen).toHaveLength(1);
      expect(api.seen[0]!.path).toBe("/v1/mcp");
      expect(api.seen[0]!.headers.authorization).toBe("Bearer tok-proxy");
      expect(JSON.parse(api.seen[0]!.body)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });

      const remoteResult = { content: [{ type: "text", text: "[]" }], structuredContent: [] };
      api.setRoutes({
        "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 0, result: remoteResult } },
      });
      const queueCall = { name: "reviews_moderation_queue", arguments: { limit: 5 } };
      // reviews_config_validate goes to the API too, with its arguments as the agent sent them.
      const validateCall = { name: "reviews_config_validate", arguments: { config: { x: 1 } } };
      const [queue, validate, unknown] = await stdioMcp(
        [
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: queueCall },
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: validateCall },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "reviews_nope", arguments: {} },
          },
        ],
        bearer,
      );
      expect(queue).toEqual({ jsonrpc: "2.0", id: 2, result: remoteResult });
      expect(validate).toEqual({ jsonrpc: "2.0", id: 3, result: remoteResult });
      // A name this CLI does not know is the API's to accept or refuse (it may be newer).
      expect(unknown).toEqual({ jsonrpc: "2.0", id: 4, result: remoteResult });
      expect(api.seen.slice(1).map((r) => JSON.parse(r.body))).toEqual([
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: queueCall },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: validateCall },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "reviews_nope", arguments: {} },
        },
      ]);

      // A list that is not a tools list is refused, never filled in from the local catalog.
      api.setRoutes({
        "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 0, result: { tools: "all" } } },
      });
      const [bogus] = await stdioMcp([{ jsonrpc: "2.0", id: 5, method: "tools/list" }], bearer);
      expect(bogus?.error).toMatchObject({
        code: -32000,
        message: "tools_list_failed",
        data: { error: { code: "UNEXPECTED_RESPONSE" } },
      });

      api.setRoutes({
        "/v1/mcp": { status: 401, body: { error: { code: "UNAUTHORIZED", message: "no" } } },
      });
      const tenant = "0f6c1c2e-8f0e-4c55-9d2b-5d9d3f7a1b11";
      const [refusedList, refused] = await stdioMcp(
        [
          { jsonrpc: "2.0", id: 6, method: "tools/list" },
          { jsonrpc: "2.0", id: 7, method: "tools/call", params: queueCall },
        ],
        bearer,
      );
      expect(refusedList?.error).toMatchObject({ code: -32000, message: "tools_list_failed" });
      expect(refused?.error).toMatchObject({
        code: -32000,
        message: "tool_call_failed",
        data: { error: { code: "UNAUTHORIZED" } },
      });
      const seenBefore = api.seen.length;
      const [halfHmac] = await stdioMcp(
        [{ jsonrpc: "2.0", id: 8, method: "tools/call", params: queueCall }],
        { REVIEWS_URL: api.url, REVIEWS_TENANT_ID: tenant },
      );
      expect(JSON.stringify(halfHmac?.error)).toContain("REVIEWS_ADMIN_HMAC_SECRET");
      expect(api.seen).toHaveLength(seenBefore);
    } finally {
      await api.close();
    }
  });

  it.each<[string, unknown]>([
    ["null", [null]],
    ["a number", [123]],
    ["an empty object", [{}]],
    ["an empty name", [{ name: "" }]],
    ["a blank name", [{ name: "   " }]],
    ["a numeric name", [{ name: 7 }]],
    ["a non-string description", [{ name: "ok", description: 5 }]],
    ["no inputSchema", [{ name: "ok" }]],
    ["a string inputSchema", [{ name: "ok", inputSchema: "bad" }]],
    ["an array inputSchema", [{ name: "ok", inputSchema: [] }]],
    ["an inputSchema without a type", [{ name: "ok", inputSchema: {} }]],
    ["an array-typed inputSchema", [{ name: "remote_tool", inputSchema: { type: "array" } }]],
    [
      "numeric properties",
      [{ name: "remote_tool", inputSchema: { type: "object", properties: 42 } }],
    ],
    [
      "a property that is not a schema",
      [{ name: "remote_tool", inputSchema: { type: "object", properties: { a: "not-a-schema" } } }],
    ],
    [
      "a numeric required",
      [{ name: "remote_tool", inputSchema: { type: "object", required: 12 } }],
    ],
    [
      "an empty required name",
      [{ name: "remote_tool", inputSchema: { type: "object", required: [""] } }],
    ],
    [
      "a string additionalProperties",
      [{ name: "remote_tool", inputSchema: { type: "object", additionalProperties: "nope" } }],
    ],
    ["one bad entry among good ones", [{ name: "ok", inputSchema: { type: "object" } }, null]],
    ...(
      [
        ["a numeric property type", { properties: { id: { type: 42 } } }],
        ["an unknown property type", { properties: { id: { type: "text" } } }],
        ["an empty type list", { properties: { id: { type: [] } } }],
        ["a repeated type", { properties: { id: { type: ["string", "string"] } } }],
        ["a nested numeric required", { properties: { filter: { type: "object", required: 12 } } }],
        ["a repeated required name", { required: ["id", "id"] }],
        [
          "a nested repeated required name",
          { properties: { nested: { type: "object", required: ["a", "a"] } } },
        ],
        ["numeric array items", { properties: { tags: { type: "array", items: 123 } } }],
        [
          "a bad Draft-07 tuple item",
          {
            $schema: "http://json-schema.org/draft-07/schema#",
            properties: { pair: { type: "array", items: [{ type: "string" }, 1] } },
          },
        ],
        [
          "a bad nested additionalProperties",
          { properties: { map: { type: "object", additionalProperties: { type: 1 } } } },
        ],
        ["an empty enum", { properties: { kind: { enum: [] } } }],
        ["an empty oneOf", { properties: { id: { oneOf: [] } } }],
        ["a bad anyOf branch", { properties: { id: { anyOf: [{ type: "string" }, "x"] } } }],
        ["a bad allOf branch", { allOf: [{ required: [1] }] }],
        ["a bad not", { properties: { id: { not: { type: 7 } } } }],
        // Parsed, as an object literal with a `then` key is a thenable.
        ["a bad then", JSON.parse('{"if":{"type":"object"},"then":{"required":"id"}}')],
        ["a bad $defs entry", { $defs: { id: { type: "uuid" } } }],
        ["a bad definitions entry", { definitions: { id: null } }],
        ["a bad patternProperties entry", { patternProperties: { ".*": { type: 42 } } }],
        ["a patternProperties key that is not a regex", { patternProperties: { "[": {} } }],
        ["a bad prefixItems entry", { prefixItems: [{ type: 42 }] }],
        ["an empty prefixItems", { prefixItems: [] }],
        ["a negative nested minLength", { properties: { id: { type: "string", minLength: -1 } } }],
        ["a fractional maxLength", { properties: { id: { maxLength: 1.5 } } }],
        ["minLength above maxLength", { properties: { id: { minLength: 5, maxLength: 2 } } }],
        ["minItems above maxItems", { properties: { tags: { minItems: 3, maxItems: 1 } } }],
        ["minProperties above maxProperties", { minProperties: 2, maxProperties: 1 }],
        [
          "minContains above maxContains",
          { properties: { t: { minContains: 2, maxContains: 1 } } },
        ],
        ["a negative maxItems", { properties: { tags: { type: "array", maxItems: -2 } } }],
        ["a zero multipleOf", { properties: { n: { type: "number", multipleOf: 0 } } }],
        ["a negative multipleOf", { properties: { n: { multipleOf: -2 } } }],
        ["minimum above maximum", { properties: { n: { minimum: 5, maximum: 1 } } }],
        ["a string minimum", { properties: { n: { minimum: "1" } } }],
        ["a boolean exclusiveMinimum", { properties: { n: { exclusiveMinimum: true } } }],
        ["an invalid pattern", { properties: { id: { type: "string", pattern: "[" } } }],
        ["a numeric pattern", { properties: { id: { pattern: 7 } } }],
        ["a bad dependentSchemas entry", { dependentSchemas: { a: { type: 42 } } }],
        ["a bad dependentRequired list", { dependentRequired: { a: ["b", "b"] } }],
        [
          "a bad Draft-07 dependencies entry",
          { $schema: "http://json-schema.org/draft-07/schema#", dependencies: { a: [1] } },
        ],
        ["a numeric unevaluatedProperties", { unevaluatedProperties: 42 }],
        ["a bad unevaluatedItems", { properties: { t: { unevaluatedItems: { type: 1 } } } }],
        [
          "a bad Draft-07 additionalItems",
          {
            $schema: "http://json-schema.org/draft-07/schema#",
            properties: { t: { additionalItems: "no" } },
          },
        ],
        ["a bad contains", { properties: { t: { contains: { minLength: -1 } } } }],
        ["a bad propertyNames", { propertyNames: { pattern: "(" } }],
        ["a bad contentSchema", { properties: { b: { contentSchema: { type: 9 } } } }],
        ["a string uniqueItems", { properties: { t: { uniqueItems: "yes" } } }],
        ["an empty $ref", { properties: { id: { $ref: "" } } }],
        ["a $ref with a space", { properties: { id: { $ref: "#/$defs/an id" } } }],
        ["an empty $id", { $id: "" }],
        ["an $id with a line break", { $id: "urn:example:\nreviews" }],
        ["a $dynamicRef with a tab", { properties: { id: { $dynamicRef: "#\tnode" } } }],
        // Draft 2020-12, named or by default, spells tuples as prefixItems.
        ...[
          {},
          { $schema: "https://json-schema.org/draft/2020-12/schema" },
          { $schema: "http://json-schema.org/draft/2020-12/schema#" },
        ].flatMap((dialect) =>
          (
            [
              [
                "Draft-07 tuple items",
                { properties: { a: { type: "array", items: [{ type: "number" }] } } },
              ],
              ["additionalItems", { properties: { a: { type: "array", additionalItems: false } } }],
              ["dependencies", { dependencies: { a: ["b"] } }],
              ["an $anchor with spaces", { $defs: { a: { $anchor: "not a valid anchor" } } }],
              ["an $anchor with a colon", { $defs: { a: { $anchor: "order:item" } } }],
              ["a $dynamicAnchor led by a digit", { $defs: { a: { $dynamicAnchor: "123bad" } } }],
            ] as const
          ).map(([label, schema]): [string, object] => [
            `${label} under ${dialect.$schema ?? "the default Draft 2020-12"}`,
            { ...dialect, ...schema },
          ]),
        ),
        [
          "Draft 2020-12 prefixItems under Draft-07",
          { $schema: "http://json-schema.org/draft-07/schema#", prefixItems: [true] },
        ],
        [
          "an $anchor under Draft-07",
          { $schema: "http://json-schema.org/draft-07/schema#", $defs: { a: { $anchor: "a" } } },
        ],
        [
          "$defs under Draft-07",
          { $schema: "http://json-schema.org/draft-07/schema#", $defs: { a: true } },
        ],
        [
          "unevaluatedProperties under Draft-07",
          { $schema: "http://json-schema.org/draft-07/schema#", unevaluatedProperties: false },
        ],
        [
          "dependentRequired under Draft-07",
          { $schema: "http://json-schema.org/draft-07/schema#", dependentRequired: { a: ["b"] } },
        ],
        [
          "minContains under Draft-07",
          {
            $schema: "http://json-schema.org/draft-07/schema#",
            properties: { t: { minContains: 1 } },
          },
        ],
        [
          "Draft 2020-12 prefixItems under Draft 2019-09",
          { $schema: "https://json-schema.org/draft/2019-09/schema", prefixItems: [true] },
        ],
        [
          "a $dynamicAnchor under Draft 2019-09",
          {
            $schema: "https://json-schema.org/draft/2019-09/schema",
            $defs: { a: { $dynamicAnchor: "a" } },
          },
        ],
        [
          "an $anchor led by an underscore under Draft 2019-09",
          {
            $schema: "https://json-schema.org/draft/2019-09/schema",
            $defs: { a: { $anchor: "_a" } },
          },
        ],
        ["an unknown $schema", { $schema: "https://example.com/custom-schema" }],
        ["a Draft-04 $schema", { $schema: "http://json-schema.org/draft-04/schema#" }],
        ["a numeric $schema", { $schema: 2020 }],
        [
          "an unknown nested $schema",
          { properties: { a: { $schema: "https://example.com/custom-schema" } } },
        ],
        [
          "Draft-07 tuple items beside a nested Draft-07 $schema",
          {
            properties: {
              a: { $schema: "http://json-schema.org/draft-07/schema#", type: "object" },
              b: { type: "array", items: [{ type: "number" }] },
            },
          },
        ],
        ["a numeric format", { properties: { id: { format: 1 } } }],
        ["a numeric title", { properties: { id: { title: 1 } } }],
        [
          "more than 1000 schemas",
          {
            properties: Object.fromEntries(
              Array.from({ length: 1000 }, (_, i) => [`p${i}`, { type: "string" }]),
            ),
          },
        ],
        [
          "nesting deeper than 12",
          Array.from({ length: 13 }).reduce<Record<string, unknown>>(
            (inner) => ({ type: "object", properties: { next: inner } }),
            { type: "string" },
          ),
        ],
      ] as const
    ).map(([label, schema]): [string, unknown] => [
      label,
      [{ name: "remote_tool", inputSchema: { type: "object", ...schema } }],
    ]),
  ])("refuses a remote tools/list whose tools hold %s", async (_label, tools) => {
    const api = await startFakeApi({
      "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 1, result: { tools } } },
    });
    try {
      const [list] = await stdioMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], {
        REVIEWS_URL: api.url,
        REVIEWS_ADMIN_TOKEN: "tok",
      });
      expect(api.seen).toHaveLength(1);
      expect(list).not.toHaveProperty("result");
      expect(list?.error).toMatchObject({
        code: -32000,
        message: "tools_list_failed",
        data: { error: { code: "UNEXPECTED_RESPONSE" } },
      });
    } finally {
      await api.close();
    }
  });

  it("relays a remote tools/list of every shipped tool, schemas unchanged", async () => {
    const tools = REVIEWS_MCP_TOOLS.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    expect(tools).toHaveLength(42);
    const api = await startFakeApi({
      "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 1, result: { tools } } },
    });
    try {
      const [list] = await stdioMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], {
        REVIEWS_URL: api.url,
        REVIEWS_ADMIN_TOKEN: "tok",
      });
      expect(list).toEqual({ jsonrpc: "2.0", id: 1, result: { tools } });
    } finally {
      await api.close();
    }
  });

  it("relays a remote tools/list whose tools carry an object inputSchema", async () => {
    const tools = [
      {
        name: "reviews_nested",
        inputSchema: {
          type: "object",
          properties: {
            filter: {
              type: "object",
              properties: { tags: { type: "array", items: { type: "string" } } },
              required: ["tags"],
              additionalProperties: false,
            },
            pair: {
              type: "array",
              prefixItems: [{ type: "string" }, { type: ["integer", "null"] }],
            },
            kind: { enum: ["a", "b"] },
            id: { anyOf: [{ type: "string" }, { $ref: "#/$defs/id" }], not: { type: "null" } },
          },
          $defs: { id: { type: "integer", minimum: 1 } },
          if: { required: ["kind"] },
          ...JSON.parse('{"then":{"required":["id"]}}'),
          else: { properties: { id: { type: "string" } } },
          allOf: [{ type: "object" }],
          oneOf: [{ required: ["filter"] }, { required: ["pair"] }],
        },
      },
      {
        name: "reviews_draft_2020_12",
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $id: "urn:example:reviews",
          $comment: "every keyword family",
          title: "All keywords",
          description: "A schema using every keyword family",
          type: "object",
          properties: {
            anything: true,
            nothing: false,
            name: { type: "string", minLength: 1, maxLength: 80, pattern: "^\\p{L}+$" },
            body: {
              contentEncoding: "base64",
              contentMediaType: "application/json",
              contentSchema: true,
            },
            tags: {
              type: "array",
              prefixItems: [{ type: "string" }, true],
              items: false,
              contains: { const: "a" },
              minContains: 1,
              maxContains: 2,
              minItems: 1,
              maxItems: 1,
              uniqueItems: true,
              unevaluatedItems: false,
            },
            score: {
              type: "number",
              minimum: 1,
              maximum: 1,
              exclusiveMinimum: 0,
              exclusiveMaximum: 6,
              multipleOf: 0.5,
              default: 3,
              examples: [1, 2],
            },
            id: { $ref: "#/$defs/id", readOnly: true, writeOnly: false, deprecated: false },
            when: { type: "string", format: "date-time" },
          },
          patternProperties: { "^x-": { type: "string" }, "^\\d+$": true },
          propertyNames: { pattern: "^[a-z0-9-]+$" },
          additionalProperties: false,
          unevaluatedProperties: false,
          minProperties: 0,
          maxProperties: 20,
          dependentRequired: { name: ["body"] },
          dependentSchemas: { tags: { required: ["name"] }, score: true },
          $defs: {
            id: { $anchor: "order_item", type: "integer", minimum: 1 },
            node: { $dynamicAnchor: "_node", $id: "urn:example:node" },
            tree: { $dynamicRef: "#_node" },
            never: false,
          },
          $vocabulary: { "https://json-schema.org/draft/2020-12/vocab/core": true },
          definitions: { legacy: true },
          not: false,
        },
      },
      {
        name: "reviews_draft_07",
        inputSchema: {
          $schema: "http://json-schema.org/draft-07/schema#",
          $id: "http://example.com/reviews.json",
          type: "object",
          properties: {
            pair: {
              type: "array",
              items: [{ type: "number" }, { type: "string" }],
              additionalItems: false,
            },
            list: { type: "array", items: { type: "string" } },
            id: { $ref: "#/definitions/id" },
          },
          dependencies: { pair: ["id"], list: { required: ["id"] } },
          definitions: { id: { type: "integer", minimum: 1 } },
        },
      },
      {
        name: "reviews_draft_2019_09",
        inputSchema: {
          $schema: "https://json-schema.org/draft/2019-09/schema#",
          type: "object",
          properties: {
            pair: {
              type: "array",
              items: [{ type: "number" }],
              additionalItems: { type: "string" },
            },
            list: { type: "array", items: true, unevaluatedItems: false, minContains: 0 },
          },
          $defs: { id: { $anchor: "order:item", type: "integer" } },
          dependentRequired: { pair: ["list"] },
        },
      },
      {
        name: "reviews_nested_dialect",
        inputSchema: {
          type: "object",
          properties: {
            legacy: {
              $schema: "http://json-schema.org/draft-07/schema#",
              $id: "urn:example:legacy",
              type: "array",
              items: [{ type: "number" }],
              additionalItems: false,
            },
            modern: { type: "array", prefixItems: [{ type: "number" }], items: false },
          },
        },
      },
      { name: "reviews_a", inputSchema: { type: "object" } },
      {
        name: "remote_tool",
        description: "ok",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
      },
      {
        name: "reviews_c",
        inputSchema: { type: "object", additionalProperties: { type: "number" } },
      },
    ];
    const api = await startFakeApi({
      "/v1/mcp": { status: 200, body: { jsonrpc: "2.0", id: 1, result: { tools } } },
    });
    try {
      const [list] = await stdioMcp([{ jsonrpc: "2.0", id: 1, method: "tools/list" }], {
        REVIEWS_URL: api.url,
        REVIEWS_ADMIN_TOKEN: "tok",
      });
      expect(list).toEqual({ jsonrpc: "2.0", id: 1, result: { tools } });
    } finally {
      await api.close();
    }
  });

  it("keeps stdio MCP offline to the 4 config tools without REVIEWS_URL", async () => {
    const [list, queue, resources] = await stdioMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "reviews_moderation_queue", arguments: {} },
        },
        { jsonrpc: "2.0", id: 3, method: "resources/list" },
      ],
      {},
    );
    expect((list!.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
      "reviews_config_export",
      "reviews_config_validate",
      "reviews_config_diff",
      "reviews_config_apply",
    ]);
    expect(queue?.error).toEqual({
      code: -32602,
      message: "Unknown tool: reviews_moderation_queue",
    });
    expect(resources?.result).toMatchObject({
      resources: [{ uri: "archway://reviews/config/schema" }],
    });
  });

  it("prints --help with one contiguous Examples list followed by the Idempotency-Key note", async () => {
    const help = await runCliProcess(["--help"]);
    expect(help.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(help.stderr).toBe("");
    const lines = help.stdout.split("\n");
    const start = lines.indexOf("Examples:");
    const end = lines.indexOf("", start);
    const examples = lines.slice(start + 1, end);
    expect(examples.length).toBeGreaterThan(3);
    expect(examples.every((line) => line.startsWith("  archway-reviews "))).toBe(true);
    expect(examples.some((line) => line.includes(" migrate import "))).toBe(true);
    expect(examples.some((line) => line.includes(" doctor "))).toBe(true);
    const note = lines.findIndex((line) => line.includes("Idempotency-Key"));
    expect(note).toBeGreaterThan(end);
    expect(lines.slice(end).some((line) => line.startsWith("  archway-reviews "))).toBe(false);
    for (const usage of ["migrate import <export.csv>", "doctor [--url <url>]"]) {
      expect(help.stdout).toContain(`  archway-reviews ${usage}`);
    }
  });

  it("enforces P0-1/P1-1/P1-8/P2-5 CLI & stdio MCP security hardening (flags, preconditions, log safety, atomic writes, missing --current)", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "state.json");
    const desiredPath = join(dir, "desired.json");
    const logPath = join(dir, "cli.jsonl");
    writeFileSync(statePath, JSON.stringify(createDefaultReviewsConfigV1("shopify"), null, 2));
    writeFileSync(
      desiredPath,
      JSON.stringify({
        schema: REVIEWS_CONFIG_SCHEMA_ID,
        schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
        resources: { publish_policy: { deadline_days: 7 } },
      }),
    );

    // P1-1: Unknown flags & value-on-boolean-flag rejected with exit code 2
    expect((await runReviewsCli(["--bogus-flag"])).exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect((await runReviewsCli(["-x"])).exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect((await runReviewsCli(["config", "apply", desiredPath, "--confirm=true"])).exitCode).toBe(
      CLI_EXIT_CODES.DRIFT_OR_USAGE,
    );

    // P0-1: Blank, whitespace, quoted-empty, and wildcard preconditions fail closed (exit 2)
    for (const badRev of ["", "   ", '""', 'W/""', "*"]) {
      const res = await runReviewsCli([
        "config",
        "apply",
        desiredPath,
        "--current",
        statePath,
        "--expected-revision",
        badRev,
        "--json",
      ]);
      expect(res.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
      expect(JSON.parse(res.stdout)).toMatchObject({ error: { code: "INVALID_PRECONDITION" } });
    }
    const badHash = await runReviewsCli([
      "config",
      "apply",
      desiredPath,
      "--current",
      statePath,
      "--plan-hash",
      "   ",
      "--json",
    ]);
    expect(badHash.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(JSON.parse(badHash.stdout)).toMatchObject({ error: { code: "INVALID_PRECONDITION" } });

    // P1-8: Dry-run argument/flag error NEVER writes to ARCHWAY_CLI_LOG_PATH
    const dryErr = await runReviewsCli(["config", "apply", "--unknown-flag"], {
      env: { ARCHWAY_CLI_LOG_PATH: logPath },
    });
    expect(dryErr.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(existsSync(logPath)).toBe(false);
    expect(dryErr.stderr).toContain('"dry_run":true');

    // P1-8: Unknown command does NOT echo untrusted argv and logs canonical "unknown"
    const secretPayload = "untrusted-secret-token-argument";
    const unknownRes = await runReviewsCli(["totally-bogus", secretPayload], {
      env: {
        ARCHWAY_CLI_LOG_PATH: logPath,
        AGENT_TOOL_CALL_ID: "call-\u0085\u2028\u2029\uD800-ok",
      },
    });
    expect(unknownRes.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    expect(unknownRes.stdout).not.toContain(secretPayload);
    const logged = JSON.parse(readFileSync(logPath, "utf8").trim()) as {
      command: string;
      tool_call_id: string;
    };
    expect(logged.command).toBe("unknown");
    expect(logged.tool_call_id).toBe("call--ok");

    // P1-8: Symlinked ARCHWAY_CLI_LOG_PATH is refused without touching target
    const targetFile = join(dir, "sensitive-target.txt");
    writeFileSync(targetFile, "ORIGINAL", "utf8");
    const symLog = join(dir, "sym-log.jsonl");
    symlinkSync(targetFile, symLog);
    const symLogRun = await runReviewsCli(["--version", "--json"], {
      env: { ARCHWAY_CLI_LOG_PATH: symLog },
    });
    expect(symLogRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL");
    expect(symLogRun.stderr).toContain("ARCHWAY_CLI_LOG_PATH_REFUSED");

    // NIT-R2: Unwritable parent directory for ARCHWAY_CLI_LOG_PATH emits warning instead of throwing
    const impossibleLogPath = join(targetFile, "cannot-mkdir", "cli.jsonl");
    const mkdirFailRun = await runReviewsCli(["--version", "--json"], {
      env: { ARCHWAY_CLI_LOG_PATH: impossibleLogPath },
    });
    expect(mkdirFailRun.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(mkdirFailRun.stderr).toContain("ARCHWAY_CLI_LOG_PATH_REFUSED");

    // P1-8: Symlinked --out target is refused cleanly without overwriting target
    const symOut = join(dir, "sym-out.json");
    symlinkSync(targetFile, symOut);
    const symOutRun = await runReviewsCli(["config", "schema", "--out", symOut, "--json"]);
    expect(symOutRun.exitCode).toBe(CLI_EXIT_CODES.VALIDATION_OR_AUDIT);
    expect(JSON.parse(symOutRun.stdout)).toMatchObject({ error: { code: "WRITE_REFUSED" } });
    expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL");

    // P2-5: Explicit --current <missing.json> exits 4 (FILE_NOT_FOUND)
    const missingCurrent = await runReviewsCli([
      "config",
      "diff",
      desiredPath,
      "--current",
      join(dir, "does-not-exist.json"),
      "--json",
    ]);
    expect(missingCurrent.exitCode).toBe(CLI_EXIT_CODES.NOT_FOUND);
    expect(JSON.parse(missingCurrent.stdout)).toMatchObject({ error: { code: "FILE_NOT_FOUND" } });

    // P0-1/P1-1/P2-5: Stdio MCP strict arg/precondition validation and -32602 on errors
    const stdioUnknownArg = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: { extra: true } },
      },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(stdioUnknownArg?.error?.code).toBe(-32602);

    const stdioBadArgsType = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: "not-an-object" },
      },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(stdioBadArgsType?.error?.code).toBe(-32602);

    const stdioEmptyQuoteRev = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: {
            config: {
              schema: REVIEWS_CONFIG_SCHEMA_ID,
              schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
              resources: { publish_policy: { deadline_days: 7 } },
            },
            expected_revision: '""',
          },
        },
      },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(stdioEmptyQuoteRev?.error?.code).toBe(-32602);

    const stdioMissingState = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      },
      { env: { REVIEWS_CONFIG_FILE: join(dir, "missing-state.json") } },
    );
    expect(stdioMissingState?.error?.code).toBe(-32602);

    const stdioInvalidConfigApply = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: { config: { schema: "bad.schema" }, dry_run: true },
        },
      },
      { env: { REVIEWS_CONFIG_FILE: statePath } },
    );
    expect(stdioInvalidConfigApply?.error?.code).toBe(-32602);
  });

  it("enforces P0-2 and P1-7 agent-pack containment, symlink/FIFO/dangling fail-fast, and strict permissions/MCP/SKILL/evals audits", () => {
    // P0-2: Dangling symlink inside pack reports SYMLINK_FORBIDDEN (never MISSING_FILE) and aborts before reading files
    const danglingDir = makeTempDir();
    createValidTempPack(danglingDir);
    symlinkSync(join(danglingDir, "does-not-exist-target"), join(danglingDir, "dangling-link.md"));
    // Also tamper AGENTS.md to prove verifyReviewsAgentPack returns BEFORE reading any file contents
    writeFileSync(join(danglingDir, "AGENTS.md"), "# Tampered\n", "utf8");
    const danglingRes = verifyReviewsAgentPack(danglingDir);
    expect(danglingRes.ok).toBe(false);
    expect(danglingRes.issues.some((i) => i.code === "SYMLINK_FORBIDDEN")).toBe(true);
    expect(danglingRes.issues.some((i) => i.code === "CHECKSUM_MISMATCH")).toBe(false);

    // P0-2: Dangling symlink as pack root reports SYMLINK_FORBIDDEN (not MISSING_DIR)
    const rootDangling = join(makeTempDir(), "pack-link");
    symlinkSync("/nonexistent/pack/root", rootDangling);
    const rootDanglingRes = verifyReviewsAgentPack(rootDangling);
    expect(rootDanglingRes.ok).toBe(false);
    expect(rootDanglingRes.issues[0]?.code).toBe("SYMLINK_FORBIDDEN");

    // P0-2: Intermediate directory symlink rejected
    const dirSymPack = makeTempDir();
    createValidTempPack(dirSymPack);
    const outsideDir = makeTempDir();
    writeFileSync(join(outsideDir, "escaped.txt"), "secret", "utf8");
    symlinkSync(outsideDir, join(dirSymPack, "linked-subdir"));
    const dirSymRes = verifyReviewsAgentPack(dirSymPack);
    expect(dirSymRes.ok).toBe(false);
    expect(dirSymRes.issues.some((i) => i.code === "SYMLINK_FORBIDDEN")).toBe(true);

    // P0-2: Manifest path traversal (../outside.txt) rejected with PATH_TRAVERSAL_FORBIDDEN
    const traversalPack = makeTempDir();
    createValidTempPack(traversalPack);
    const manifestPath = join(traversalPack, "archway.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      files: Record<string, { bytes: number; sha256: string }>;
    };
    manifest.files["../outside.txt"] = { bytes: 4, sha256: "0".repeat(64) };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    const traversalRes = verifyReviewsAgentPack(traversalPack);
    expect(traversalRes.ok).toBe(false);
    expect(traversalRes.issues.some((i) => i.code === "PATH_TRAVERSAL_FORBIDDEN")).toBe(true);

    // P0-2: FIFO inside pack fails fast with UNSUPPORTED_FILE_TYPE (no hang!)
    const fifoPack = makeTempDir();
    createValidTempPack(fifoPack);
    execFileSync("mkfifo", [join(fifoPack, "hang-pipe")]);
    const fifoRes = verifyReviewsAgentPack(fifoPack);
    expect(fifoRes.ok).toBe(false);
    expect(fifoRes.issues.some((i) => i.code === "UNSUPPORTED_FILE_TYPE")).toBe(true);

    // P0-2: Standalone auditReviewsPermissions refuses dangling symlink on permissions.json & --mcp
    const standDir = makeTempDir();
    createValidTempPack(standDir);
    const danglingMcp = join(standDir, "dangling-mcp.json");
    symlinkSync(join(standDir, "missing-mcp-target"), danglingMcp);
    const standAudit = auditReviewsPermissions(join(standDir, "permissions.json"), {
      mcpPath: danglingMcp,
    });
    expect(standAudit.ok).toBe(false);
    expect(standAudit.issues.some((i) => i.code === "SYMLINK_FORBIDDEN")).toBe(true);

    // P1-7: Strict permissions.json (missing limits, unknown key, unknown requireApproval, prototype pollution)
    const strictPermDir = makeTempDir();
    writeFileSync(
      join(strictPermDir, "permissions.json"),
      JSON.stringify({
        schema: "archway.permissions.v1",
        service: "archway-reviews",
        defaultPolicy: "deny",
        default_policy: "allow",
        allow: ["reviews_config_export"],
        requireApproval: { unknown_tool: "yes" },
      }),
      "utf8",
    );
    const strictPermRes = auditReviewsPermissions(join(strictPermDir, "permissions.json"));
    expect(strictPermRes.ok).toBe(false);
    expect(strictPermRes.issues.some((i) => i.code === "UNKNOWN_KEY")).toBe(true);
    expect(strictPermRes.issues.some((i) => i.code === "MISSING_LIMITS")).toBe(true);
    expect(strictPermRes.issues.some((i) => i.code === "UNKNOWN_APPROVAL_TOOL")).toBe(true);

    // P1-7: mcp.json recursive audit catches hardcoded headers, args, embedded URL creds, and deep nesting
    const badMcpDir = makeTempDir();
    createValidTempPack(badMcpDir);
    writeFileSync(
      join(badMcpDir, "mcp.json"),
      JSON.stringify({
        schema: "archway.mcp-wiring.v1",
        mcpServers: {
          "archway-reviews": {
            transport: "http",
            url: "https://user:pass123@reviews.example/v1/mcp?api_key=hardcoded123",
            headers: { Authorization: "Bearer literal-token-value" },
            args: ["--token=hardcoded-arg-secret"],
          },
        },
      }),
      "utf8",
    );
    const badMcpAudit = auditReviewsPermissions(join(badMcpDir, "permissions.json"), {
      mcpPath: join(badMcpDir, "mcp.json"),
    });
    expect(badMcpAudit.ok).toBe(false);
    expect(badMcpAudit.issues.some((i) => i.code === "RAW_SECRET_FORBIDDEN")).toBe(true);
    expect(badMcpAudit.issues.some((i) => i.code === "HARDCODED_CREDENTIAL_FORBIDDEN")).toBe(true);

    // P2-R2: Multi-param and duplicate-param query bypasses in mcp.json url are caught
    for (const bypassUrl of [
      "https://reviews.example/v1/mcp?token=${REVIEWS_TOKEN}&api_key=HARDCODED",
      "https://reviews.example/v1/mcp?token=${REVIEWS_TOKEN}&token=HARDCODED",
    ]) {
      writeFileSync(
        join(badMcpDir, "mcp.json"),
        JSON.stringify({
          schema: "archway.mcp-wiring.v1",
          mcpServers: {
            "archway-reviews": {
              transport: "http",
              url: bypassUrl,
            },
          },
        }),
        "utf8",
      );
      const bypassAudit = auditReviewsPermissions(join(badMcpDir, "permissions.json"), {
        mcpPath: join(badMcpDir, "mcp.json"),
      });
      expect(bypassAudit.ok).toBe(false);
      expect(bypassAudit.issues.some((i) => i.code === "HARDCODED_CREDENTIAL_FORBIDDEN")).toBe(
        true,
      );
    }

    // P1-7 & P2-R1: SKILL.md indented & zero-indented YAML block lists + duplicate frontmatter key
    const skillDir = makeTempDir();
    createValidTempPack(skillDir);
    const skillPath = join(skillDir, "reviews", "skills", "manage-reviews-config", "SKILL.md");
    writeFileSync(
      skillPath,
      [
        "---",
        "name: manage-reviews-config",
        "name: duplicate-name",
        "description: Test skill.",
        "allowed-tools:",
        "- reviews_config_export",
        "- reviews_moderation_decide",
        "---",
        "",
        "# Body",
      ].join("\n"),
      "utf8",
    );
    const skillRes = verifyReviewsAgentPack(skillDir);
    expect(skillRes.ok).toBe(false);
    expect(skillRes.issues.some((i) => i.code === "DUPLICATE_FRONTMATTER_KEY")).toBe(true);
    expect(skillRes.issues.some((i) => i.code === "SKILL_TOOL_NOT_ALLOWED")).toBe(true);

    // P1-7: Unknown eval case kind fails closed with UNKNOWN_EVAL_KIND
    const evalDir = makeTempDir();
    createValidTempPack(evalDir);
    writeFileSync(
      join(evalDir, "reviews", "evals", "config-pack-evals.json"),
      JSON.stringify({
        schema: "archway.agent-pack-evals.v1",
        cases: [{ id: "bogus", kind: "unknown_kind", expectedValid: true }],
      }),
      "utf8",
    );
    const evalRes = verifyReviewsAgentPack(evalDir);
    expect(evalRes.ok).toBe(false);
    expect(evalRes.issues.some((i) => i.code === "UNKNOWN_EVAL_KIND")).toBe(true);
  });
});
