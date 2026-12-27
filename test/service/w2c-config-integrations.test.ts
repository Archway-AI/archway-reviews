import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "../../src/domain/actor.ts";
import {
  REVIEWS_CONFIG_SCHEMA_ID,
  REVIEWS_CONFIG_SCHEMA_VERSION,
} from "../../src/domain/config-v1.ts";
import { INTEGRATION_CREDENTIAL_PURPOSE } from "../../src/domain/ecosystem-integrations.ts";
import { decryptTenantText, derivedKeyring, encryptTenantText } from "../../src/domain/keyring.ts";
import { createReviewsConfigService } from "../../src/service/config-v1.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { upsertConnector } from "../../src/store/ecosystem-integrations.ts";
import { agent, createWorld, lead, type World } from "../support/world.ts";

const ZENDESK_TOKEN = "zendesk-test-credential-0001";
const ZENDESK_TOKEN_2 = "zendesk-test-credential-0002";

const zendesk = (ref: string | null, triggerOn = "low_rating_published") => ({
  kind: "zendesk",
  enabled: true,
  settings: { trigger_on: triggerOn, subdomain: "acme", api_user_email: "cx@acme.example" },
  credential_ref: ref === null ? null : { $secretRef: ref },
});
const klaviyo = (ref: string | null) => ({
  kind: "klaviyo",
  enabled: true,
  settings: { sync_profile_attributes: false },
  credential_ref: ref === null ? null : { $secretRef: ref },
});

const doc = (ecosystem_integrations: unknown[]) => ({
  schema: REVIEWS_CONFIG_SCHEMA_ID,
  schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
  resources: { ecosystem_integrations },
});

interface ConnectorRow {
  kind: string;
  credential_secret_ref: string | null;
  credential_enc: string | null;
  credential_key_id: string | null;
}

describe("Config-as-Code ecosystem_integrations apply", () => {
  let w: World;
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const secrets = new Map<string, string>();
  let tenantId: string;

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());
  beforeEach(async () => {
    secrets.clear();
    tenantId = (await w.tenant()).id;
  });

  const service = () =>
    createReviewsConfigService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      resolveSecret: (_tenantId, ref) => secrets.get(ref.$secretRef),
    });

  async function apply(
    raw: unknown,
    options: { prune?: boolean; authorizeDestructive?: boolean; actor?: Actor } = {},
  ) {
    const configV1 = service();
    const plan = await configV1.diffConfigV1(tenantId, raw, { prune: options.prune === true });
    const receipt = await configV1.applyConfigV1(tenantId, options.actor ?? lead, raw, {
      dryRun: false,
      prune: options.prune === true,
      authorizeDestructive: options.authorizeDestructive ?? options.prune === true,
      expectedRevision: plan.base_revision,
      planHash: plan.plan_hash,
    });
    return { plan, receipt };
  }

  async function rows(): Promise<ConnectorRow[]> {
    return withTenantTransaction(w.pool, tenantId, async (db) => {
      const result = await db.query<ConnectorRow>(
        `select kind, credential_secret_ref, credential_enc, credential_key_id
         from integration_connector where tenant_id = $1 order by kind`,
        [tenantId],
      );
      return result.rows;
    });
  }

  async function exported() {
    return (await service().exportConfigV1(tenantId, lead)).config.resources.ecosystem_integrations;
  }

  it("seals a resolved credential, exports only the pointer, and round-trips as a no-op", async () => {
    secrets.set("env:ZENDESK_API_TOKEN", ZENDESK_TOKEN);
    const { plan, receipt } = await apply(doc([zendesk("env:ZENDESK_API_TOKEN")]));
    expect(plan.risk.level).toBe("medium");
    expect(receipt.applied).toBe(true);

    const [row] = await rows();
    expect(row?.credential_secret_ref).toBe("env:ZENDESK_API_TOKEN");
    expect(row?.credential_enc).toBeTruthy();
    expect(row?.credential_enc).not.toContain(ZENDESK_TOKEN);
    expect(
      decryptTenantText(
        keyring,
        tenantId,
        INTEGRATION_CREDENTIAL_PURPOSE,
        row!.credential_key_id!,
        row!.credential_enc!,
      ),
    ).toBe(ZENDESK_TOKEN);

    const full = await service().exportConfigV1(tenantId, lead);
    expect(full.config.resources.ecosystem_integrations).toEqual([
      zendesk("env:ZENDESK_API_TOKEN"),
    ]);
    expect(JSON.stringify(full)).not.toContain(ZENDESK_TOKEN);
    expect(JSON.stringify(receipt)).not.toContain(ZENDESK_TOKEN);

    const again = await service().diffConfigV1(tenantId, full.config);
    expect(again.has_changes).toBe(false);
  });

  it("keeps the credential on a settings change, replaces on rotation and clears on null", async () => {
    secrets.set("env:ZENDESK_API_TOKEN", ZENDESK_TOKEN);
    await apply(doc([zendesk("env:ZENDESK_API_TOKEN")]));
    const sealed = (await rows())[0]!.credential_enc;
    secrets.clear();

    // keep: the pointer is unchanged and nothing resolves it.
    await apply(doc([zendesk("env:ZENDESK_API_TOKEN", "all_published")]));
    expect((await rows())[0]?.credential_enc).toBe(sealed);
    expect((await exported())[0]?.settings.trigger_on).toBe("all_published");

    // CREDENTIAL_REQUIRED_ON_CHANGE: a new pointer that does not resolve.
    await expect(apply(doc([zendesk("env:ZENDESK_API_TOKEN_2")]))).rejects.toMatchObject({
      status: 400,
      code: "CREDENTIAL_REQUIRED_ON_CHANGE",
    });
    expect((await rows())[0]).toMatchObject({
      credential_secret_ref: "env:ZENDESK_API_TOKEN",
      credential_enc: sealed,
    });

    // replace: the new pointer resolves.
    secrets.set("env:ZENDESK_API_TOKEN_2", ZENDESK_TOKEN_2);
    await apply(doc([zendesk("env:ZENDESK_API_TOKEN_2")]));
    const rotated = (await rows())[0]!;
    expect(rotated.credential_secret_ref).toBe("env:ZENDESK_API_TOKEN_2");
    expect(rotated.credential_enc).not.toBe(sealed);
    expect(
      decryptTenantText(
        keyring,
        tenantId,
        INTEGRATION_CREDENTIAL_PURPOSE,
        rotated.credential_key_id!,
        rotated.credential_enc!,
      ),
    ).toBe(ZENDESK_TOKEN_2);

    // clear
    await apply(doc([zendesk(null)]));
    expect((await rows())[0]).toMatchObject({
      credential_secret_ref: null,
      credential_enc: null,
      credential_key_id: null,
    });
    expect((await exported())[0]?.credential_ref).toBeNull();
  });

  it("stores only the pointer when nothing resolves it and no credential exists", async () => {
    await apply(doc([klaviyo("env:KLAVIYO_PRIVATE_API_KEY")]));
    expect(await rows()).toEqual([
      {
        kind: "klaviyo",
        credential_secret_ref: "env:KLAVIYO_PRIVATE_API_KEY",
        credential_enc: null,
        credential_key_id: null,
      },
    ]);
    expect((await exported())[0]?.credential_ref).toEqual({
      $secretRef: "env:KLAVIYO_PRIVATE_API_KEY",
    });
    // Still no credential, so a new pointer is just stored.
    await apply(doc([klaviyo("env:KLAVIYO_KEY_2")]));
    expect((await rows())[0]?.credential_secret_ref).toBe("env:KLAVIYO_KEY_2");
  });

  it("refuses a resolved credential that is not a single printable line, without echoing it", async () => {
    const bad = "two\nlines-of-credential";
    secrets.set("env:ZENDESK_API_TOKEN", bad);
    const error = await apply(doc([zendesk("env:ZENDESK_API_TOKEN")])).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 400, code: "INVALID_CREDENTIAL" });
    expect(JSON.stringify(error)).not.toContain("lines-of-credential");
    expect((error as Error).message).not.toContain("lines-of-credential");
    expect(await rows()).toEqual([]);
  });

  it("merges without prune and deletes unlisted connectors with prune", async () => {
    await apply(doc([klaviyo(null), zendesk(null)]));
    await apply(doc([klaviyo(null)]));
    expect((await exported()).map((e) => e.kind)).toEqual(["klaviyo", "zendesk"]);

    const { plan } = await apply(doc([klaviyo(null)]), { prune: true });
    expect(plan.risk.level).toBe("high");
    expect((await rows()).map((r) => r.kind)).toEqual(["klaviyo"]);
  });

  it("exports a Studio-set credential as custody:integrations/<kind> and keeps it on apply", async () => {
    const sealed = encryptTenantText(keyring, tenantId, INTEGRATION_CREDENTIAL_PURPOSE, "studio");
    await withTenantTransaction(w.pool, tenantId, (db) =>
      upsertConnector(
        db,
        tenantId,
        {
          kind: "gorgias",
          enabled: true,
          settings: { triggerOn: "new_question", account: "acme", apiUserEmail: "cx@acme.example" },
          credential: { action: "replace", sealed, secretRef: null },
        },
        w.clock.now(),
      ),
    );
    const before = await service().exportConfigV1(tenantId, lead);
    const gorgias = before.config.resources.ecosystem_integrations[0]!;
    expect(gorgias).toEqual({
      kind: "gorgias",
      enabled: true,
      settings: { trigger_on: "new_question", account: "acme", api_user_email: "cx@acme.example" },
      credential_ref: { $secretRef: "custody:integrations/gorgias" },
    });
    expect((await service().diffConfigV1(tenantId, before.config)).has_changes).toBe(false);

    await apply(doc([{ ...gorgias, enabled: false }]));
    expect((await rows())[0]).toMatchObject({
      credential_secret_ref: null,
      credential_enc: sealed.ciphertext,
    });
    expect((await exported())[0]).toMatchObject({
      enabled: false,
      credential_ref: { $secretRef: "custody:integrations/gorgias" },
    });
  });

  it("validates and applies a loyalty_points incentive program", async () => {
    const points = {
      schema: REVIEWS_CONFIG_SCHEMA_ID,
      schema_version: REVIEWS_CONFIG_SCHEMA_VERSION,
      resources: {
        incentive_program: { enabled: true, reward_type: "loyalty_points", reward_value: 50_000 },
      },
    };
    expect(service().validateConfigV1(points).issues).toEqual([]);
    const { plan, receipt } = await apply(points);
    expect(plan.risk.reasons).toContain(
      "incentive_program awards a large loyalty_points reward (50000 points)",
    );
    expect(receipt.applied).toBe(true);
    const exportedProgram = (await service().exportConfigV1(tenantId, lead)).config.resources
      .incentive_program;
    expect(exportedProgram).toMatchObject({
      enabled: true,
      reward_type: "loyalty_points",
      reward_value: 50_000,
      currency_code: null,
      min_order_cents: null,
    });
  });

  it("is person-only: machine callers get it redacted and cannot diff or apply it", async () => {
    await apply(doc([klaviyo(null)]));
    const forAgent = await service().exportConfigV1(tenantId, agent);
    expect(forAgent.redacted_sections).toContain("ecosystem_integrations");
    expect(forAgent.config.resources.ecosystem_integrations).toEqual([]);

    const proposal = doc([klaviyo(null)]);
    await expect(
      service().diffConfigV1(tenantId, proposal, { actor: agent }),
    ).rejects.toMatchObject({ status: 403, code: "ACTOR_NOT_ALLOWED" });
    await expect(service().applyConfigV1(tenantId, agent, proposal)).rejects.toMatchObject({
      status: 403,
      code: "ACTOR_NOT_ALLOWED",
    });
  });
});
