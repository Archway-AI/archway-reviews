import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { CaptureMailProvider } from "@archwayai/sender-port";
import pg from "pg";
import { renderReviewListHtml } from "../packages/reviews-widgets/src/index.ts";
import { createCollectionHandler } from "../src/api/collection.ts";
import { derivedKeyring } from "../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../src/domain/reviews-profile.ts";
import { createCollectionService } from "../src/service/collection.ts";
import { receiveEmailOptOut } from "../src/service/email-opt-out.ts";
import { createPublicReads } from "../src/service/public-reads.ts";
import { createRequestService } from "../src/service/requests.ts";
import { createReviewCore } from "../src/service/review-core.ts";
import { previewReviewLink, type ReviewLinkPreview } from "../src/service/review-link.ts";
import { withTenantTransaction } from "../src/store/db.ts";

class InviteCapture extends CaptureMailProvider {
  invitation?: string;

  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    const href = payload.html.match(/href="([^"]+)">Review your order<\/a>/)?.[1];
    assert.ok(
      href &&
        href.startsWith("https://reviews.example.test/v1/collect/") &&
        payload.text?.includes(href),
    );
    this.invitation = href;
    return super.sendRaw(payload);
  }
}

interface Purchase {
  orderId: string;
  product: { productId: string; handle: string; title: string };
}

/** Exercise Reviews in a fresh disposable database with one synthetic Commerce order. */
export async function completeReview({
  orderId,
  product,
  workspaceId,
  customerId,
  databaseUrl,
  reserveFor,
}: Purchase & {
  workspaceId: string;
  customerId: string;
  databaseUrl: string;
  reserveFor(tenantId: string): ReviewLinkPreview["reserve"];
}) {
  const target = new URL(databaseUrl);
  assert.equal(target.protocol, "postgres:");
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.username, "reviews_fixture");
  assert.equal(target.pathname, "/links_reviews");
  assert.equal(target.search, "");
  assert.ok(target.port && orderId);
  assert.match(product.handle, /^[a-z0-9][a-z0-9_-]*$/i);
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
  try {
    const { rows: roles } = await pool.query(`
      select current_user as login, rolsuper or rolbypassrls or rolcreatedb or rolcreaterole as elevated,
             has_schema_privilege('public', 'CREATE') as can_create,
             has_table_privilege('schema_migrations', 'INSERT,UPDATE,DELETE') as can_migrate,
             has_table_privilege('email_opt_out_inbox', 'UPDATE,DELETE') as can_rewrite_receipts,
             row_security_active('email_opt_out_inbox') as isolated
      from pg_roles where rolname=current_user`);
    assert.deepEqual(roles, [
      {
        login: "reviews_fixture",
        elevated: false,
        can_create: false,
        can_migrate: false,
        can_rewrite_receipts: false,
        isolated: true,
      },
    ]);
    console.log("Reviews ran under the restricted app login with receipt row security active.");
    const clock = { now: () => new Date() };
    const keyring = derivedKeyring({ pilot: randomBytes(32) }, "pilot");
    const capture = new InviteCapture();
    const senderHmacSecret = randomUUID();
    const services = (connection: pg.Pool) => {
      const core = createReviewCore({ pool: connection, clock, keyring });
      const requests = createRequestService({
        pool: connection,
        clock,
        keyring,
        core,
        mailProvider: capture,
        senderHmacSecret,
        appBaseUrl: "https://reviews.example.test",
      });
      return { core, requests };
    };
    const { core, requests } = services(pool);
    const shopKey = "site.store.test";
    const { id: tenantId } = await core.createTenant({ host: "commerce", shopKey });
    const lead = { kind: "person", id: "pilot-lead", role: "lead" } as const;
    const origin = "https://" + shopKey;
    const plan = await core.planProfile(tenantId, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      host: { kind: "commerce", shopDomain: shopKey, storefrontBaseUrl: origin },
      requestPolicy: {
        enabled: true,
        delayDays: 0,
        reminders: 0,
        senderName: "Test store",
        postalAddress: "100 Test St, Example, TX 00000",
        senderAdapter: "capture",
      },
    });
    await core.applyProfile(tenantId, plan.desired, plan, lead);
    const orderSnapshot = (purchase: Purchase) => ({
      orderId: purchase.orderId,
      customerId,
      email: "shopper@shop.invalid",
      hasMarketingConsent: true,
      isTestOrder: false,
      items: [
        {
          lineItemId: "item-1",
          productId: purchase.product.productId,
          title: purchase.product.title,
          imageUrl: null,
        },
      ],
    });
    const first = orderSnapshot({ orderId, product });
    await requests.recordOrderCreated(tenantId, first);
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    await requests.handleFulfillmentDelivered(tenantId, orderId);
    await requests.processDueJobs("links-pilot");
    assert.equal(capture.sent.length, 1);
    const url = capture.invitation;
    assert.ok(url);
    const collection = createCollectionService({ pool, clock, keyring, core });
    const handle = createCollectionHandler({ collection, requests });
    const form = await handle(new Request(url));
    assert.equal(form.status, 200);
    assert.deepEqual(await form.json(), { orderId, items: first.items });
    const submit = (productId: string) =>
      handle(
        new Request(url + "/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            productId,
            rating: 4,
            title: product.title,
            body: "Soft fabric and a comfortable fit.",
          }),
        }),
      );
    const denied = await submit("not-ordered");
    assert.equal(denied.status, 400);
    assert.equal(((await denied.json()) as { error: string }).error, "invalid_subject");
    const submitted = await submit(product.productId);
    assert.equal(submitted.status, 201);
    const { reviewId, revision } = (await submitted.json()) as {
      reviewId: string;
      revision: number;
    };
    assert.equal(revision, 1);
    // Resubmissions are edits under the collection API, not additional reviews.
    const retry = await submit(product.productId);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { reviewId, revision: 2, created: false });
    const profile = await core.exportProfile(tenantId);
    const reads = createPublicReads(pool);
    const productUrl = origin + "/products/" + product.handle;
    const catalog = {
      async resolveProduct(owner: string, productId: string) {
        assert.equal(owner, tenantId);
        assert.equal(productId, product.productId);
        return {
          productId,
          handle: product.handle,
          productUrl,
          title: product.title,
          sku: null,
          brand: null,
          mpn: null,
          gtin: null,
        };
      },
    };
    const reserve = reserveFor(tenantId);
    const preview = () =>
      previewReviewLink(profile, product.productId, reviewId, { reads, catalog, reserve });
    await assert.rejects(preview(), { code: "not_found" });
    await core.decide(
      tenantId,
      reviewId,
      { action: "publish", revision: 2 },
      lead,
      "publish-review",
    );
    await withTenantTransaction(pool, tenantId, async (db) => {
      const { rows } = await db.query(
        `select r.id, r.product_id, r.app_verification_status, r.published_revision, q.state
        from review r join request q using (tenant_id, order_id)
        where tenant_id=$1 and order_id=$2 and q.step='first'`,
        [tenantId, orderId],
      );
      assert.deepEqual(rows, [
        {
          id: reviewId,
          product_id: product.productId,
          app_verification_status: "verified_buyer",
          published_revision: 2,
          state: "submitted",
        },
      ]);
    });
    const link = await preview();
    assert.deepEqual(await preview(), link);
    const { reviews } = await reads.productPage(tenantId, product.productId, {});
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]?.verifiedBuyer, true);
    const html = renderReviewListHtml(reviews);
    const destination = productUrl + "#review-" + reviewId;
    assert.ok(html.includes('id="review-' + reviewId + '"'));
    async function receive(event: unknown) {
      const inbox = new pg.Pool({ connectionString: databaseUrl, max: 1 });
      try {
        return await receiveEmailOptOut(inbox, { tenantId, workspaceId, customerId }, event);
      } finally {
        await inbox.end();
      }
    }

    async function verifySuppressed(next: Purchase) {
      assert.ok(next.orderId && next.orderId !== orderId);
      const reopened = new pg.Pool({ connectionString: databaseUrl, max: 3 });
      try {
        for (const scope of [tenantId, randomUUID()]) {
          await withTenantTransaction(reopened, scope, async (db) => {
            const receipts = await db.query("select tenant_id from email_opt_out_inbox");
            assert.deepEqual(receipts.rows, scope === tenantId ? [{ tenant_id: tenantId }] : []);
          });
        }
        console.log(
          "One Reviews receipt survived reconnect and remained invisible to another tenant.",
        );
        const { requests: worker } = services(reopened);
        // The second order retains its earlier consent snapshot even after the relay ran.
        await worker.recordOrderCreated(tenantId, orderSnapshot(next));
        await worker.handleFulfillmentDelivered(tenantId, next.orderId);
        await worker.processDueJobs("links-pilot");
        await withTenantTransaction(reopened, tenantId, async (db) => {
          const receipts = await db.query(
            "select 1 from email_opt_out_inbox where tenant_id=$1 and workspace_id=$2",
            [tenantId, workspaceId],
          );
          assert.equal(receipts.rowCount, 1);
          const { rows } = await db.query(
            `select o.has_marketing_consent, q.state, q.exit_reason, s.reason
             from review_request_order o
             join request q using (tenant_id, order_id)
             join suppression s on s.tenant_id=o.tenant_id and s.customer_id=o.customer_id
             where o.tenant_id=$1 and o.order_id=$2 and o.customer_id=$3 and q.step='first'`,
            [tenantId, next.orderId, customerId],
          );
          assert.deepEqual(rows, [
            {
              has_marketing_consent: true,
              state: "not_requested",
              exit_reason: "suppressed",
              reason: "host_consent",
            },
          ]);
        });
        assert.equal(capture.sent.length, 1);
      } finally {
        await reopened.end();
      }
    }
    return { tenantId, link, destination, html, receive, verifySuppressed };
  } finally {
    await pool.end();
  }
}
