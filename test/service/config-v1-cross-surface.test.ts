import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import { verifyReviewsAgentPack } from "../../src/cli/agent-pack.ts";
import { CLI_EXIT_CODES, handleStdioMcpRequest, runReviewsCli } from "../../src/cli/reviews-cli.ts";
import {
  REVIEWS_CONFIG_RESOURCE_SECTIONS,
  type ReviewsConfigDocumentV1,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { createGoogleFeedService } from "../../src/service/google-feed.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createIncentiveService } from "../../src/service/incentives.ts";
import { createProductGroupService } from "../../src/service/product-groups.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createRetailSyndicationDeliveryService } from "../../src/service/retail-syndication-delivery.ts";
import { createSyndicationFeedService } from "../../src/service/syndication-feed.ts";
import {
  createBillingService,
  createOutboundWebhookService,
} from "../../src/service/webhooks-and-billing.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const AGENT_PACK_DIR = join(REPO_ROOT, "agent-pack");
const EXAMPLE_CONFIG_PATH = join(AGENT_PACK_DIR, "reviews", "config.example.json");
const STAGING_OVERLAY_PATH = join(AGENT_PACK_DIR, "reviews", "overlays", "staging.example.json");

describe("Committed agent-pack/ verification and 4-surface Estate Config-as-Code parity", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  it("verifies committed agent-pack/ integrity, zero symlinks, permissions audit, evals, and full 9-domain example config", async () => {
    const packResult = verifyReviewsAgentPack(AGENT_PACK_DIR);
    expect(packResult.issues).toEqual([]);
    expect(packResult.ok).toBe(true);
    expect(packResult.file_count).toBeGreaterThanOrEqual(9);
    expect(packResult.evals_passed).toBeGreaterThanOrEqual(4);

    const permCli = await runReviewsCli([
      "permissions",
      "audit",
      join(AGENT_PACK_DIR, "permissions.json"),
      "--mcp",
      join(AGENT_PACK_DIR, "mcp.json"),
      "--manifest",
      join(AGENT_PACK_DIR, "archway.manifest.json"),
      "--json",
    ]);
    expect(permCli.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(permCli.stdout)).toMatchObject({ ok: true, issues: [] });

    const packCli = await runReviewsCli(["pack", "verify", AGENT_PACK_DIR, "--json"]);
    expect(packCli.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(packCli.stdout)).toMatchObject({ ok: true, issues: [] });

    const example = JSON.parse(
      readFileSync(EXAMPLE_CONFIG_PATH, "utf8"),
    ) as ReviewsConfigDocumentV1;
    expect(Object.keys(example.resources).toSorted()).toEqual(
      [...REVIEWS_CONFIG_RESOURCE_SECTIONS].toSorted(),
    );
    expect(example.resources.product_review_groups.length).toBeGreaterThan(0);
    expect(example.resources.outbound_webhooks.length).toBeGreaterThan(0);
    expect(example.resources.retail_syndication_targets.length).toBeGreaterThan(0);
    expect(example.resources.ecosystem_integrations.length).toBeGreaterThan(0);
    expect(example.resources.checkout_cro.blocks.length).toBeGreaterThan(0);
  });

  it("applies the exact same committed fixture + staging overlay through HTTP, CLI, and MCP to 3 clean tenants with identical content_sha256", async () => {
    const tHttp = await w.tenant("surface-http.myshopify.com");
    const tCli = await w.tenant("surface-cli.myshopify.com");
    const tMcp = await w.tenant("surface-mcp.myshopify.com");
    const tStdio = await w.tenant("surface-stdio.myshopify.com");
    const tUntouched = await w.tenant("surface-untouched.myshopify.com");

    const tokenMap = new Map<string, string>([
      ["Bearer tok-http", tHttp.id],
      ["Bearer tok-cli", tCli.id],
      ["Bearer tok-mcp", tMcp.id],
      ["Bearer tok-stdio", tStdio.id],
      ["Bearer tok-untouched", tUntouched.id],
    ]);

    const configV1 = createReviewsConfigService({ pool: w.pool, clock: w.clock, keyring });
    const cro = createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "surface-cro-secret",
    });
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      senderHmacSecret: "surface-sender-secret-32bytes!!!",
      appBaseUrl: "https://reviews.example",
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const feed = createGoogleFeedService({ pool: w.pool, clock: w.clock, core: w.core });
    const replies = createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender });
    const importer = createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    });
    const productGroups = createProductGroupService({ pool: w.pool, clock: w.clock });
    const syndicationFeed = createSyndicationFeedService({ pool: w.pool, clock: w.clock });
    const qaAndAi = createQaAndAiService({ pool: w.pool, clock: w.clock, keyring });
    const incentives = createIncentiveService({ pool: w.pool, clock: w.clock });
    const outboundWebhooks = createOutboundWebhookService({
      pool: w.pool,
      clock: w.clock,
      keyring,
    });
    const billing = createBillingService({ pool: w.pool, clock: w.clock });
    const retailSyndicationDelivery = createRetailSyndicationDeliveryService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      syndicationFeed,
    });
    const mcp = createReviewsMcpServer({
      core: w.core,
      cro,
      requests,
      replies,
      importer,
      productGroups,
      syndicationFeed,
      qaAndAi,
      incentives,
      outboundWebhooks,
      billing,
      configV1,
    });
    const app = createReviewsAppHandler({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro,
      requests,
      collection,
      feed,
      mcp,
      configV1,
      productGroups,
      syndicationFeed,
      qaAndAi,
      incentives,
      outboundWebhooks,
      billing,
      retailSyndicationDelivery,
      authenticateAdmin: async (req) => {
        const tenantId = tokenMap.get(req.headers.get("authorization") ?? "");
        return tenantId ? { tenantId, actor: lead } : null;
      },
      resolveCheckoutTenant: async () => null,
    });

    const baseUntouched = await configV1.exportConfigV1(tUntouched.id);
    const configDoc = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, "utf8")) as Record<
      string,
      unknown
    >;
    const stagingOverlay = JSON.parse(readFileSync(STAGING_OVERLAY_PATH, "utf8")) as Record<
      string,
      unknown
    >;

    // Surface 1: HTTP API
    const httpDiffRes = await app(
      new Request("https://reviews.invalid/v1/config/diff", {
        method: "POST",
        headers: { authorization: "Bearer tok-http", "content-type": "application/json" },
        body: JSON.stringify({ config: configDoc, overlay: stagingOverlay }),
      }),
    );
    expect(httpDiffRes.status).toBe(200);
    const httpPlan = (await httpDiffRes.json()) as { base_revision: string; plan_hash: string };
    const httpApplyRes = await app(
      new Request("https://reviews.invalid/v1/config/apply", {
        method: "POST",
        headers: {
          authorization: "Bearer tok-http",
          "content-type": "application/json",
          "if-match": `"${httpPlan.base_revision}"`,
          "idempotency-key": "surface-http-apply",
        },
        body: JSON.stringify({
          config: configDoc,
          overlay: stagingOverlay,
          dry_run: false,
          plan_hash: httpPlan.plan_hash,
        }),
      }),
    );
    expect(httpApplyRes.status).toBe(200);
    const httpExport = await configV1.exportConfigV1(tHttp.id);

    // Surface 2: Agent-native CLI over HTTP
    const appFetch: typeof fetch = (input, init) =>
      app(input instanceof Request ? input : new Request(String(input), init));
    const cliEnv = {
      REVIEWS_URL: "https://reviews.invalid",
      REVIEWS_ADMIN_TOKEN: "tok-cli",
    };

    const cliDriftBefore = await runReviewsCli(
      ["config", "drift", EXAMPLE_CONFIG_PATH, "--overlay", STAGING_OVERLAY_PATH, "--json"],
      { env: cliEnv, fetchImpl: appFetch },
    );
    expect(cliDriftBefore.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    const cliPlan = JSON.parse(cliDriftBefore.stdout) as {
      base_revision: string;
      plan_hash: string;
    };

    const cliApply = await runReviewsCli(
      [
        "config",
        "apply",
        EXAMPLE_CONFIG_PATH,
        "--overlay",
        STAGING_OVERLAY_PATH,
        "--confirm",
        "--expected-revision",
        cliPlan.base_revision,
        "--plan-hash",
        cliPlan.plan_hash,
        "--idempotency-key",
        "surface-cli-apply",
        "--json",
      ],
      { env: cliEnv, fetchImpl: appFetch },
    );
    expect(cliApply.exitCode).toBe(CLI_EXIT_CODES.OK);

    // Empty 2nd diff -> CLI drift exits 0
    const cliDriftAfter = await runReviewsCli(
      ["config", "drift", EXAMPLE_CONFIG_PATH, "--overlay", STAGING_OVERLAY_PATH, "--json"],
      { env: cliEnv, fetchImpl: appFetch },
    );
    expect(cliDriftAfter.exitCode).toBe(CLI_EXIT_CODES.OK);
    expect(JSON.parse(cliDriftAfter.stdout)).toMatchObject({ in_sync: true, has_changes: false });

    // Modified fixture -> CLI drift exits 2
    const tmpDir = mkdtempSync(join(tmpdir(), "archway-reviews-drift-"));
    try {
      const modifiedPath = join(tmpDir, "modified.json");
      const modified = structuredClone(configDoc) as {
        resources: { publish_policy: { deadline_days: number } };
      };
      modified.resources.publish_policy.deadline_days = 3;
      writeFileSync(modifiedPath, JSON.stringify(modified, null, 2), "utf8");
      const cliDriftModified = await runReviewsCli(
        ["config", "drift", modifiedPath, "--overlay", STAGING_OVERLAY_PATH, "--json"],
        { env: cliEnv, fetchImpl: appFetch },
      );
      expect(cliDriftModified.exitCode).toBe(CLI_EXIT_CODES.DRIFT_OR_USAGE);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    const cliExport = await configV1.exportConfigV1(tCli.id);

    // Surface 3: MCP JSON-RPC 2.0
    const mcpDiffRes = await app(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { authorization: "Bearer tok-mcp", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "reviews_config_diff",
            arguments: { config: configDoc, overlay: stagingOverlay },
          },
        }),
      }),
    );
    const mcpPlan = (
      (await mcpDiffRes.json()) as {
        result: { structuredContent: { base_revision: string; plan_hash: string } };
      }
    ).result.structuredContent;

    const mcpApplyRes = await app(
      new Request("https://reviews.invalid/v1/mcp", {
        method: "POST",
        headers: { authorization: "Bearer tok-mcp", "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "reviews_config_apply",
            arguments: {
              config: configDoc,
              overlay: stagingOverlay,
              dry_run: false,
              confirm: true,
              expected_revision: mcpPlan.base_revision,
              plan_hash: mcpPlan.plan_hash,
              idempotency_key: "surface-mcp-apply",
            },
          },
        }),
      }),
    );
    expect(mcpApplyRes.status).toBe(200);
    const mcpExport = await configV1.exportConfigV1(tMcp.id);

    const stdio = { env: { ...cliEnv, REVIEWS_ADMIN_TOKEN: "tok-stdio" }, fetchImpl: appFetch };
    const stdioDiff = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "reviews_config_diff",
          arguments: { config: configDoc, overlay: stagingOverlay },
        },
      },
      stdio,
    );
    const stdioPlan = (
      stdioDiff as { result: { structuredContent: { base_revision: string; plan_hash: string } } }
    ).result.structuredContent;
    const stdioApply = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "reviews_config_apply",
          arguments: {
            config: configDoc,
            overlay: stagingOverlay,
            dry_run: false,
            confirm: true,
            expected_revision: stdioPlan.base_revision,
            plan_hash: stdioPlan.plan_hash,
            idempotency_key: "surface-stdio-apply",
          },
        },
      },
      stdio,
    );
    expect(stdioApply?.error).toBeUndefined();
    const stdioExported = await handleStdioMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "reviews_config_export", arguments: {} },
      },
      stdio,
    );
    expect(stdioExported?.result).toMatchObject({
      structuredContent: {
        content_sha256: httpExport.content_sha256,
        revision: httpExport.revision,
      },
    });
    expect((await configV1.exportConfigV1(tStdio.id)).revision).toBe(httpExport.revision);

    // Identical content_sha256 & revision across HTTP, CLI, and MCP!
    expect(cliExport.content_sha256).toBe(httpExport.content_sha256);
    expect(mcpExport.content_sha256).toBe(httpExport.content_sha256);
    expect(cliExport.revision).toBe(httpExport.revision);
    expect(mcpExport.revision).toBe(httpExport.revision);

    // Untouched tenant stayed completely isolated
    expect((await configV1.exportConfigV1(tUntouched.id)).content_sha256).toBe(
      baseUntouched.content_sha256,
    );
  });
});
