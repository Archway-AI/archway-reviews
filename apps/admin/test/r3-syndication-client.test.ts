import { describe, expect, it } from "vitest";
import { createReviewsAdminClient, ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

const NOW = new Date("2026-06-15T12:00:00.000Z");
const TARGET_WIRE = {
  id: "t1",
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://partner.example/hook",
  partnerAccountId: null,
  authHeaderName: "authorization",
  hasCredential: false,
  sftp: null,
  enabled: true,
  createdAt: "2026-06-15T12:00:00.000Z",
  updatedAt: "2026-06-15T12:00:00.000Z",
};

async function code(promise: Promise<unknown>): Promise<[number, string] | null> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ReviewsAdminApiError) return [error.status, error.code];
    throw error;
  }
  return null;
}

describe("syndication client optimistic locking", () => {
  it("sends createOnly in the PUT body and expectedUpdatedAt in the disable body", async () => {
    const seen: { url: string; method: string | undefined; body: unknown }[] = [];
    const client = createReviewsAdminClient({
      baseUrl: "https://reviews.example.org",
      fetchImpl: async (url, init) => {
        seen.push({
          url: String(url),
          method: init?.method,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return new Response(JSON.stringify({ target: TARGET_WIRE }), { status: 200 });
      },
    });
    await client.upsertSyndicationTarget({
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      createOnly: true,
    });
    await client.disableSyndicationTarget("t/1", "2026-06-15T12:00:00.000Z");
    expect(seen[0]).toMatchObject({
      method: "PUT",
      body: { partner: "walmart", createOnly: true },
    });
    expect(seen[1]).toMatchObject({
      method: "POST",
      url: "https://reviews.example.org/v1/admin/syndication/targets/t%2F1/disable",
      body: { expectedUpdatedAt: "2026-06-15T12:00:00.000Z" },
    });
  });

  it("sample client: createOnly on an existing partner answers 409", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [existing] = await client.listSyndicationTargets();
    if (!existing) throw new Error("sample target missing");
    const input = {
      partner: existing.partner,
      channel: existing.channel,
      transport: existing.transport,
    };
    expect(await code(client.upsertSyndicationTarget({ ...input, createOnly: true }))).toEqual([
      409,
      "stale_revision",
    ]);
    expect((await client.listSyndicationTargets())[0]).toEqual(existing);
    const created = await client.upsertSyndicationTarget({
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://walmart.example.com/reviews",
      createOnly: true,
    });
    expect(created.partner).toBe("walmart");
  });

  it("sample client: disable honours expectedUpdatedAt", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [existing] = await client.listSyndicationTargets();
    if (!existing) throw new Error("sample target missing");
    expect(
      await code(client.disableSyndicationTarget(existing.id, "2020-01-01T00:00:00.000Z")),
    ).toEqual([409, "stale_revision"]);
    expect((await client.listSyndicationTargets())[0]?.enabled).toBe(existing.enabled);
    const done = await client.disableSyndicationTarget(
      existing.id,
      existing.updatedAt.toISOString(),
    );
    expect(done.enabled).toBe(false);
  });
});
