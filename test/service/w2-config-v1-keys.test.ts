import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const doc = (resources: Record<string, unknown>) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources,
});

const PUBLISH_POLICY = {
  checks: { profanity: true, personal_info: true, spam_links: true, duplicate: true },
  auto_publish_clean: false,
  auto_publish_verified_only: true,
  auto_publish_clean_media: true,
  custom_profanity_words: ["blorp", "zork"],
  decision_sla_hours: 48,
  deadline_days: 14,
};

const SMS = {
  enabled: false,
  provider: "capture",
  sender_number: null,
  quiet_hours_start: "21:00",
  quiet_hours_end: "09:00",
  time_zone: "UTC",
  message_template: "{{storeName}}: how was your order? Share your honest review: {{link}}",
  sms_delay_hours_after_email: 6,
};

const ZENDESK = {
  kind: "zendesk",
  enabled: true,
  settings: {
    trigger_on: "low_rating_published",
    triggers: ["new_question"],
    low_rating_max: 3,
    subdomain: "acme",
    api_user_email: "cx@acme.example",
  },
  credential_ref: { $secretRef: "env:ZENDESK_API_TOKEN" },
};

const SMILE = {
  kind: "loyalty",
  enabled: true,
  settings: { provider: "smile" },
  credential_ref: { $secretRef: "env:SMILE_NATIVE" },
};

describe("W2 config v1 keys round-trip through export and apply", () => {
  let w: World;
  let tenantId: string;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1");
  const secrets = new Map([
    ["env:ZENDESK_API_TOKEN", "zendesk-test-credential-0001"],
    ["env:SMILE_NATIVE", 'archway-native:v1:{"apiKey":"smile-test-key"}'],
    ["env:SMILE_WEBHOOK", "fixture"],
  ]);
  const service = () =>
    createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      resolveSecret: (_tenantId, ref) => secrets.get(ref.$secretRef),
    });

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  beforeEach(async () => {
    tenantId = (await w.tenant()).id;
  });

  async function apply(raw: unknown) {
    const configV1 = service();
    const plan = await configV1.diffConfigV1(tenantId, raw);
    const receipt = await configV1.applyConfigV1(tenantId, lead, raw, {
      dryRun: false,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
      authorizeDestructive: true,
    });
    expect(receipt.applied || !plan.has_changes).toBe(true);
    return plan;
  }

  const exported = async () => (await service().exportConfigV1(tenantId, lead)).config;

  it("stores every new key, exports it as applied, and a re-apply of the export is a no-op", async () => {
    const base = await exported();
    const plan = await apply(
      doc({
        publish_policy: PUBLISH_POLICY,
        request_policy: { ...base.resources.request_policy, sms: SMS },
        ecosystem_integrations: [ZENDESK, SMILE],
      }),
    );
    expect(plan.has_changes).toBe(true);
    expect(plan.risk.reasons).toContain(
      "publish_policy widens auto-publishing from no buyer to verified buyers (clean reviews skip the human queue)",
    );

    const first = await exported();
    expect(first.resources.publish_policy).toEqual(PUBLISH_POLICY);
    expect(first.resources.request_policy.sms).toEqual(SMS);
    expect(first.resources.ecosystem_integrations).toEqual([
      ZENDESK,
      { ...SMILE, settings: { provider: "smile", endpoint_url: null } },
    ]);

    const again = await service().diffConfigV1(tenantId, first);
    expect(again.in_sync).toBe(true);
    expect(again.has_changes).toBe(false);
    await apply(first);
    expect(await exported()).toEqual(first);
  });

  it.each([
    ["a webhook secret with no endpoint", "env:SMILE_WEBHOOK", "endpoint_missing"],
    ["no credential it can resolve", "env:SMILE_UNSET", "credential_missing"],
  ])(
    "refuses an enabled Smile connector holding %s, and stores nothing (R42-P1-02)",
    async (_label, secretRef, reason) => {
      const configV1 = service();
      const raw = doc({
        ecosystem_integrations: [{ ...SMILE, credential_ref: { $secretRef: secretRef } }],
      });
      const plan = await configV1.diffConfigV1(tenantId, raw);
      await expect(
        configV1.applyConfigV1(tenantId, lead, raw, {
          dryRun: false,
          expectedRevision: plan.base_revision,
          planHash: plan.plan_hash,
        }),
      ).rejects.toMatchObject({
        code: "LOYALTY_CONNECTOR_NOT_READY",
        status: 400,
        detail: { kind: "loyalty", reason },
      });
      expect((await exported()).resources.ecosystem_integrations).toEqual([]);
    },
  );

  it("clears custom words and switches the new flags off", async () => {
    await apply(doc({ publish_policy: PUBLISH_POLICY }));
    const plan = await apply(
      doc({
        publish_policy: {
          auto_publish_verified_only: false,
          auto_publish_clean_media: false,
          custom_profanity_words: [],
        },
      }),
    );
    expect(plan.risk.reasons).toContain(
      "publish_policy removes custom_profanity_words from screening",
    );
    expect((await exported()).resources.publish_policy).toEqual({
      ...PUBLISH_POLICY,
      auto_publish_verified_only: false,
      auto_publish_clean_media: false,
      custom_profanity_words: [],
    });
  });

  it.each([
    ["auto_publish_verified_only", { publish_policy: { auto_publish_verified_only: "yes" } }],
    ["auto_publish_clean_media", { publish_policy: { auto_publish_clean_media: 1 } }],
    ["custom_profanity_words blank", { publish_policy: { custom_profanity_words: [" "] } }],
    [
      "custom_profanity_words too many",
      {
        publish_policy: { custom_profanity_words: Array.from({ length: 201 }, (_, i) => `w${i}`) },
      },
    ],
    [
      "sms_delay_hours_after_email above the cap",
      { request_policy: { sms: { sms_delay_hours_after_email: 169 } } },
    ],
    [
      "sms_delay_hours_after_email not whole",
      { request_policy: { sms: { sms_delay_hours_after_email: 1.5 } } },
    ],
    [
      "low_rating_max out of range",
      {
        ecosystem_integrations: [
          { ...ZENDESK, settings: { ...ZENDESK.settings, low_rating_max: 4 } },
        ],
      },
    ],
    [
      "empty triggers",
      { ecosystem_integrations: [{ ...ZENDESK, settings: { ...ZENDESK.settings, triggers: [] } }] },
    ],
    [
      "endpoint_url left out for a provider without a native API",
      { ecosystem_integrations: [{ ...SMILE, settings: { provider: "custom" } }] },
    ],
  ])("refuses %s and leaves the stored config alone", async (_label, resources) => {
    const before = await exported();
    const checked = service().validateConfigV1(doc(resources));
    expect(checked.valid).toBe(false);
    await expect(service().diffConfigV1(tenantId, doc(resources))).rejects.toThrow();
    expect(await exported()).toEqual(before);
  });
});
