import { describe, expect, it } from "vitest";
import { ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

const client = () =>
  createSampleReviewsAdminClient({ now: () => new Date("2026-03-04T12:00:00Z") });

const doc = (items: unknown) => ({
  schema: "archway.reviews.config.v1",
  schema_version: "1",
  resources: { ecosystem_integrations: items },
});

describe("W2-C sample client integrations and Config-as-Code", () => {
  it("keeps the credential as a flag and never returns it", async () => {
    const c = client();
    const saved = await c.saveIntegration("zendesk", {
      enabled: true,
      settings: { triggerOn: "all_published", subdomain: "acme", apiUserEmail: "a@acme.com" },
      credential: "zd-secret-token",
    });
    expect(saved.credentialSet).toBe(true);
    expect(JSON.stringify(await c.listIntegrations())).not.toContain("zd-secret-token");
    const kept = await c.saveIntegration("zendesk", { enabled: false, settings: saved.settings });
    expect(kept.credentialSet).toBe(true);
    const cleared = await c.saveIntegration("zendesk", {
      enabled: false,
      settings: saved.settings,
      credential: null,
    });
    expect(cleared.credentialSet).toBe(false);
  });

  it("tests a saved connector in shadow mode and refuses an unknown one", async () => {
    const c = client();
    expect(await c.testIntegration("klaviyo")).toEqual({
      ok: true,
      statusCode: null,
      error: null,
      shadow: true,
    });
    await expect(c.testIntegration("gorgias")).rejects.toBeInstanceOf(ReviewsAdminApiError);
    await expect(
      c.saveIntegration("gorgias", {
        enabled: true,
        settings: { triggerOn: "all_published", account: "Bad Name", apiUserEmail: "a@acme.com" },
      }),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("exports ecosystem_integrations with a custody pointer for a connector set in Studio", async () => {
    const c = client();
    await c.saveIntegration("loyalty", {
      enabled: true,
      settings: { provider: "smile", endpointUrl: "https://points.example.com/award" },
      credential: "whsec-1",
    });
    const { config } = await c.exportConfigV1();
    expect(config.resources.ecosystem_integrations).toEqual([
      {
        kind: "klaviyo",
        enabled: true,
        settings: { sync_profile_attributes: true },
        credential_ref: { $secretRef: "custody:integrations/klaviyo" },
      },
      {
        kind: "loyalty",
        enabled: true,
        settings: { provider: "smile", endpoint_url: "https://points.example.com/award" },
        credential_ref: { $secretRef: "custody:integrations/loyalty" },
      },
    ]);
  });

  it("validates ecosystem_integrations in a config document", async () => {
    const c = client();
    const good = {
      kind: "gorgias",
      enabled: true,
      settings: { trigger_on: "new_question", account: "acme", api_user_email: "a@acme.com" },
      credential_ref: { $secretRef: "env:GORGIAS_KEY" },
    };
    expect((await c.validateConfigV1(doc([good]))).valid).toBe(true);
    for (const items of [
      [good, good],
      [{ ...good, kind: "mailchimp" }],
      [{ ...good, settings: { ...good.settings, account: "Bad Name" } }],
      [{ ...good, settings: { ...good.settings, extra: 1 } }],
      [{ ...good, credential_ref: "raw-secret" }],
      "nope",
    ]) {
      expect((await c.validateConfigV1(doc(items))).valid, JSON.stringify(items)).toBe(false);
    }
  });
});
