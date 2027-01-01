import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createReviewsAppHandler } from "../../src/api/app.ts";
import { ensureManagedShopifyTenant } from "../../src/api/host-oauth.ts";
import { signShopifySessionToken } from "../../src/domain/shopify-session-token.ts";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { resolveInstalledShopifyTenant } from "../../src/store/checkout-cro.ts";
import { withTenantTransaction } from "../../src/store/db.ts";
import { createWorld, type World } from "../support/world.ts";

describe("ensureManagedShopifyTenant (Managed Installs first-visit provisioning)", () => {
  let world: World;

  beforeAll(async () => {
    world = await createWorld();
  });

  afterAll(async () => {
    await world.close();
  });

  it("provisions a new Shopify tenant idempotently across concurrent first visits", async () => {
    const shop = "fieldwork-first-visit.myshopify.com";
    expect(await resolveInstalledShopifyTenant(world.pool, shop)).toBeNull();

    const results = await Promise.all([
      ensureManagedShopifyTenant(world.pool, shop, world.clock.now()),
      ensureManagedShopifyTenant(world.pool, shop.toUpperCase(), world.clock.now()),
      ensureManagedShopifyTenant(world.pool, shop, world.clock.now()),
    ]);

    const first = results[0];
    expect(first).toBeTruthy();
    expect(results).toEqual([first, first, first]);
    expect(await resolveInstalledShopifyTenant(world.pool, shop)).toBe(first);

    const setup = await world.pool.query<{ host: string; shop_key: string; public_key: string }>(
      "select host, shop_key, public_key from tenant where id = $1",
      [first],
    );
    expect(setup.rows[0]?.host).toBe("shopify");
    expect(setup.rows[0]?.shop_key).toBe(shop);
    expect(setup.rows[0]?.public_key).toMatch(/^pk_/);

    await withTenantTransaction(world.pool, first!, async (db) => {
      const policies = await db.query<{ count: string }>(
        "select count(*)::text as count from publish_policy where tenant_id = $1",
        [first],
      );
      const reqPolicies = await db.query<{ count: string }>(
        "select count(*)::text as count from request_policy where tenant_id = $1",
        [first],
      );
      const profiles = await db.query<{ count: string }>(
        "select count(*)::text as count from tenant_profile_revision where tenant_id = $1",
        [first],
      );
      const install = await db.query<{ install_state: string; shop_domain: string }>(
        "select install_state, shop_domain from host_install where tenant_id = $1",
        [first],
      );
      expect(policies.rows[0]?.count).toBe("1");
      expect(reqPolicies.rows[0]?.count).toBe("1");
      expect(profiles.rows[0]?.count).toBe("1");
      expect(install.rows[0]).toEqual({ install_state: "installed", shop_domain: shop });
    });
  });

  it("refuses invalid or non-Shopify domains without writing to the database", async () => {
    expect(await ensureManagedShopifyTenant(world.pool, "", world.clock.now())).toBeNull();
    expect(
      await ensureManagedShopifyTenant(world.pool, "evil.example.com", world.clock.now()),
    ).toBeNull();
  });

  it("reactivates an uninstalled non-redacted shop and fails closed for redacted shops", async () => {
    const reinstallShop = "fieldwork-reinstall.myshopify.com";
    const tenantId = await ensureManagedShopifyTenant(world.pool, reinstallShop, world.clock.now());
    expect(tenantId).toBeTruthy();

    await withTenantTransaction(world.pool, tenantId!, async (db) => {
      await db.query("update tenant set uninstalled_at = $2 where id = $1", [
        tenantId,
        world.clock.now(),
      ]);
      await db.query(
        "update host_install set install_state = 'uninstalled', uninstalled_at = $2 where tenant_id = $1",
        [tenantId, world.clock.now()],
      );
    });
    expect(await resolveInstalledShopifyTenant(world.pool, reinstallShop)).toBeNull();

    const reactivated = await ensureManagedShopifyTenant(
      world.pool,
      reinstallShop,
      world.clock.now(),
    );
    expect(reactivated).toBe(tenantId);
    expect(await resolveInstalledShopifyTenant(world.pool, reinstallShop)).toBe(tenantId);

    const redactedShop = "fieldwork-redacted.myshopify.com";
    const redactedId = await ensureManagedShopifyTenant(
      world.pool,
      redactedShop,
      world.clock.now(),
    );
    expect(redactedId).toBeTruthy();

    await withTenantTransaction(world.pool, redactedId!, async (db) => {
      await db.query(
        "update tenant set uninstalled_at = $2, redact_requested_at = $2 where id = $1",
        [redactedId, world.clock.now()],
      );
      await db.query(
        "update host_install set install_state = 'uninstalled', uninstalled_at = $2 where tenant_id = $1",
        [redactedId, world.clock.now()],
      );
    });

    expect(
      await ensureManagedShopifyTenant(world.pool, redactedShop, world.clock.now()),
    ).toBeNull();
    expect(await resolveInstalledShopifyTenant(world.pool, redactedShop)).toBeNull();
  });

  it("auto-provisions on first verified Shopify Admin JWT through composeReviewsApp", async () => {
    const shop = "fieldwork-compose-auto.myshopify.com";
    const clientSecret = "shopify-client-secret-0123456789abcdef";
    const config = parseRuntimeConfig({
      DATABASE_URL: "postgresql://localhost/reviews",
      APP_BASE_URL: "https://reviews.example.org",
      KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
      KEYRING_PRIMARY_KEY_ID: "primary",
      CHECKOUT_SIGNING_SECRET: randomSecret(),
      SENDER_HMAC_SECRET: randomSecret(),
      SHOPIFY_CLIENT_ID: "shopify-client-id",
      SHOPIFY_CLIENT_SECRET: clientSecret,
      SHOPIFY_ADMIN_SESSION_AUTH_ENABLED: "true",
      SHOPIFY_ADMIN_SESSION_ROLE: "lead",
    });
    const deps = composeReviewsApp(world.pool, config, world.clock);
    const nowSec = Math.floor(world.clock.now().getTime() / 1000);
    const token = signShopifySessionToken(
      {
        iss: `https://${shop}/admin`,
        dest: `https://${shop}`,
        aud: "shopify-client-id",
        sub: "99",
        iat: nowSec,
        nbf: nowSec,
        exp: nowSec + 60,
      },
      clientSecret,
    );

    const history = async (role: "lead" | "moderator", suffix = "") => {
      const app = createReviewsAppHandler(
        composeReviewsApp(
          world.pool,
          {
            ...config,
            shopifyAdminSession: { role, leadUserIds: [] },
          },
          world.clock,
        ),
      );
      return app(
        new Request("https://reviews.example.org/v1/admin/shop-app/intake" + suffix, {
          headers: { authorization: `Bearer ${token}` },
        }),
      );
    };
    for (const role of ["lead", "moderator"] as const) {
      expect((await history(role)).status).toBe(401);
      expect(
        (await world.pool.query("select id from tenant where shop_key=$1", [shop])).rows,
      ).toHaveLength(0);
    }
    const auth = await deps.authenticateAdmin.detailed(
      new Request("https://reviews.example.org/v1/admin/setup", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(auth.ok).toBe(true);
    if (auth.ok) {
      expect(auth.context.actor).toEqual({ kind: "person", id: "shopify:99", role: "lead" });
      const tenant = auth.context.tenantId;
      expect(await resolveInstalledShopifyTenant(world.pool, shop)).toBe(tenant);
      expect((await history("moderator")).status).toBe(403);
      expect(await (await history("lead")).json()).toStrictEqual({ batches: [] });
      await world.pool.query(
        "update host_install set install_state='uninstalled', uninstalled_at=$2 where tenant_id=$1",
        [tenant, world.clock.now()],
      );
      await world.pool.query("update tenant set uninstalled_at=$2 where id=$1", [
        tenant,
        world.clock.now(),
      ]);
      for (const role of ["lead", "moderator"] as const) {
        for (const suffix of ["", "/", "?limit=1"]) {
          expect((await history(role, suffix)).status).toBe(401);
        }
      }
      expect(await resolveInstalledShopifyTenant(world.pool, shop)).toBeNull();
      expect(
        (await world.pool.query("select uninstalled_at from tenant where id=$1", [tenant])).rows,
      ).toEqual([{ uninstalled_at: world.clock.now() }]);
      expect(
        (
          await world.pool.query("select install_state from host_install where tenant_id=$1", [
            tenant,
          ])
        ).rows,
      ).toEqual([{ install_state: "uninstalled" }]);
    }
  });
});
