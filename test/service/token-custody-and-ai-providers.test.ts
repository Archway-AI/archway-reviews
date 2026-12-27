import {
  Secret,
  parseDeployment,
  type ExpiringToken,
  type GrantRef,
  type NonExpiringToken,
  type ShopDomain,
  type ShopId,
  type TenantKey,
} from "@archwayai/host-kit";
import pg from "pg";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import type { SummaryReview } from "../../src/domain/qa-and-ai.ts";
import {
  AiProviderError,
  createAiProviders,
  createAnthropicAiProviders,
  createOpenAiAiProviders,
  type AiProviderErrorCode,
  type AiProviders,
} from "../../src/service/ai-providers.ts";
import { createPostgresTokenCustody } from "../../src/store/token-custody.ts";
import { createTestDb, type TestDb } from "../support/db.ts";

const SHOPIFY = (() => {
  const d = parseDeployment("shopify", "shopify");
  if (!d.ok) throw new Error("deployment");
  return d.value;
})();

const tenant = (shopId: string): TenantKey => ({
  kind: "shop",
  host: "shopify",
  deployment: SHOPIFY,
  shopId: shopId as ShopId,
});

const grantFor = (shopId: string, app = "reviews"): GrantRef => ({ tenant: tenant(shopId), app });

const nonExpiring = (access: string, grantId = "grant-1"): NonExpiringToken => ({
  mode: "non-expiring",
  shop: "custody-shop.myshopify.com" as ShopDomain,
  host: "shopify",
  deployment: SHOPIFY,
  accessToken: new Secret(access),
  scopes: ["read_products", "write_products"],
  obtainedAt: new Date("2026-12-01T00:00:00.000Z"),
  grantId,
});

const expiring = (access: string, refresh: string, grantId = "grant-1"): ExpiringToken => ({
  mode: "expiring",
  shop: "custody-shop.myshopify.com" as ShopDomain,
  host: "shopify",
  deployment: SHOPIFY,
  accessToken: new Secret(access),
  scopes: ["read_orders"],
  obtainedAt: new Date("2026-12-01T00:00:00.000Z"),
  grantId,
  expiresAt: new Date("2026-12-01T01:00:00.000Z"),
  refreshToken: new Secret(refresh),
  refreshTokenExpiresAt: new Date("2027-03-01T00:00:00.000Z"),
});

const clock = { now: () => new Date("2026-12-17T00:00:00.000Z") };
const masterK1 = new Uint8Array(32).fill(11);
const masterK2 = new Uint8Array(32).fill(22);

describe("createPostgresTokenCustody", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.drop();
  });

  const custodyWith = (keyring = derivedKeyring({ k1: masterK1 }, "k1")) =>
    createPostgresTokenCustody({ pool: db.pool, keyring, clock });

  it("round-trips a non-expiring token and stores only ciphertext", async () => {
    const custody = custodyWith();
    const grant = grantFor("1001");
    expect(await custody.put(grant, nonExpiring("shpat_plain_access_1001"))).toBe(true);

    const got = await custody.get(grant);
    expect(got?.mode).toBe("non-expiring");
    expect(got?.accessToken).toBeInstanceOf(Secret);
    expect(got?.accessToken.reveal()).toBe("shpat_plain_access_1001");
    expect(got?.scopes).toEqual(["read_products", "write_products"]);
    expect(got?.grantId).toBe("grant-1");
    expect(got?.shop).toBe("custody-shop.myshopify.com");
    expect(got?.deployment).toBe("shopify");
    expect(got?.obtainedAt.toISOString()).toBe("2026-12-01T00:00:00.000Z");

    const { rows } = await db.pool.query("select * from host_token_custody where tenant_key = $1", [
      "shop:shopify:shopify:1001",
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.access_token_ciphertext).toBeInstanceOf(Buffer);
    expect(row.access_token_ciphertext.toString("utf8")).not.toContain("shpat_plain_access_1001");
    expect(JSON.stringify(row)).not.toContain("shpat_plain_access_1001");
    expect(row.access_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.refresh_token_ciphertext).toBeNull();
  });

  it("round-trips an expiring token with its refresh token", async () => {
    const custody = custodyWith();
    const grant = grantFor("1002");
    expect(await custody.put(grant, expiring("acc_1002", "ref_1002"))).toBe(true);
    const got = await custody.get(grant);
    expect(got?.mode).toBe("expiring");
    if (got?.mode !== "expiring") throw new Error("expected expiring");
    expect(got.accessToken.reveal()).toBe("acc_1002");
    expect(got.refreshToken.reveal()).toBe("ref_1002");
    expect(got.expiresAt.toISOString()).toBe("2026-12-01T01:00:00.000Z");
    expect(got.refreshTokenExpiresAt.toISOString()).toBe("2027-03-01T00:00:00.000Z");
    expect(JSON.stringify(got)).not.toContain("ref_1002");

    const { rows } = await db.pool.query(
      "select refresh_token_ciphertext from host_token_custody where tenant_key = $1",
      ["shop:shopify:shopify:1002"],
    );
    expect(rows[0].refresh_token_ciphertext.toString("utf8")).not.toContain("ref_1002");
    expect(await custody.get(grantFor("9999"))).toBeUndefined();
    expect(await custody.get(grantFor("1002", "other-app"))).toBeUndefined();
  });

  it("upserts without expect, keeping created_at", async () => {
    const custody = custodyWith();
    const grant = grantFor("1003");
    await custody.put(grant, nonExpiring("first"));
    await custody.put(grant, expiring("second", "second-refresh", "grant-2"));
    const got = await custody.get(grant);
    expect(got?.accessToken.reveal()).toBe("second");
    expect(got?.grantId).toBe("grant-2");
  });

  it("put(expect: 'none') inserts once, even when two race", async () => {
    const custody = custodyWith();
    const grant = grantFor("1004");
    const results = await Promise.all([
      custody.put(grant, nonExpiring("racer-a"), "none"),
      custody.put(grant, nonExpiring("racer-b"), "none"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await custody.put(grant, nonExpiring("late"), "none")).toBe(false);
    const winner = results[0] ? "racer-a" : "racer-b";
    expect((await custody.get(grant))?.accessToken.reveal()).toBe(winner);
  });

  it("put(expect: record) swaps only while custody still holds that access token", async () => {
    const custody = custodyWith();
    const grant = grantFor("1005");
    const v1 = expiring("acc-v1", "ref-v1");
    await custody.put(grant, v1, "none");
    const v2 = expiring("acc-v2", "ref-v2");
    expect(await custody.put(grant, v2, v1)).toBe(true);

    expect(await custody.put(grant, expiring("acc-stale", "ref-stale"), v1)).toBe(false);
    const held = await custody.get(grant);
    expect(held?.accessToken.reveal()).toBe("acc-v2");

    expect(await custody.put(grant, expiring("acc-v3", "ref-v3"), held)).toBe(true);
    expect((await custody.get(grant))?.accessToken.reveal()).toBe("acc-v3");
    expect(await custody.put(grantFor("1005-missing"), v1, v1)).toBe(false);
  });

  it("delete with an old grantId never removes a reinstall's grant", async () => {
    const custody = custodyWith();
    const grant = grantFor("1006");
    await custody.put(grant, nonExpiring("old", "grant-old"));
    await custody.put(grant, nonExpiring("reinstalled", "grant-new"));
    expect(await custody.delete(grant, { grantId: "grant-old" })).toBe(false);
    expect((await custody.get(grant))?.accessToken.reveal()).toBe("reinstalled");
    expect(await custody.delete(grant, { grantId: "grant-new" })).toBe(true);
    expect(await custody.get(grant)).toBeUndefined();
    expect(await custody.delete(grant)).toBe(false);

    await custody.put(grant, nonExpiring("again"));
    expect(await custody.delete(grant)).toBe(true);
    expect(await custody.get(grant)).toBeUndefined();
  });

  it("decrypts and swaps tokens written under k1 after the primary rotates to k2", async () => {
    const grant = grantFor("1007");
    const before = custodyWith(derivedKeyring({ k1: masterK1 }, "k1"));
    const v1 = expiring("acc-k1", "ref-k1");
    await before.put(grant, v1);

    const after = custodyWith(derivedKeyring({ k1: masterK1, k2: masterK2 }, "k2"));
    const got = await after.get(grant);
    if (got?.mode !== "expiring") throw new Error("expected expiring");
    expect(got.accessToken.reveal()).toBe("acc-k1");
    expect(got.refreshToken.reveal()).toBe("ref-k1");

    expect(await after.put(grant, expiring("acc-k2", "ref-k2"), got)).toBe(true);
    const { rows } = await db.pool.query(
      "select key_id from host_token_custody where tenant_key = $1",
      ["shop:shopify:shopify:1007"],
    );
    expect(rows[0].key_id).toBe("k2");
    expect((await after.get(grant))?.accessToken.reveal()).toBe("acc-k2");

    await expect(before.get(grant)).rejects.toThrow();
  });

  it("fails closed on tampered ciphertext, auth tag or transplanted AAD", async () => {
    const custody = custodyWith();
    const key = "shop:shopify:shopify:1008";
    const grant = grantFor("1008");
    await custody.put(grant, expiring("acc-1008", "ref-1008"));

    const flip = (col: string) =>
      db.pool.query(
        `update host_token_custody set ${col} = set_byte(${col}, 0, get_byte(${col}, 0) # 1) where tenant_key = $1`,
        [key],
      );

    await flip("access_token_ciphertext");
    await expect(custody.get(grant)).rejects.toThrow(/decrypt_failed/);
    await flip("access_token_ciphertext");
    expect((await custody.get(grant))?.accessToken.reveal()).toBe("acc-1008");

    await flip("access_token_tag");
    await expect(custody.get(grant)).rejects.toThrow(/decrypt_failed/);
    await flip("access_token_tag");

    await flip("refresh_token_ciphertext");
    await expect(custody.get(grant)).rejects.toThrow(/decrypt_failed/);
    await flip("refresh_token_ciphertext");

    await db.pool.query("update host_token_custody set grant_id = 'forged' where tenant_key = $1", [
      key,
    ]);
    await expect(custody.get(grant)).rejects.toThrow(/decrypt_failed/);
    await db.pool.query(
      "update host_token_custody set grant_id = 'grant-1' where tenant_key = $1",
      [key],
    );

    await db.pool.query(
      `update host_token_custody set
         access_token_ciphertext = refresh_token_ciphertext, access_token_iv = refresh_token_iv,
         access_token_tag = refresh_token_tag,
         refresh_token_ciphertext = access_token_ciphertext, refresh_token_iv = access_token_iv,
         refresh_token_tag = access_token_tag
       where tenant_key = $1`,
      [key],
    );
    await expect(custody.get(grant)).rejects.toThrow(/decrypt_failed/);

    const other = grantFor("1009");
    await custody.put(other, nonExpiring("acc-1009"));
    await db.pool.query(
      `update host_token_custody t set
         access_token_ciphertext = s.access_token_ciphertext, access_token_iv = s.access_token_iv,
         access_token_tag = s.access_token_tag, grant_id = s.grant_id
       from host_token_custody s
       where t.tenant_key = $1 and s.tenant_key = $2`,
      [key, "shop:shopify:shopify:1009"],
    );
    const failure = await custody.get(grant).catch((e: unknown) => e);
    expect(String(failure)).toMatch(/decrypt_failed/);
    expect(String(failure)).not.toMatch(/acc-10/);
  });

  it("refuses a record whose host/deployment differ from the grant, and invalid app names", async () => {
    const custody = custodyWith();
    const commerce = parseDeployment("commerce", "shop.example.com");
    if (!commerce.ok) throw new Error("deployment");
    await expect(
      custody.put(grantFor("1010"), {
        ...nonExpiring("x"),
        host: "commerce",
        deployment: commerce.value,
      }),
    ).rejects.toThrow(/grant_host_mismatch/);
    await expect(custody.put(grantFor("1010", "Bad|App"), nonExpiring("x"))).rejects.toThrow(
      /invalid_app/,
    );
  });

  it("enforces the schema's mode check constraint", async () => {
    await expect(
      db.pool.query(
        `insert into host_token_custody (tenant_key, app, shop_domain, host, deployment, mode, grant_id,
           scopes, obtained_at, access_token_hash, key_id, access_token_ciphertext, access_token_iv,
           access_token_tag, created_at, updated_at)
         values ('shop:shopify:shopify:2001', 'reviews', 's.myshopify.com', 'shopify', 'shopify',
           'expiring', 'g', '{}', now(), repeat('a', 64), 'k1', '\\x00', decode(repeat('00', 12), 'hex'),
           decode(repeat('00', 16), 'hex'), now(), now())`,
      ),
    ).rejects.toMatchObject({ constraint: "host_token_custody_mode_fields" });
  });

  it("is FORCE RLS, invisible to NOBYPASSRLS reviews_app without the grant GUC, and works with it", async () => {
    const role = "reviews_app";
    const admin = await db.pool.connect();
    try {
      await admin.query(`
        do $$
        begin
          if not exists (select 1 from pg_roles where rolname = '${role}') then
            create role ${role} nosuperuser nocreatedb nocreaterole nobypassrls;
          end if;
        exception when duplicate_object then null;
        end $$;
      `);
      await admin.query(`grant usage on schema public to ${role}`);
      await admin.query(
        `grant select, insert, update, delete on public.host_token_custody to ${role}`,
      );
      const { rows: roleRows } = await admin.query(
        "select rolbypassrls, rolsuper from pg_roles where rolname = $1",
        [role],
      );
      expect(roleRows[0]).toEqual({ rolbypassrls: false, rolsuper: false });

      const { rows: rls } = await admin.query(
        `select relrowsecurity, relforcerowsecurity from pg_class
          where relnamespace = 'public'::regnamespace and relname = 'host_token_custody'`,
      );
      expect(rls[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

      const { rows: unforced } = await admin.query(
        `select relname from pg_class
          where relnamespace = 'public'::regnamespace and relkind = 'r'
            and relname like 'host_token%' and not relforcerowsecurity`,
      );
      expect(unforced).toEqual([]);
    } finally {
      admin.release();
    }

    const superCustody = custodyWith();
    await superCustody.put(grantFor("3001"), nonExpiring("acc-3001"));
    await superCustody.put(grantFor("3002"), nonExpiring("acc-3002"));

    const restricted = new pg.Pool({
      connectionString: db.pool.options.connectionString,
      options: `-c role=${role}`,
      max: 2,
    });
    try {
      const { rows: none } = await restricted.query(
        "select count(*)::int as n from public.host_token_custody",
      );
      expect(none[0].n).toBe(0);

      const client = await restricted.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('app.token_custody_grant', $1, true)", [
          "shop:shopify:shopify:3001|reviews",
        ]);
        const { rows: one } = await client.query(
          "select tenant_key from public.host_token_custody",
        );
        expect(one).toEqual([{ tenant_key: "shop:shopify:shopify:3001" }]);
        await client.query("savepoint s");
        await expect(
          client.query(
            "update public.host_token_custody set tenant_key = 'shop:shopify:shopify:3999'",
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("rollback to savepoint s");
        await client.query("commit");
        const { rows: after } = await client.query(
          "select count(*)::int as n from public.host_token_custody",
        );
        expect(after[0].n).toBe(0);
      } finally {
        client.release();
      }

      const appCustody = createPostgresTokenCustody({
        pool: restricted,
        keyring: derivedKeyring({ k1: masterK1 }, "k1"),
        clock,
      });
      expect((await appCustody.get(grantFor("3001")))?.accessToken.reveal()).toBe("acc-3001");
      const v1 = expiring("acc-3003", "ref-3003");
      expect(await appCustody.put(grantFor("3003"), v1, "none")).toBe(true);
      expect(await appCustody.put(grantFor("3003"), expiring("acc-3003b", "r"), v1)).toBe(true);
      expect(await appCustody.put(grantFor("3003"), nonExpiring("plain"))).toBe(true);
      expect(await appCustody.delete(grantFor("3003"), { grantId: "grant-1" })).toBe(true);
    } finally {
      await restricted.end();
    }
  });
});

const API_KEY = "sk-test-SECRET-KEY-do-not-leak-123456";

interface Captured {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (c: Captured) => Response | Promise<Response>) {
  const calls: Captured[] = [];
  const impl: typeof fetch = async (input, init) => {
    const c = { url: String(input), init: init ?? {} };
    calls.push(c);
    return respond(c);
  };
  return { impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const reviews = [
  { id: "r1", revision: 1, rating: 5, title: "Great", body: "Fits well and looks great." },
  { id: "r2", revision: 1, rating: 4, title: "Good", body: "Nice fabric." },
  { id: "r3", revision: 1, rating: 2, title: "Shrank", body: "Shrank after one wash." },
] satisfies [SummaryReview, SummaryReview, SummaryReview];

const goodSummary = {
  summaryText: "Buyers praise the fit and fabric, though some report shrinkage after washing.",
  positiveThemes: ["Comfortable fit", "Quality fabric"],
  criticalThemes: ["Shrinks after washing"],
};

const anthropicBody = (text: string, extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5-5",
  content: [{ type: "text", text }],
  stop_reason: "end_turn",
  ...extra,
});

const openAiBody = (content: string, extra: Record<string, unknown> = {}) => ({
  id: "chatcmpl-1",
  model: "gpt-test",
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop", ...extra }],
});

function expectProviderError(error: unknown, code: AiProviderErrorCode, context?: string) {
  assert.instanceOf(error, AiProviderError, context);
  expect(error.code).toBe(code);
  const shown = `${String(error)} ${error.stack ?? ""} ${JSON.stringify(error)}`;
  expect(shown).not.toContain(API_KEY);
}

async function expectSafeFailure(promise: Promise<unknown>, code: AiProviderErrorCode) {
  const error = await promise.then(
    () => {
      throw new Error("expected failure");
    },
    (e: unknown) => e,
  );
  expectProviderError(error, code);
}

describe("createAnthropicAiProviders", () => {
  it("summarizes with the right request shape and extracts strict JSON", async () => {
    const { impl, calls } = fakeFetch(() =>
      json(anthropicBody("```json\n" + JSON.stringify(goodSummary) + "\n```")),
    );
    const p = createAnthropicAiProviders({
      apiKey: API_KEY,
      model: "claude-sonnet-5-5",
      fetchImpl: impl,
    });
    const out = await p.summarizeProvider(reviews);
    expect(out).toEqual({ ...goodSummary, modelId: "claude-sonnet-5-5" });

    expect(calls).toHaveLength(1);
    const call = calls[0] as Captured;
    expect(call.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call.init.method).toBe("POST");
    expect(call.init.redirect).toBe("error");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    const headers = call.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(API_KEY);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["content-type"]).toBe("application/json");
    const body = JSON.parse(String(call.init.body));
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.system).not.toMatch(/verified[- ]buyer/i);
    expect(body.system).toMatch(/neutral/i);
    expect(body.system).toMatch(/critical/i);
    expect(body.system).toMatch(/465/);
    const user = JSON.parse(body.messages[0].content);
    expect(user.ratingDistribution).toEqual({ total: 3, critical: 1, positive: 2 });
    expect(user.reviews[2]).toEqual({ rating: 2, title: "Shrank", body: "Shrank after one wash." });
    expect(JSON.stringify(user)).not.toContain("r1");
  });

  it("drafts an FTC-safe reply", async () => {
    const { impl, calls } = fakeFetch(() =>
      json(anthropicBody(JSON.stringify({ draftBody: "Thanks for the honest feedback." }))),
    );
    const p = createAnthropicAiProviders({ apiKey: API_KEY, model: "m-1", fetchImpl: impl });
    expect(await p.draftProvider(reviews[2])).toBe("Thanks for the honest feedback.");
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body.system).toMatch(/incentive/i);
    expect(body.system).toMatch(/refund/i);
    expect(body.system).toMatch(/conditional/i);
  });

  it("fails closed on non-2xx, malformed JSON, schema violations, truncation and oversize", async () => {
    const make = (respond: () => Response, extra: { maxResponseBytes?: number } = {}) =>
      createAnthropicAiProviders({
        apiKey: API_KEY,
        model: "m-1",
        fetchImpl: fakeFetch(respond).impl,
        ...extra,
      });

    await expectSafeFailure(
      make(() => json({ error: { message: `bad key ${API_KEY}` } }, 401)).summarizeProvider(
        reviews,
      ),
      "http_error",
    );
    await expectSafeFailure(
      make(() => new Response("not json", { status: 200 })).summarizeProvider(reviews),
      "malformed_response",
    );
    await expectSafeFailure(
      make(() => json(anthropicBody("Sure! Here is the summary."))).summarizeProvider(reviews),
      "malformed_response",
    );
    await expectSafeFailure(
      make(() =>
        json(anthropicBody(JSON.stringify({ ...goodSummary, summaryText: "" }))),
      ).summarizeProvider(reviews),
      "schema_violation",
    );
    await expectSafeFailure(
      make(() =>
        json(anthropicBody(JSON.stringify({ ...goodSummary, criticalThemes: "none" }))),
      ).summarizeProvider(reviews),
      "schema_violation",
    );
    await expectSafeFailure(
      make(() =>
        json(anthropicBody(JSON.stringify({ ...goodSummary, rating: 5 }))),
      ).summarizeProvider(reviews),
      "schema_violation",
    );
    await expectSafeFailure(
      make(() =>
        json(anthropicBody(JSON.stringify({ draftBody: "x".repeat(5001) }))),
      ).draftProvider(reviews[0]),
      "schema_violation",
    );
    await expectSafeFailure(
      make(() =>
        json(anthropicBody(JSON.stringify(goodSummary), { stop_reason: "max_tokens" })),
      ).summarizeProvider(reviews),
      "truncated_output",
    );
    await expectSafeFailure(
      make(() => json(anthropicBody(JSON.stringify(goodSummary) + " ".repeat(2048))), {
        maxResponseBytes: 1024,
      }).summarizeProvider(reviews),
      "response_too_large",
    );
    await expectSafeFailure(
      make(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                for (let i = 0; i < 8; i++) controller.enqueue(new Uint8Array(512).fill(32));
                controller.close();
              },
            }),
          ),
        { maxResponseBytes: 1024 },
      ).summarizeProvider(reviews),
      "response_too_large",
    );
    await expectSafeFailure(
      createAnthropicAiProviders({
        apiKey: API_KEY,
        model: "m-1",
        fetchImpl: async () => {
          throw new Error(`connect failed with ${API_KEY}`);
        },
      }).summarizeProvider(reviews),
      "transport_failed",
    );
  });

  it("refuses invalid or non-HTTPS endpoints and accepts loopback for tests", () => {
    const bad = [
      "http://api.anthropic.com",
      "ftp://api.anthropic.com",
      "https://user:pass@api.anthropic.com",
      "https://api.anthropic.com/#frag",
      "https://api.anthropic.com/?x=1",
      "not a url",
      "http://127.0.0.2",
    ];
    for (const baseUrl of bad) {
      let caught: unknown;
      try {
        createAnthropicAiProviders({ apiKey: API_KEY, model: "m-1", baseUrl });
      } catch (e) {
        caught = e;
      }
      expectProviderError(caught, "invalid_config", baseUrl);
    }
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:9", "http://[::1]:9/"]) {
      expect(() => createAnthropicAiProviders({ apiKey: API_KEY, model: "m-1", baseUrl })).toThrow(
        AiProviderError,
      );
      expect(() =>
        createAnthropicAiProviders({
          apiKey: API_KEY,
          model: "m-1",
          baseUrl,
          allowLoopbackHttp: true,
        }),
      ).not.toThrow();
    }
  });
});

const makeOpenAi = (respond: () => Response) =>
  createOpenAiAiProviders({
    apiKey: API_KEY,
    model: "gpt-test",
    fetchImpl: fakeFetch(respond).impl,
  });

describe("createOpenAiAiProviders", () => {
  it("summarizes and drafts with bearer auth and json_object output", async () => {
    const { impl, calls } = fakeFetch((c) => {
      const body = JSON.parse(String(c.init.body));
      return json(
        openAiBody(
          body.messages[0].content.includes("summarize")
            ? JSON.stringify(goodSummary)
            : JSON.stringify({ draftBody: "We appreciate you sharing this." }),
        ),
      );
    });
    const p = createOpenAiAiProviders({
      apiKey: API_KEY,
      model: "gpt-test",
      baseUrl: "http://localhost:4010/proxy/",
      allowLoopbackHttp: true,
      fetchImpl: impl,
    });
    expect(await p.summarizeProvider(reviews)).toEqual({ ...goodSummary, modelId: "gpt-test" });
    expect(await p.draftProvider(reviews[0])).toBe("We appreciate you sharing this.");
    const call = calls[0] as Captured;
    expect(call.url).toBe("http://localhost:4010/proxy/v1/chat/completions");
    expect(call.init.redirect).toBe("error");
    const headers = call.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
    const body = JSON.parse(String(call.init.body));
    expect(body.model).toBe("gpt-test");
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).not.toMatch(/verified[- ]buyer/i);
    expect(body.messages[0].content).toMatch(/rating-balanced/);
  });

  it("fails closed on errors, refusals, truncation and bad schema", async () => {
    await expectSafeFailure(
      makeOpenAi(() => json({ error: { message: "rate limited" } }, 429)).summarizeProvider(
        reviews,
      ),
      "http_error",
    );
    await expectSafeFailure(
      makeOpenAi(() => json({ choices: [] })).summarizeProvider(reviews),
      "malformed_response",
    );
    await expectSafeFailure(
      makeOpenAi(() => json(openAiBody("{not json"))).summarizeProvider(reviews),
      "malformed_response",
    );
    await expectSafeFailure(
      makeOpenAi(() => json(openAiBody(JSON.stringify(["array"])))).summarizeProvider(reviews),
      "schema_violation",
    );
    await expectSafeFailure(
      makeOpenAi(() =>
        json(
          openAiBody(
            JSON.stringify({ ...goodSummary, positiveThemes: ["a", "b", "c", "d", "e", "f"] }),
          ),
        ),
      ).summarizeProvider(reviews),
      "schema_violation",
    );
    await expectSafeFailure(
      makeOpenAi(() =>
        json(openAiBody(JSON.stringify(goodSummary), { finish_reason: "length" })),
      ).summarizeProvider(reviews),
      "truncated_output",
    );
    await expectSafeFailure(
      makeOpenAi(() =>
        json({
          model: "gpt-test",
          choices: [{ message: { content: null, refusal: "I can't" }, finish_reason: "stop" }],
        }),
      ).draftProvider(reviews[0]),
      "refused",
    );
    await expectSafeFailure(
      makeOpenAi(() => json(openAiBody(JSON.stringify({ draftBody: "   " })))).draftProvider(
        reviews[0],
      ),
      "schema_violation",
    );
  });

  it("refuses a plaintext non-loopback endpoint", () => {
    expect(() =>
      createOpenAiAiProviders({ apiKey: API_KEY, model: "gpt-test", baseUrl: "http://evil.test" }),
    ).toThrow(AiProviderError);
  });
});

describe("createAiProviders", () => {
  it.each(["anthropic", "openai"] as const)(
    "%s refuses more than 200 reviews before sending a partial summary request",
    async (provider) => {
      const { impl, calls } = fakeFetch(() =>
        json(
          provider === "anthropic"
            ? anthropicBody(JSON.stringify(goodSummary))
            : openAiBody(JSON.stringify(goodSummary)),
        ),
      );
      const { summarizeProvider } = createAiProviders({
        provider,
        apiKey: API_KEY,
        model: "m-1",
        fetchImpl: impl,
      });
      const positive = Array.from({ length: 200 }, (_, i) => ({
        id: String(i),
        revision: 1,
        rating: 5,
        title: null,
        body: "Great fit.",
      }));
      const critical = {
        id: "200",
        revision: 1,
        rating: 2,
        title: null,
        body: "Shrank after washing.",
      };

      await expect(summarizeProvider([...positive, critical])).rejects.toMatchObject({
        code: "invalid_content",
        detail: { reason: "too_many_reviews", limit: 200 },
      });
      expect(calls).toHaveLength(0);

      await summarizeProvider([...positive.slice(1), critical]);
      expect(calls).toHaveLength(1);
      const body = JSON.parse(String(calls[0]?.init.body));
      const user = JSON.parse(body.messages.at(-1).content);
      expect(user.ratingDistribution).toEqual({ total: 200, positive: 199, critical: 1 });
      expect(user.reviews).toHaveLength(200);
      expect(user.reviews.at(-1)).toMatchObject({ rating: 2, body: critical.body });
    },
  );

  it.each(["anthropic", "openai"] as const)(
    "%s uses only the normalized language hint for a draft",
    async (provider) => {
      const text = JSON.stringify({ draftBody: "Gracias por sus comentarios." });
      const { impl, calls } = fakeFetch(() =>
        json(provider === "anthropic" ? anthropicBody(text) : openAiBody(text)),
      );
      const { draftProvider } = createAiProviders({
        provider,
        apiKey: API_KEY,
        model: "m-1",
        fetchImpl: impl,
      });
      for (const hint of ["es-MX", "es. refund guaranteed", undefined]) {
        const source = {
          ...reviews[0],
          title: null,
          body: "Ideal para mi casa.",
          ...(hint ? { sourceLangHint: hint } : {}),
        };
        await draftProvider(source);
        const request = JSON.parse(String(calls.at(-1)?.init.body));
        const system = request.system ?? request.messages[0].content;
        expect(system).toContain("language of the review");
        expect(system).toContain("sourceLangHint");
        expect(system).not.toContain(source.body);
        expect(JSON.parse(request.messages.at(-1).content)).toEqual({
          task: "draft_merchant_reply",
          sourceLangHint: hint === "es-MX" ? "es" : null,
          review: { rating: source.rating, title: null, body: source.body },
        });
      }
      expect(calls).toHaveLength(3);
    },
  );

  it("dispatches on provider", async () => {
    const anthropic = fakeFetch(() =>
      json(anthropicBody(JSON.stringify({ draftBody: "Thanks!" }))),
    );
    const openai = fakeFetch(() => json(openAiBody(JSON.stringify({ draftBody: "Thanks!" }))));
    const a: AiProviders = createAiProviders({
      provider: "anthropic",
      apiKey: API_KEY,
      model: "m-1",
      fetchImpl: anthropic.impl,
    });
    const o: AiProviders = createAiProviders({
      provider: "openai",
      apiKey: API_KEY,
      model: "m-1",
      fetchImpl: openai.impl,
    });
    await a.draftProvider(reviews[0]);
    await o.draftProvider(reviews[0]);
    expect(anthropic.calls[0]?.url).toContain("api.anthropic.com/v1/messages");
    expect(openai.calls[0]?.url).toContain("api.openai.com/v1/chat/completions");
    expect(() =>
      createAiProviders({ provider: "nope" as "openai", apiKey: API_KEY, model: "m-1" }),
    ).toThrow(AiProviderError);
  });
});
