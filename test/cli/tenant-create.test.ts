import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { systemClock } from "../../src/domain/deadline.ts";
import { formatTenantCreate } from "../../src/cli/tenant-create.ts";
import { createTestDb, type TestDb } from "../support/db.ts";

const run = promisify(execFile);
const CLI_MAIN = "src/cli/reviews-cli-main.ts";

const secret = (fill: string) => fill.repeat(48);

let db: TestDb;
let mediaDir: string;
let env: Record<string, string>;

beforeAll(async () => {
  db = await createTestDb();
  mediaDir = mkdtempSync(join(tmpdir(), "archway-demo-media-"));
  env = {
    DATABASE_URL: db.pool.options.connectionString!,
    APP_BASE_URL: "https://reviews.example.com",
    KEYRING_JSON: JSON.stringify({ k1: Buffer.alloc(32, 9).toString("base64") }),
    KEYRING_PRIMARY_KEY_ID: "k1",
    CHECKOUT_SIGNING_SECRET: secret("c"),
    SENDER_HMAC_SECRET: secret("s"),
    MEDIA_STORAGE_DIR: mediaDir,
    BILLING_MODE: "disabled",
  };
});

afterAll(async () => {
  await db.drop();
  rmSync(mediaDir, { recursive: true, force: true });
});

async function cli(args: string[]) {
  try {
    const out = await run(process.execPath, [CLI_MAIN, ...args], {
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    return { exitCode: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: e.code ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const create = (...extra: string[]) =>
  cli(["tenant", "create", "--host", "commerce", "--shop", "demo", ...extra, "--json"]);

async function counts(tenantId: string) {
  const one = async (sql: string) =>
    Number((await db.pool.query<{ n: string }>(sql, [tenantId])).rows[0]!.n);
  return {
    tenants: Number(
      (
        await db.pool.query<{ n: string }>(
          "select count(*) as n from tenant where shop_key = 'demo'",
        )
      ).rows[0]!.n,
    ),
    policies: await one("select count(*) as n from publish_policy where tenant_id = $1"),
    names: await one(
      "select count(*) as n from product_name where tenant_id = $1 and product_url is not null",
    ),
    published: await one(
      "select count(*) as n from review where tenant_id = $1 and state = 'published'",
    ),
    verified: await one(
      "select count(*) as n from review where tenant_id = $1 and app_verification_status = 'verified_buyer'",
    ),
    media: await one(
      "select count(*) as n from review_media where tenant_id = $1 and status = 'published'",
    ),
    replies: await one("select count(*) as n from reply where tenant_id = $1 and shown_on_site"),
    votes: await one("select count(*) as n from review_helpfulness_vote where tenant_id = $1"),
    questions: await one(
      "select count(*) as n from product_question where tenant_id = $1 and state = 'published'",
    ),
    merchantAnswers: await one(
      "select count(*) as n from product_answer where tenant_id = $1 and author_kind = 'merchant' and state = 'published'",
    ),
    buyerAnswers: await one(
      "select count(*) as n from product_answer where tenant_id = $1 and author_kind = 'verified_buyer' and state = 'published'",
    ),
    summaries: await one("select count(*) as n from product_ai_summary where tenant_id = $1"),
    topics: await one("select count(*) as n from product_ai_topic where tenant_id = $1"),
  };
}

describe("tenant create", () => {
  it("creates the tenant, its policies and the demo store, and a second run changes nothing", async () => {
    const first = await create("--seed-demo");
    expect(first.stdout).not.toContain("error");
    expect(first.stderr).toBe("");
    expect(first.exitCode).toBe(0);
    const made = JSON.parse(first.stdout);
    expect(made.created).toBe(true);
    expect(made.publicKey).toMatch(/^pk_/);
    expect(made.demo.productIds).toEqual(["nw-blanket", "nw-mug", "nw-organizer"]);
    const before = await counts(made.tenantId);
    expect(before.tenants).toBe(1);
    expect(before.policies).toBeGreaterThanOrEqual(1);
    expect(before.names).toBe(3);
    expect(before.published).toBeGreaterThanOrEqual(6);
    expect(before.verified).toBe(before.published);
    expect(before.media).toBeGreaterThanOrEqual(1);
    expect(before.replies).toBeGreaterThanOrEqual(1);
    expect(before.votes).toBeGreaterThanOrEqual(1);
    expect(before.questions).toBe(2);
    expect(before.merchantAnswers).toBe(2);
    expect(before.buyerAnswers).toBe(2);
    expect(before.summaries).toBe(3);
    expect(before.topics).toBeGreaterThanOrEqual(1);

    const qa = createQaAndAiService({
      pool: db.pool,
      clock: systemClock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(9) }, "k1"),
    });
    const summary = await qa.getProductAiSummary(made.tenantId, "nw-mug");
    expect(summary?.stale).toBeUndefined();
    expect(summary?.sourceReviewCount).toBe(3);
    expect((await qa.getProductTopics(made.tenantId, "nw-mug")).length).toBeGreaterThan(0);
    const thread = await qa.listPublishedQa(made.tenantId, "nw-mug");
    expect(thread).toHaveLength(1);

    const second = await create("--seed-demo");
    expect(second.exitCode).toBe(0);
    const again = JSON.parse(second.stdout);
    expect(again.created).toBe(false);
    expect(again.tenantId).toBe(made.tenantId);
    expect(again.publicKey).toBe(made.publicKey);
    expect(await counts(made.tenantId)).toEqual(before);
  });

  it("prints the ids and a .env snippet without --json", async () => {
    const out = await cli(["tenant", "create", "--host", "commerce", "--shop", "plain"]);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toMatch(/^TENANT_ID=[0-9a-f-]{36}$/m);
    expect(out.stdout).toMatch(/^PUBLIC_KEY=pk_/m);
    const tenantId = /^TENANT_ID=(\S+)$/m.exec(out.stdout)![1];
    expect(out.stdout).toMatch(new RegExp(`^STUDIO_DEFAULT_TENANT_ID=${tenantId}$`, "m"));
    expect(out.stdout).toMatch(new RegExp(`^REVIEWS_TENANT_ID=${tenantId}$`, "m"));
  });

  it("points storefront widgets at the canonical read path and lists the demo product IDs", () => {
    const base = {
      tenantId: "0f6c1c2e-8f0e-4c55-9d2b-5d9d3f7a1b11",
      publicKey: "pk_test",
      host: "commerce",
      shopKey: "demo",
      created: true,
    };
    const plain = formatTenantCreate(base);
    expect(plain).toContain("# Storefront widgets call /v1/pk_test/products/<productId>/reviews");
    // Studio reads STUDIO_DEFAULT_TENANT_ID from apps/admin/.env; the CLI and MCP read REVIEWS_TENANT_ID.
    const studio = plain.slice(plain.indexOf("apps/admin/.env"), plain.indexOf("# CLI and MCP"));
    expect(studio).toContain(
      `STUDIO_DEFAULT_TENANT_ID=${base.tenantId}\nREVIEWS_PUBLIC_KEY=pk_test`,
    );
    expect(studio).not.toContain("REVIEWS_TENANT_ID=");
    expect(plain.slice(plain.indexOf("# CLI and MCP"))).toContain(
      `REVIEWS_TENANT_ID=${base.tenantId}`,
    );
    expect(plain).not.toContain("/v1/public/");
    expect(plain).not.toContain("Demo product IDs");

    const demo = formatTenantCreate({
      ...base,
      demo: {
        productIds: ["nw-blanket", "nw-mug", "nw-organizer"],
        products: 3,
        reviews: 9,
        photos: 0,
        replies: 2,
        helpfulVotes: 4,
        questions: 2,
        answers: 4,
        summaries: 3,
        topics: 5,
        photosSkipped: false,
      },
    });
    expect(demo).toMatch(/^Demo product IDs: nw-blanket, nw-mug, nw-organizer$/m);
  });

  it("refuses a missing host or shop", async () => {
    const out = await cli(["tenant", "create", "--host", "other", "--shop", "x"]);
    expect(out.exitCode).toBe(2);
  });
});
