import { it, expect, vi } from "vitest";
import { createAdminQaAndAiHandler, createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { FIT_PERIOD } from "../../src/domain/fit-evidence.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";
import { reviewsAppPool } from "../support/db.ts";

function summarize(ms: number[]) {
  ms.sort((a, b) => a - b);
  return { p50: ms[49], p95: ms[94], p99: ms[98] };
}

it.each(["shopify", "commerce"] as const)(
  "discovers recurring width complaints only in a merchant's eligible variant samples on %s",
  async (host) => {
    const w = await createWorld();
    const pool = await reviewsAppPool(w.pool, 1);
    try {
      const { id, publicKey } = await w.core.createTenant({ host, shopKey: "fit.example.com" });
      const other = (await w.tenant()).id;
      const qaAndAi = createQaAndAiService({
        pool,
        clock: w.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const admin = createAdminQaAndAiHandler({
        qaAndAi,
        authenticate: async () => ({ tenantId: id, actor: lead }),
      });
      const shopper = createPublicQaAndAiHandler({ pool, qaAndAi });
      const read = async (variant = "") => {
        const response = await admin(
          new Request(
            "http://localhost/v1/admin/ai/products/boots/fit-evidence" +
              (variant ? "?variantId=" + encodeURIComponent(variant) : ""),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        return response.json();
      };
      const add = async (tenant: string, variantId: string, count: number, narrow: number) => {
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          const body =
            i < narrow ? "Runs narrow. The toe box is narrow." : "The width was perfect.";
          const { reviewId } = await w.core.submitReview(
            tenant,
            reviewInput({
              subject: { kind: "product", productId: "boots", variantId },
              language: "en",
              content: { rating: 5, body },
            }),
          );
          await w.decide(tenant, reviewId, { action: "publish" }, lead, "fit-" + reviewId);
          ids.push(reviewId);
        }
        return ids;
      };
      const variant = "gid://shopify/ProductVariant/100";
      await add(id, variant, 10, 3);
      await add(id, "red", 10, 2);
      await add(id, "small", 9, 6);
      await add(other, "small", 1, 1);
      w.clock.advance(FIT_PERIOD);
      const current = await add(id, variant, 10, 4);
      await add(id, "red", 10, 5);
      await add(id, "small", 10, 6);
      const connection = await pool.connect();
      const spy = vi.spyOn(connection, "query");
      connection.release();
      const product = await read();
      // Begin, tenant-local RLS context, both windows in one statement, commit.
      expect(spy).toHaveBeenCalledTimes(4);
      spy.mockRestore();
      expect(product).toMatchObject({
        recurringNarrowFit: true,
        recurringVariants: [
          {
            variantId: variant,
            current: { sampled: 10, narrow: 4 },
            previous: { sampled: 10, narrow: 3 },
          },
        ],
      });
      const publicResult = await shopper(
        new Request("http://localhost/v1/public/" + publicKey + "/products/boots/fit-evidence"),
      );
      expect(publicResult.status).toBe(200);
      expect(await publicResult.json()).not.toHaveProperty("recurringVariants");
      const focused = await read(variant);
      expect(focused).toMatchObject({
        current: { sampled: 10, mentions: { narrow: 4, standard: 6 } },
        previous: { sampled: 10, mentions: { narrow: 3, standard: 7 } },
        recurringNarrowFit: true,
        status: "mixed",
      });
      expect(focused).not.toHaveProperty("recurringVariants");
      if (process.env.REVIEWS_FIT_PROFILE === "1") {
        const profile = async (audience: "public" | "merchant") =>
          qaAndAi.getFitEvidence(id, "boots", null, audience);
        const timings = { public: [] as number[], merchant: [] as number[] };
        let polls = 0,
          lockWaits = 0;
        const cpu = process.cpuUsage();
        const started = performance.now();
        for (let pair = -5; pair < 100; pair++) {
          const order = ["public", "merchant"] as const;
          for (const audience of pair % 2 ? order : order.toReversed()) {
            const before = performance.now();
            const pending = profile(audience);
            const activity =
              pair >= 0 && pair % 5 === 0
                ? w.pool.query(
                    "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
                  )
                : null;
            const report = await pending;
            if (pair >= 0) timings[audience].push(performance.now() - before);
            if (activity) {
              polls++;
              lockWaits += (await activity).rows[0].n;
            }
            expect(report.current.sampled).toBe(30);
            expect(report.previous.sampled).toBe(29);
            expect("recurringVariants" in report).toBe(audience === "merchant");
          }
        }
        const usage = process.cpuUsage(cpu);
        process.stdout.write(
          JSON.stringify({
            host,
            serviceMs: { public: summarize(timings.public), merchant: summarize(timings.merchant) },
            polls,
            lockWaits,
            wallMs: performance.now() - started,
            cpuMs: (usage.user + usage.system) / 1000,
            peakRssKiB: process.resourceUsage().maxRSS,
          }) + "\n",
        );
      }
      await w.core.eraseReview(id, current[0]!);
      expect(await read()).toMatchObject({ recurringVariants: [] });
      expect(await read(variant)).toMatchObject({
        current: { sampled: 9 },
        recurringNarrowFit: false,
      });
    } finally {
      await pool.end();
      await w.close();
    }
  },
);
