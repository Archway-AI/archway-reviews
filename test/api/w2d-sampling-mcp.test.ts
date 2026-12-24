import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsMcpServer } from "../../src/api/mcp.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { createCheckoutCroService } from "../../src/service/checkout-cro.ts";
import { createImportService } from "../../src/service/importers.ts";
import { createReplyService } from "../../src/service/replies.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSamplingService } from "../../src/service/sampling.ts";
import { agent, createWorld, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SECRET = "sampling-mcp-secret-32bytes!!!!!";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

function build(withSampling: boolean) {
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    senderHmacSecret: SECRET,
    appBaseUrl: "https://reviews.example.com",
  });
  const sampling = createSamplingService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    sender: requests.sender,
    appBaseUrl: "https://reviews.example.com",
    senderHmacSecret: SECRET,
  });
  return createReviewsMcpServer({
    core: w.core,
    cro: createCheckoutCroService({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      tenantSecret: () => "mcp-cro-secret",
    }),
    requests,
    replies: createReplyService({ pool: w.pool, clock: w.clock, sender: requests.sender }),
    importer: createImportService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      resolveProductId: () => "prod-1",
    }),
    ...(withSampling ? { sampling } : {}),
  });
}

const body = {
  name: "MCP seeding",
  productIds: ["prod-s"],
  disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
  inviteDelayDays: 2,
};

describe("sampling MCP tools", () => {
  it("lists the tools only when the sampling service is wired", () => {
    const names = (server: ReturnType<typeof build>) => server.listTools().map((t) => t.name);
    expect(names(build(true))).toEqual(
      expect.arrayContaining([
        "reviews_sampling_campaigns_list",
        "reviews_sampling_campaign_create",
      ]),
    );
    expect(names(build(false))).not.toContain("reviews_sampling_campaigns_list");
    expect(names(build(false))).not.toContain("reviews_sampling_campaign_create");
  });

  it("lets a lead create a draft campaign and anyone list it", async () => {
    const { id } = await w.tenant();
    const server = build(true);
    const created = (await server.callTool(
      { tenantId: id, actor: lead },
      "reviews_sampling_campaign_create",
      body,
    )) as { id: string; status: string };
    expect(created.status).toBe("draft");
    const listed = (await server.callTool(
      { tenantId: id, actor: moderator },
      "reviews_sampling_campaigns_list",
      {},
    )) as { campaigns: { id: string }[] };
    expect(listed.campaigns.map((c) => c.id)).toEqual([created.id]);
  });

  it("refuses creation by a moderator or an agent", async () => {
    const { id } = await w.tenant();
    const server = build(true);
    for (const actor of [moderator, agent]) {
      await expect(
        server.callTool({ tenantId: id, actor }, "reviews_sampling_campaign_create", body),
      ).rejects.toMatchObject({ code: "actor_not_allowed" });
    }
  });

  it("refuses a rating gate", async () => {
    const { id } = await w.tenant();
    await expect(
      build(true).callTool({ tenantId: id, actor: lead }, "reviews_sampling_campaign_create", {
        ...body,
        minRating: 4,
      }),
    ).rejects.toMatchObject({ code: "unknown_field" });
  });
});
