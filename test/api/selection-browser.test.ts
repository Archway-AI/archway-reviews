import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createReviewsStudioHandler } from "../../apps/admin/src/studio/server.ts";
import { setupStatus } from "../../apps/admin/test/setup-fixture.ts";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createPublicReadHandler } from "../../src/api/public-read.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, lead, reviewInput } from "../support/world.ts";

// The browser needs a built Studio and Chromium. No remote API or store credentials.
it.runIf(process.env.REVIEWS_FEATURE_BROWSER === "1")(
  "checks the published drawer through Studio and the application role on both hosts",
  async () => {
    const world = await createWorld();
    const pool = await reviewsAppPool(world.pool);
    try {
      const core = createReviewCore({
        pool,
        clock: world.clock,
        keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      });
      const read = createPublicReadHandler({ pool });
      for (const host of ["shopify", "commerce"] as const) {
        const shopKey = `feature-${host}.myshopify.com`;
        const { id, publicKey } = await world.core.createTenant({ host, shopKey });
        const { reviewId } = await world.core.submitReview(
          id,
          reviewInput({
            content: {
              title: "Cracked mug",
              body: "The handle came loose on the first day.",
              rating: 1,
            },
          }),
        );
        await world.decide(id, reviewId, { action: "publish" }, lead, "publish");
        const before = await world.core.outbox(id);
        const admin = createAdminModerationHandler({
          pool,
          core,
          clock: world.clock,
          authenticate: async () => ({ tenantId: id, actor: lead }),
          requests: { healthCard: () => Promise.reject(new Error("unexpected health request")) },
        });
        const changes: string[][] = [];
        const unexpected: string[] = [];
        let checks = 0;
        const studio = createReviewsStudioHandler({
          env: { REVIEWS_API_URL: "https://reviews.invalid" },
          fetchImpl: async (input, init) => {
            const request = new Request(input, init);
            const path = new URL(request.url).pathname;
            if (request.method === "GET" && path === "/v1/admin/setup")
              return Response.json(
                setupStatus({
                  tenantId: id,
                  publicKey,
                  host: { kind: host, shopDomain: host === "shopify" ? shopKey : null },
                }),
              );
            const feature = path === `/v1/admin/reviews/${reviewId}/feature`;
            if (request.method !== "GET" && !(feature && request.method === "POST")) {
              unexpected.push(path);
              return new Response(null, { status: 405 });
            }
            const response = await admin(request);
            if (feature && request.method === "GET") checks++;
            if (feature && request.method === "POST" && response.ok) {
              const page = await read(
                new Request(`https://reviews.invalid/v1/${publicKey}/featured-reviews`),
              );
              const selection = (await page.json()) as {
                selection: string;
                reviews: { id: string }[];
              };
              if (page.status !== 200 || selection.selection !== "merchant")
                throw new Error("Missing selection");
              changes.push(selection.reviews.map((review) => review.id));
            }
            return response;
          },
        });
        const server = createServer(async (req, res) => {
          try {
            const body: Buffer[] = [];
            for await (const chunk of req) body.push(chunk);
            const response = await studio(
              new Request(new URL(req.url!, origin), {
                method: req.method!,
                headers: req.headers as Record<string, string>,
                ...(body.length ? { body: Buffer.concat(body) } : {}),
              }),
            );
            res.writeHead(response.status, Object.fromEntries(response.headers));
            res.end(Buffer.from(await response.arrayBuffer()));
          } catch {
            unexpected.push("HTTP fixture");
            res.writeHead(500).end();
          }
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No loopback port");
        const origin = "http://127.0.0.1:" + address.port;
        try {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            ["scripts/check-store-selection.mjs", origin, host],
            { timeout: 90000 },
          );
          console.log(stdout.trim());
          expect(unexpected).toEqual([]);
          expect(checks).toBe(8);
          expect(changes).toEqual(Array.from({ length: 8 }, () => [[reviewId], []]).flat());
          expect(await world.core.outbox(id)).toEqual(before);
        } finally {
          server.close();
          server.closeAllConnections();
        }
      }
    } finally {
      await pool.end();
      await world.close();
    }
  },
  200000,
);
