import pg from "pg";
import { systemClock } from "../domain/deadline.ts";
import { parseRuntimeConfig } from "../runtime/config.ts";
import { createFileSystemMediaStorage } from "../service/media-storage.ts";
import { DEMO_STORE_NAME, seedDemoStore } from "../service/demo-seed.ts";
import { createReviewCore } from "../service/review-core.ts";
import { withTenantTransaction } from "../store/db.ts";
import { findTenantIdByHostShop } from "../store/requests.ts";
import type { Actor } from "../domain/actor.ts";

export interface TenantCreateOptions {
  readonly host: "commerce" | "shopify";
  readonly shopKey: string;
  readonly name?: string;
  readonly seedDemo: boolean;
}

export interface TenantCreateResult {
  readonly tenantId: string;
  readonly publicKey: string;
  readonly host: string;
  readonly shopKey: string;
  readonly created: boolean;
  readonly demo?: {
    /** The seeded product IDs, for trying the storefront read API. */
    readonly productIds: readonly string[];
    readonly products: number;
    readonly reviews: number;
    readonly photos: number;
    readonly replies: number;
    readonly helpfulVotes: number;
    readonly questions: number;
    readonly answers: number;
    readonly summaries: number;
    readonly topics: number;
    readonly photosSkipped: boolean;
  };
}

const LEAD: Extract<Actor, { kind: "person" }> = { kind: "person", id: "cli", role: "lead" };

/** Creates the tenant (or finds it) and, on request, the demo store. Idempotent. */
export async function createStandaloneTenant(
  env: NodeJS.ProcessEnv,
  options: TenantCreateOptions,
): Promise<TenantCreateResult> {
  const config = parseRuntimeConfig(env);
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });
  try {
    const core = createReviewCore({ pool, clock: systemClock, keyring: config.keyring });
    let tenantId = await findTenantIdByHostShop(pool, options.host, options.shopKey);
    const created = tenantId === undefined;
    if (!tenantId) {
      try {
        tenantId = (await core.createTenant({ host: options.host, shopKey: options.shopKey })).id;
      } catch (error) {
        // A second run racing this one inserted the same (host, shop) first.
        tenantId = await findTenantIdByHostShop(pool, options.host, options.shopKey);
        if (!tenantId) throw error;
      }
    }

    const name = options.name ?? (options.seedDemo ? DEMO_STORE_NAME : undefined);
    if (name) {
      const { profile } = await core.exportProfile(tenantId);
      if (options.name !== undefined || profile.requestPolicy.senderName === null) {
        const proposal = {
          ...profile,
          requestPolicy: { ...profile.requestPolicy, senderName: name },
        };
        const plan = await core.planProfile(tenantId, proposal);
        await core.applyProfile(tenantId, proposal, plan, LEAD);
      }
    }

    let demo: TenantCreateResult["demo"];
    if (options.seedDemo) {
      const storage = config.mediaStorageDir
        ? createFileSystemMediaStorage(config.mediaStorageDir)
        : undefined;
      await seedDemoStore(
        {
          pool,
          clock: systemClock,
          keyring: config.keyring,
          core,
          ...(storage ? { putMediaBlob: storage.putMediaBlob } : {}),
        },
        tenantId,
      );
      demo = { ...(await demoCounts(pool, tenantId)), photosSkipped: !storage };
    }

    const { rows } = await pool.query<{ public_key: string }>(
      "select public_key from tenant where id = $1",
      [tenantId],
    );
    return {
      tenantId,
      publicKey: rows[0]!.public_key,
      host: options.host,
      shopKey: options.shopKey,
      created,
      ...(demo ? { demo } : {}),
    };
  } finally {
    await pool.end();
  }
}

async function demoCounts(pool: pg.Pool, tenantId: string) {
  return withTenantTransaction(pool, tenantId, async (db) => {
    const count = async (sql: string) =>
      Number((await db.query<{ n: string }>(sql, [tenantId])).rows[0]!.n);
    const products = await db.query<{ product_id: string }>(
      "select product_id from product_name where tenant_id = $1 order by product_id",
      [tenantId],
    );
    return {
      productIds: products.rows.map((row) => row.product_id),
      products: await count("select count(*) as n from product_name where tenant_id = $1"),
      reviews: await count(
        "select count(*) as n from review where tenant_id = $1 and state = 'published'",
      ),
      photos: await count("select count(*) as n from review_media where tenant_id = $1"),
      replies: await count("select count(*) as n from reply where tenant_id = $1"),
      helpfulVotes: await count(
        "select count(*) as n from review_helpfulness_vote where tenant_id = $1",
      ),
      questions: await count(
        "select count(*) as n from product_question where tenant_id = $1 and state = 'published'",
      ),
      answers: await count(
        "select count(*) as n from product_answer where tenant_id = $1 and state = 'published'",
      ),
      summaries: await count("select count(*) as n from product_ai_summary where tenant_id = $1"),
      topics: await count("select count(*) as n from product_ai_topic where tenant_id = $1"),
    };
  });
}

export function formatTenantCreate(result: TenantCreateResult): string {
  const lines = [
    `${result.created ? "Created" : "Found"} ${result.host} tenant "${result.shopKey}".`,
    "",
    `TENANT_ID=${result.tenantId}`,
    `PUBLIC_KEY=${result.publicKey}`,
    "",
    "# Studio: paste into apps/admin/.env",
    `STUDIO_DEFAULT_TENANT_ID=${result.tenantId}`,
    `REVIEWS_PUBLIC_KEY=${result.publicKey}`,
    "",
    "# CLI and MCP: export next to REVIEWS_URL",
    `REVIEWS_TENANT_ID=${result.tenantId}`,
    "",
    `# Storefront widgets call /v1/${result.publicKey}/products/<productId>/reviews`,
  ];
  if (result.demo) {
    const d = result.demo;
    lines.push(
      "",
      `Demo data (${DEMO_STORE_NAME}): ${d.products} products, ${d.reviews} published reviews, ` +
        `${d.photos} photos, ${d.replies} replies, ${d.helpfulVotes} helpful votes, ` +
        `${d.questions} questions, ${d.answers} answers, ${d.summaries} AI summaries, ${d.topics} topics.`,
      `Demo product IDs: ${d.productIds.join(", ")}`,
    );
    if (d.photosSkipped)
      lines.push("Photos were skipped because MEDIA_STORAGE_DIR is not set (S3 is not seeded).");
  }
  return lines.join("\n") + "\n";
}
