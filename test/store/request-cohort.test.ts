import { it, expect } from "vitest";
import { readAnalytics } from "../../src/store/analytics.ts";
import { withRepeatableReadTenantTransaction } from "../../src/store/db.ts";
import { reviewsAppPool } from "../support/db.ts";
import { backend } from "../support/pg-backend.ts";
import { createWorld } from "../support/world.ts";

it("reads 10,000 order outcomes in five analytics queries under the app role", async () => {
  const w = await createWorld();
  const pool = await reviewsAppPool(w.pool, 1);
  try {
    const { id } = await w.tenant();
    const now = w.clock.now();
    const profile = process.env.REVIEWS_COHORT_PROFILE;
    const diagnostic = profile === "invitation-plan";
    const invitations = profile === "invitations" || diagnostic || !profile;
    const varied = profile === "products" || invitations;
    await w.pool.query(
      `insert into request (tenant_id, order_id, step, state, sent_at, delivered_at, submitted_at, scheduled_at)
       select $1::uuid,g::text,'first'::request_step,'sent'::request_state,$2::timestamptz,$2,null::timestamptz,$2 from generate_series(1,10000) g
       union all select $1,g::text,'reminder','submitted',$2,$2,$2,null from generate_series(2,10000,2) g
       union all select $1,g::text,'reminder_2','submitted',$2,$2,$2,null from generate_series(3,10000,3) g`,
      [id, now],
    );
    // A signed-link review for every fourth order exercises both hits and misses.
    await w.pool.query(
      `with accepted as (
         insert into review (tenant_id, order_id, product_id, subject_kind, source, collection_method,
           app_verification_status, verification_method, verified_at, state, published_rating,
           current_revision, published_revision, submitted_at, published_at, created_at, updated_at)
         select $1, g::text, case when $3 and g % 8 = 4
           then 'cup-' || lpad(g::text, 5, '0') else 'mug' end, 'product', 'request_email', 'post_fulfillment',
           'verified_buyer', 'signed_link', $2, 'published', 4, 1, 1, $2, $2, $2, $2
         from generate_series(4,10000,4) g
         returning tenant_id, id, submitted_at
       )
       insert into review_revision (tenant_id, review_id, n, body, rating, body_hash, submitted_at)
       select tenant_id, id, 1, 'Comfortable handle', 4, md5('Comfortable handle'), submitted_at from accepted`,
      [id, now, varied],
    );
    if (invitations) {
      // All 10k first sends have a receipt. Two common products never get a
      // response. Each fourth order also invites the product reviewed above.
      await w.pool.query(
        `with firsts as (
           update request set email_hmac='intact', provider_message_id=order_id
           where tenant_id=$1 and step='first' returning tenant_id, id, order_id
         )
         insert into mail_send_idempotency (tenant_id, scoped_key, record, updated_at)
         select tenant_id, tenant_id::text || ':reviews:' || id::text || ':first',
           jsonb_build_object('state', 'completed', 'workspaceId', tenant_id, 'provider', 'resend',
             'deliveryId', order_id, 'result', jsonb_build_object(
               'ok', true, 'provider', 'resend', 'status', 'sent', 'providerMessageId', order_id,
               'deliveryId', order_id, 'invitationAdapter', 'resend',
               'invitationProductIds', jsonb_build_array('cover', 'lid', 'mug',
                  'cup-' || lpad(order_id, 5, '0')))), now()
         from firsts`,
        [id],
      );
      await w.pool.query("analyze mail_send_idempotency");
    }
    await w.pool.query("analyze request");
    await w.pool.query("analyze review");
    const times: number[] = [];
    const cpuMs: number[] = [];
    const runs = profile === "1" || profile === "invitations" || profile === "products" ? 101 : 1;
    // On a disposable local server the single pool connection identifies
    // one backend. Keep both CPU samples outside the timed transactions.
    const trackBackend =
      runs > 1 && process.platform === "darwin" && !process.env.TEST_DATABASE_URL;
    async function sampleBackend() {
      const { rows } = await pool.query<{ pid: number }>("select pg_backend_pid() as pid");
      const pid = rows[0]!.pid;
      return { pid, ...backend(pid) };
    }
    let before: Awaited<ReturnType<typeof sampleBackend>> | undefined;
    const allOrders = { sent: 10000, reviewed: 6667, published: 2500 };
    const noOrders = { sent: 0, reviewed: 0, published: 0 };
    const statements: { sql: string; values: unknown[] }[] = [];
    for (let i = 0; i < runs; i++) {
      if (i === 1 && trackBackend) before = await sampleBackend();
      let queries = 0;
      const cpu = process.cpuUsage();
      const start = performance.now();
      const result = await withRepeatableReadTenantTransaction(pool, id, async (db) =>
        readAnalytics(
          {
            async query(sql: string, values: unknown[]) {
              queries++;
              if ((diagnostic || runs > 1) && !i && queries === 4) statements.push({ sql, values });
              return db.query(sql, values);
            },
          } as Parameters<typeof readAnalytics>[0],
          id,
          "30d",
          now,
        ),
      );
      if (i > 0) {
        times.push(performance.now() - start);
        const used = process.cpuUsage(cpu);
        cpuMs.push((used.user + used.system) / 1000);
      }
      expect(queries).toBe(5);
      expect(result.requests).toEqual({ sent: 10000, reviewed: 6667, previousSent: 0 });
      expect(result.requestCohort).toEqual({
        measuredAt: now,
        delivered: 10000,
        opened: 0,
        clicked: 0,
        bounced: 0,
        published: 2500,
        routes: {
          email: invitations ? allOrders : noOrders,
          klaviyoEvent: noOrders,
          unclassified: invitations ? noOrders : allOrders,
        },
        products: varied
          ? [
              { productId: "mug", submitted: 1250, published: 1250 },
              ...["00004", "00012", "00020", "00028"].map((suffix) => ({
                productId: `cup-${suffix}`,
                submitted: 1,
                published: 1,
              })),
            ]
          : [{ productId: "mug", submitted: 2500, published: 2500 }],
        invitations: invitations
          ? {
              coveredOrders: 10000,
              products: [
                { productId: "cover", invited: 10000, submitted: 0, published: 0 },
                { productId: "lid", invited: 10000, submitted: 0, published: 0 },
                { productId: "mug", invited: 10000, submitted: 1250, published: 1250 },
                { productId: "cup-00001", invited: 1, submitted: 0, published: 0 },
                { productId: "cup-00002", invited: 1, submitted: 0, published: 0 },
              ],
            }
          : { coveredOrders: 0, products: [] },
        schedule: { due: 10000, sent: 10000, late: 0, skipped: 0, failed: 0, unconfirmed: 0 },
      });
    }
    if (diagnostic || times.length) {
      const after = before && (await sampleBackend());
      if (after) expect(after.pid).toBe(before!.pid);
      const sorted = times.toSorted((a, b) => a - b);
      const { sql, values } = statements[0]!;
      const { rows } = await withRepeatableReadTenantTransaction(pool, id, (db) =>
        db.query(
          `explain (analyze, timing ${diagnostic ? "on" : "off"}, buffers, format json) ` + sql,
          values,
        ),
      );
      const [{ Plan: plan, "Execution Time": executionMs }] = rows[0]["QUERY PLAN"];
      console.info(
        JSON.stringify({
          products: varied ? 1251 : 1,
          invitations: invitations ? 40000 : 0,
          ...(invitations ? { plan } : {}),
          n: times.length,
          p50: sorted[49],
          p95: sorted[94],
          p99: sorted[98],
          times,
          cpuMs,
          maxRssKiB: process.resourceUsage().maxRSS,
          ...(after && before
            ? { backendCpuMs: after.cpuMs - before.cpuMs, backendRssKiB: after.rssKiB }
            : {}),
          executionMs,
          reads: plan["Shared Read Blocks"],
          hits: plan["Shared Hit Blocks"],
          tempRead: plan["Temp Read Blocks"],
          tempWritten: plan["Temp Written Blocks"],
        }),
      );
    }
  } finally {
    await pool.end();
    await w.close();
  }
}, 120000);
