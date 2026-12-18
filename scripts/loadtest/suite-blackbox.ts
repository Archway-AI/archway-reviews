import { randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { signSesFeedback } from "../../src/api/webhooks.ts";
import { mintCollectionLinkToken } from "../../src/domain/collection-link.ts";
import {
  buildProductReviewsJsonLd,
  renderReviewListHtml,
  serializeSafeJsonLd,
  type WidgetReviewItem,
} from "../../src/domain/rich-snippets.ts";
import { createRetailSyndicationDeliveryService } from "../../src/service/retail-syndication-delivery.ts";
import type { Environment } from "./bootstrap.ts";
import {
  createFixtureTenant,
  LEAD,
  publishReview,
  setPlan,
  type FixtureTenant,
  type PlanName,
} from "./fixtures.ts";
import { CHECKOUT_SLOT, checkoutCroProfile, type Dataset } from "./seed.ts";
import {
  adminCall,
  Checks,
  createHttpClient,
  field,
  isObject,
  nowSeconds,
  parseJson,
  shopifyRenderCall,
  signBearerJwt,
  type AdminRole,
  type HttpCall,
  type HttpClient,
  type SuiteResult,
} from "./support.ts";

const PUBLIC_PARTNER_IP = "93.184.216.34";
const MIB = 1024 * 1024;
const XSS_PAYLOAD =
  '<script>alert("xss")</script>‮gnp.exe <img src=x onerror=alert(1)> https://evil.example/?q=<b>&x=\'"';
const MP4_HEAD = Buffer.concat([
  Buffer.from([0, 0, 0, 32]),
  Buffer.from("ftypisom", "latin1"),
  Buffer.alloc(20),
]);
const WEBM_HEAD = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  Buffer.alloc(8),
  Buffer.from("webm", "latin1"),
  Buffer.alloc(24),
]);

interface Context {
  readonly environment: Environment;
  readonly dataset: Dataset;
  readonly http: HttpClient;
  readonly checks: Checks;
}

async function status(
  context: Context,
  name: string,
  call: HttpCall,
  expected: number | readonly number[],
) {
  const result = await context.http.send(call);
  const allowed = typeof expected === "number" ? [expected] : expected;
  context.checks.oneOf(name, result.status, allowed);
  return result;
}

function admin(
  context: Context,
  method: string,
  path: string,
  tenantId: string,
  options: {
    role?: AdminRole;
    body?: unknown;
    timestamp?: number;
    headers?: Record<string, string>;
  } = {},
): HttpCall {
  return adminCall({
    secret: context.environment.secrets.adminHmac,
    method,
    path,
    tenantId,
    ...options,
  });
}

async function authenticationChecks(context: Context) {
  const { environment, dataset } = context;
  const { pilot, partner } = dataset;
  const profile = "/v1/admin/profile";
  await status(
    context,
    "Auth: valid S2S HMAC answers 200",
    admin(context, "GET", profile, pilot.id),
    200,
  );
  const forged = admin(context, "GET", profile, pilot.id);
  await status(
    context,
    "Auth: forged S2S signature answers 401",
    {
      ...forged,
      headers: {
        ...forged.headers,
        "x-archway-admin-signature": `v1=${randomBytes(32).toString("hex")}`,
      },
    },
    401,
  );
  const signedBody = admin(context, "POST", "/v1/admin/profile/diff", pilot.id, {
    body: { proposal: {} },
  });
  await status(
    context,
    "Auth: tampered body under a valid signature answers 401",
    { ...signedBody, body: JSON.stringify({ proposal: { tampered: true } }) },
    401,
  );
  await status(
    context,
    "Auth: signature replayed on another path answers 401",
    { ...admin(context, "GET", profile, pilot.id), path: "/v1/admin/moderation/queue" },
    401,
  );
  await status(
    context,
    "Auth: signature replayed with an added query string answers 401",
    { ...admin(context, "GET", profile, pilot.id), path: `${profile}?x=1` },
    401,
  );
  await status(
    context,
    "Auth: S2S timestamp 299 s old answers 200",
    admin(context, "GET", profile, pilot.id, { timestamp: nowSeconds() - 299 }),
    200,
  );
  await status(
    context,
    "Auth: S2S timestamp 301 s old answers 401",
    admin(context, "GET", profile, pilot.id, { timestamp: nowSeconds() - 301 }),
    401,
  );
  const asModerator = admin(context, "GET", profile, pilot.id, { role: "moderator" });
  await status(
    context,
    "Auth: role header raised to lead under a moderator signature answers 401",
    { ...asModerator, headers: { ...asModerator.headers, "x-archway-role": "lead" } },
    401,
  );
  const forPilot = admin(context, "GET", profile, pilot.id);
  await status(
    context,
    "Auth: tenant header swapped under another tenant's signature answers 401",
    { ...forPilot, headers: { ...forPilot.headers, "x-archway-tenant": partner.id } },
    401,
  );
  await status(context, "Auth: no credential answers 401", { method: "GET", path: profile }, 401);

  const claims = {
    iss: environment.secrets.oauthIssuer,
    aud: environment.secrets.oauthAudience,
    sub: "loadtest-lead",
    tenant_id: pilot.id,
    role: "lead",
    actor_kind: "person",
    exp: nowSeconds() + 600,
  };
  const bearer = (overrides: Record<string, unknown>): HttpCall => ({
    method: "GET",
    path: profile,
    headers: {
      authorization: signBearerJwt(
        environment.secrets.oauthPrivateKey,
        environment.secrets.oauthKeyId,
        {
          ...claims,
          ...overrides,
        },
      ),
    },
  });
  await status(context, "Auth: valid RS256 JWT answers 200", bearer({}), 200);
  await status(
    context,
    "Auth: wrong-audience JWT answers 401",
    bearer({ aud: "https://other.example" }),
    401,
  );
  await status(
    context,
    "Auth: wrong-issuer JWT answers 401",
    bearer({ iss: "https://evil.example/" }),
    401,
  );
  await status(context, "Auth: expired JWT answers 401", bearer({ exp: nowSeconds() - 1 }), 401);
  await status(
    context,
    "Auth: JWT with an unknown role answers 401",
    bearer({ role: "owner" }),
    401,
  );
  const unsigned = `Bearer ${Buffer.from('{"alg":"none","kid":"x"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.AA`;
  await status(
    context,
    "Auth: alg=none JWT answers 401",
    { method: "GET", path: profile, headers: { authorization: unsigned } },
    401,
  );
  const both = admin(context, "GET", profile, pilot.id);
  await status(
    context,
    "Auth: JWT plus S2S signature on one request answers 401",
    { ...both, headers: { ...both.headers, ...bearer({}).headers } },
    401,
  );

  const lower = await context.http.send(admin(context, "GET", profile, pilot.id));
  const upper = await context.http.send(admin(context, "GET", profile, pilot.id.toUpperCase()));
  context.checks.equal("Auth: upper-case tenant UUID is accepted (200)", upper.status, 200);
  context.checks.equal(
    "Auth: upper-case tenant UUID resolves to the same canonical tenant",
    field(parseJson(upper), "profileSha256") ?? parseJson(upper),
    field(parseJson(lower), "profileSha256") ?? parseJson(lower),
  );
  const upperOther = await context.http.send(
    admin(
      context,
      "GET",
      `/v1/admin/moderation/items/${dataset.partner.sampleReviewId}`,
      pilot.id.toUpperCase(),
    ),
  );
  context.checks.equal(
    "Auth: upper-case tenant UUID cannot read another tenant's item (404)",
    upperOther.status,
    404,
  );
}

const withBom = (text: string) =>
  Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);

function sesPost(body: Buffer | string, signature: string, timestamp: string | null): HttpCall {
  return {
    method: "POST",
    path: "/v1/webhooks/mail/ses",
    headers: {
      "content-type": "application/json",
      "x-archway-ses-signature": signature,
      ...(timestamp === null ? {} : { "x-archway-ses-timestamp": timestamp }),
    },
    body,
  };
}

async function sesWebhookChecks(context: Context) {
  const { environment, dataset } = context;
  const secret = environment.secrets.sesWebhook;
  const email = "ses-recipient@example.com";
  const payload = (id: string) =>
    JSON.stringify({
      publicKey: dataset.pilot.publicKey,
      eventType: "Delivery",
      mail: { messageId: id, destination: [email] },
      delivery: { recipients: [email], timestamp: new Date().toISOString() },
    });
  for (const skew of [299, -299]) {
    const at = nowSeconds() + skew;
    const body = withBom(payload(`ses-bom-${skew}`));
    await status(
      context,
      `SES: valid signature at ${skew > 0 ? "+" : ""}${skew} s with a UTF-8 BOM answers 200`,
      sesPost(body, signSesFeedback(secret, body, at), String(at)),
      200,
    );
  }
  for (const skew of [310, -310]) {
    const at = nowSeconds() + skew;
    const body = payload(`ses-stale-${skew}`);
    await status(
      context,
      `SES: timestamp at ${skew > 0 ? "+" : ""}${skew} s answers 401`,
      sesPost(body, signSesFeedback(secret, body, at), String(at)),
      401,
    );
  }
  const now = nowSeconds();
  const body = payload("ses-negative");
  const signature = signSesFeedback(secret, body, now);
  await status(context, "SES: missing timestamp answers 401", sesPost(body, signature, null), 401);
  for (const bad of [`${now}.5`, "abc", `0${now}`, `${now}e0`, "-1"]) {
    await status(
      context,
      `SES: non-integer timestamp ${JSON.stringify(bad)} answers 401`,
      sesPost(body, signature, bad),
      401,
    );
  }
  await status(
    context,
    "SES: tampered body answers 401",
    sesPost(body.replace("ses-negative", "ses-tampered"), signature, String(now)),
    401,
  );
  await status(
    context,
    "SES: BOM-prefixed body under the signature of the bare body answers 401",
    sesPost(withBom(body), signature, String(now)),
    401,
  );
  await status(
    context,
    "SES: signature made with another secret answers 401",
    sesPost(body, signSesFeedback(randomBytes(32).toString("hex"), body, now), String(now)),
    401,
  );
}

async function buyerLink(context: Context, tenant: FixtureTenant, tag: string) {
  const { environment } = context;
  const orderId = `bb-order-${tag}-${randomUUID().slice(0, 8)}`;
  await environment.deps.requests.recordOrderCreated(tenant.id, {
    orderId,
    customerId: `bb-buyer-${tag}`,
    email: `bb-buyer-${tag}@example.com`,
    displayName: "Black Box Buyer",
    hasMarketingConsent: true,
    isTestOrder: false,
    items: [
      { lineItemId: `bb-line-${tag}`, productId: "bb-product", title: XSS_PAYLOAD, imageUrl: null },
    ],
  });
  const token = mintCollectionLinkToken(environment.config.keyring, {
    tenantId: tenant.id,
    requestId: randomUUID(),
    orderId,
  });
  const submitted = await context.http.send({
    method: "POST",
    path: `/v1/collect/${token}/submit`,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      productId: "bb-product",
      rating: 5,
      body: `Verified review ${tag} for a media upload.`,
    }),
  });
  return {
    token,
    reviewId: String(field(parseJson(submitted), "reviewId")),
    submitStatus: submitted.status,
  };
}

function openBodyStatus(
  port: number,
  path: string,
  headers: Record<string, string>,
  firstChunk: Buffer,
) {
  return new Promise<{ status: number; answeredBeforeBodyEnd: boolean }>((resolve) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path, headers });
    const timer = setTimeout(() => {
      req.destroy();
      resolve({ status: 0, answeredBeforeBodyEnd: false });
    }, 5_000);
    req.on("response", (res) => {
      clearTimeout(timer);
      res.resume();
      resolve({ status: res.statusCode ?? 0, answeredBeforeBodyEnd: true });
      req.destroy();
    });
    req.on("error", () => {});
    req.write(firstChunk);
  });
}

async function oversizedInputChecks(context: Context) {
  const { environment, checks, http } = context;
  const tenant = await createFixtureTenant(environment, "bb-inputs", "scale");
  const csvHeader =
    "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status";
  const bigRow = `big-1,101,mug,5,Great,${"x".repeat(17 * MIB)},Ana,2026-11-01T10:00:00Z,published`;
  const bigImport = admin(context, "POST", "/v1/admin/imports", tenant.id, {
    body: { format: "judgeme", payload: `${csvHeader}\n${bigRow}` },
  });
  const declared = await http.send(bigImport);
  checks.oneOf(
    "Input: >16 MiB CSV import with Content-Length answers 413 or 400",
    declared.status,
    [413, 400],
  );
  const bytes = Buffer.from(String(bigImport.body), "utf8");
  const streamed = await http.send({
    method: bigImport.method,
    path: bigImport.path,
    headers: { ...bigImport.headers, connection: "close" },
    chunks: Array.from({ length: Math.ceil(bytes.length / MIB) }, (_, i) =>
      bytes.subarray(i * MIB, (i + 1) * MIB),
    ),
  });
  checks.expect(
    "Input: >16 MiB streamed CSV import (no Content-Length) is refused with 413 or 400, or the socket is closed",
    [413, 400].includes(streamed.status) || (streamed.status === 0 && streamed.error !== null),
    `${streamed.status} ${streamed.error ?? ""}`,
  );
  await status(
    context,
    "Input: server still healthy after the oversized uploads",
    { method: "GET", path: "/healthz" },
    200,
  );

  const bomRow = `﻿${csvHeader}\nrow-1,101,mug,5,Great,${"y".repeat(MIB + 4096)},Ana,2026-11-01T10:00:00Z,published`;
  const bomImport = await http.send(
    admin(context, "POST", "/v1/admin/imports", tenant.id, {
      body: { format: "judgeme", payload: bomRow },
    }),
  );
  checks.equal(
    "Input: >1 MiB CSV row behind a BOM answers 422 invalid_content",
    { status: bomImport.status, error: field(parseJson(bomImport), "error") },
    { status: 422, error: "invalid_content" },
  );
  const imported = await environment.database.owner.query<{ n: number }>(
    "select count(*)::int as n from review where tenant_id = $1",
    [tenant.id],
  );
  checks.equal("Input: the refused imports stored zero reviews", imported.rows[0]?.n, 0);

  const starter = await createFixtureTenant(environment, "bb-video", "starter");
  const link = await buyerLink(context, starter, "video");
  checks.equal(
    "Input: verified-buyer submit for the upload fixture answers 201",
    link.submitStatus,
    201,
  );
  const mediaPath = `/v1/collect/${link.token}/reviews/${link.reviewId}/media`;
  const upload = (headers: Record<string, string>, body: Buffer, path = mediaPath): HttpCall => ({
    method: "POST",
    path,
    headers,
    body,
  });
  await status(
    context,
    "Input: unentitled video upload declared as Video/MP4 answers 402",
    upload({ "content-type": "Video/MP4" }, MP4_HEAD),
    402,
  );
  await status(
    context,
    "Input: unentitled video upload with no Content-Type answers 402",
    upload({}, MP4_HEAD),
    402,
  );
  await status(
    context,
    "Input: unentitled video upload as application/octet-stream answers 402",
    upload({ "content-type": "application/octet-stream" }, MP4_HEAD),
    402,
  );
  await status(
    context,
    "Input: unentitled WebM upload as application/octet-stream answers 402",
    upload({ "content-type": "application/octet-stream" }, WEBM_HEAD),
    402,
  );
  await status(
    context,
    "Input: unentitled video upload on the trailing-slash URL answers 402",
    upload({ "content-type": "video/mp4" }, MP4_HEAD, `${mediaPath}/`),
    402,
  );
  await status(
    context,
    "Input: unentitled sniffed video on the trailing-slash URL answers 402",
    upload({}, WEBM_HEAD, `${mediaPath}/`),
    402,
  );
  for (const [label, chunk] of [
    ["32-byte MP4", MP4_HEAD],
    ["40-byte WebM", WEBM_HEAD],
  ] as const) {
    const early = await openBodyStatus(
      environment.port,
      mediaPath,
      { "content-type": "application/octet-stream", "transfer-encoding": "chunked" },
      chunk,
    );
    checks.equal(
      `Input: ${label} first chunk is refused with 402 while the body is still open (one pull)`,
      early,
      { status: 402, answeredBeforeBodyEnd: true },
    );
  }
  const stored = await environment.database.owner.query<{ n: number }>(
    "select count(*)::int as n from review_media where tenant_id = $1",
    [starter.id],
  );
  checks.equal("Input: the refused uploads stored zero media rows", stored.rows[0]?.n, 0);
}

async function xssChecks(context: Context) {
  const { environment, checks, http } = context;
  const tenant = await createFixtureTenant(environment, "bb-xss", "scale");
  const productId = "bb-xss-product";
  const reviewId = await publishReview(environment, tenant.id, "xss", {
    productId,
    title: XSS_PAYLOAD.slice(0, 180),
    body: XSS_PAYLOAD,
    displayName: '<img src=x onerror=alert("name")>',
  });
  const pdp = await http.send({
    method: "GET",
    path: `/v1/${tenant.publicKey}/products/${productId}/reviews`,
  });
  const review = listFirst(field(parseJson(pdp), "reviews"));
  checks.equal(
    "XSS: PDP read answers 200 as JSON with nosniff",
    {
      status: pdp.status,
      type: pdp.headers["content-type"],
      nosniff: pdp.headers["x-content-type-options"],
    },
    { status: 200, type: "application/json; charset=utf-8", nosniff: "nosniff" },
  );
  checks.equal(
    "XSS: PDP JSON returns the review body as inert data, byte for byte",
    field(review, "body"),
    XSS_PAYLOAD,
  );

  const asked = await http.send({
    method: "POST",
    path: `/v1/public/${tenant.publicKey}/products/${productId}/questions`,
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.200" },
    body: JSON.stringify({ body: XSS_PAYLOAD, authorDisplayName: "<script>q</script>" }),
  });
  const questionId = String(field(parseJson(asked), "id") ?? field(parseJson(asked), "questionId"));
  checks.equal(
    "XSS: public question with the payload is accepted as text (201)",
    asked.status,
    201,
  );
  const moderated = await http.send(
    admin(context, "POST", `/v1/admin/qa/questions/${questionId}/moderate`, tenant.id, {
      body: { state: "published" },
    }),
  );
  const qa = await http.send({
    method: "GET",
    path: `/v1/public/${tenant.publicKey}/products/${productId}/qa`,
  });
  checks.equal(
    "XSS: published Q&A read answers 200 as JSON with nosniff",
    {
      moderate: moderated.status,
      status: qa.status,
      type: String(qa.headers["content-type"]).split(";")[0],
      nosniff: qa.headers["x-content-type-options"],
    },
    { moderate: 200, status: 200, type: "application/json", nosniff: "nosniff" },
  );
  checks.expect(
    "XSS: Q&A JSON carries the payload only inside a JSON string",
    JSON.stringify(parseJson(qa)).includes(JSON.stringify(XSS_PAYLOAD).slice(1, -1)),
    "payload round-trips as data",
  );

  const link = await buyerLink(context, tenant, "xss");
  const form = await http.send({
    method: "GET",
    path: `/v1/collect/${link.token}`,
    headers: { accept: "text/html" },
  });
  const html = form.body.toString("utf8");
  checks.equal(
    "XSS: collection form answers 200 text/html with CSP and frame denial",
    {
      status: form.status,
      csp: String(form.headers["content-security-policy"]).startsWith("default-src 'none'"),
      frame: form.headers["x-frame-options"],
    },
    { status: 200, csp: true, frame: "DENY" },
  );
  checks.expect(
    "XSS: collection form escapes the product title (no raw <script> or <img from the payload)",
    !html.includes('<script>alert("xss")') &&
      !html.includes("<img src=x") &&
      html.includes("&lt;script&gt;alert(&quot;xss&quot;)"),
    html.includes("&lt;script&gt;") ? "escaped" : "payload markup found",
  );

  const feed = await http.send(
    admin(context, "POST", "/v1/admin/feeds/retail_syndication/rotate", tenant.id),
  );
  const feedPath = String(field(parseJson(feed), "path"));
  const xml = await http.send({ method: "GET", path: feedPath });
  const xmlText = xml.body.toString("utf8");
  checks.equal("XSS: syndication feed answers 200", xml.status, 200);
  checks.expect(
    "XSS: syndication feed XML escapes the payload (no raw <script> or <img)",
    xmlText.includes(reviewId) &&
      !xmlText.includes("<script>") &&
      !xmlText.includes("<img src=x") &&
      xmlText.includes("&lt;script&gt;"),
    xmlText.includes("&lt;script&gt;") ? "escaped" : "payload markup found",
  );

  const item: WidgetReviewItem = {
    id: reviewId,
    subjectKind: "product",
    productId,
    rating: 4,
    title: String(field(review, "title")),
    body: String(field(review, "body")),
    authorName: String(field(review, "authorName")),
    verifiedBuyer: false,
    insiderLabel: null,
    incentiveDisclosed: false,
    language: null,
    submittedAt: String(field(review, "submittedAt")),
    replies: [],
    media: [],
  };
  const widget = renderReviewListHtml([item]);
  checks.expect(
    "XSS: widget review-list HTML built from the live API data has no raw payload markup",
    !widget.includes("<script>") &&
      !widget.includes("<img src=x") &&
      !widget.includes('onerror=alert("name")>'),
    widget.includes("&lt;script&gt;") ? "escaped" : "check output",
  );
  const jsonLd = serializeSafeJsonLd(
    buildProductReviewsJsonLd({
      productName: XSS_PAYLOAD,
      productUrl: "https://shop.example/products/x",
      productId,
      summary: { count: 1, average: 4, histogram: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 0 } },
      reviews: [item],
    }),
  );
  checks.expect(
    "XSS: JSON-LD built from the live API data has no <, > or & outside \\u escapes",
    !/[<>&]/.test(jsonLd) && jsonLd.includes("\\u003cscript\\u003e"),
    !/[<>&]/.test(jsonLd) ? "escaped" : "raw markup found",
  );
}

function listFirst(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : undefined;
}

async function rbacChecks(context: Context) {
  const { environment, checks, http } = context;
  const { deps } = environment;
  const target = {
    partner: "walmart",
    channel: "retail_syndication",
    transport: "https_push",
    endpointUrl: "https://walmart.rbac.loadtest.invalid/reviews",
  };
  const group = { groupKey: "rbac-mugs", scope: "sku_family", title: "Mugs" };
  const program = {
    enabled: true,
    rewardType: "percentage_off",
    rewardValue: 10,
    codePrefix: "THANKS",
    expiresInDays: 30,
    requireMedia: false,
    disclosureText: "Equal thank-you coupon for every 1-5 star review.",
  };
  const csv = [
    "id,product_id,product_handle,rating,title,body,reviewer_name,review_date,status",
    "rb-1,101,mug,5,Great,Keeps tea warm all day,Ana,2026-11-01T10:00:00Z,published",
  ].join("\n");
  const fresh = () => createFixtureTenant(environment, "bb-rbac", "scale");
  const share = async (ownerId: string, targetId: string) => {
    await deps.productGroups.upsertGroup(ownerId, group);
    return deps.productGroups.grantShare(ownerId, {
      groupKey: group.groupKey,
      targetTenantId: targetId,
      targetProductId: "their-mug",
    });
  };
  interface Route {
    readonly route: string;
    readonly method: string;
    readonly lead: number;
    readonly setup: (tenantId: string) => Promise<{ path: string; body?: unknown }>;
  }
  const routes: readonly Route[] = [
    {
      route: "POST /v1/admin/billing/subscribe",
      method: "POST",
      lead: 201,
      setup: async () => ({
        path: "/v1/admin/billing/subscribe",
        body: { planTier: "growth", returnUrl: "https://reviews-admin.example.com/billing/return" },
      }),
    },
    {
      route: "POST /v1/admin/outbound-webhooks",
      method: "POST",
      lead: 201,
      setup: async () => ({
        path: "/v1/admin/outbound-webhooks",
        body: { url: "https://hooks.rbac.loadtest.invalid/reviews", topics: ["review.published"] },
      }),
    },
    {
      route: "DELETE /v1/admin/outbound-webhooks/:id",
      method: "DELETE",
      lead: 200,
      setup: async (tenantId) => {
        const created = await deps.outboundWebhooks.createEndpoint(
          tenantId,
          { url: "https://hooks.rbac.loadtest.invalid/reviews", topics: ["review.published"] },
          LEAD,
        );
        return { path: `/v1/admin/outbound-webhooks/${created.endpoint.id}` };
      },
    },
    {
      route: "POST /v1/admin/profile/apply",
      method: "POST",
      lead: 200,
      setup: async (tenantId) => {
        const exported = await deps.core.exportProfile(tenantId);
        const plan = await deps.core.planProfile(tenantId, exported.profile);
        return {
          path: "/v1/admin/profile/apply",
          body: {
            proposal: exported.profile,
            expectedVersion: exported.version,
            planHash: plan.planHash,
          },
        };
      },
    },
    {
      route: "PUT /v1/admin/syndication/targets",
      method: "PUT",
      lead: 200,
      setup: async () => ({ path: "/v1/admin/syndication/targets", body: target }),
    },
    {
      route: "POST /v1/admin/syndication/targets/:id/disable",
      method: "POST",
      lead: 200,
      setup: async (tenantId) => {
        const created = await deps.retailSyndicationDelivery.upsertTarget(tenantId, target);
        return { path: `/v1/admin/syndication/targets/${created.id}/disable`, body: {} };
      },
    },
    {
      route: "PUT /v1/admin/incentives/program",
      method: "PUT",
      lead: 200,
      setup: async () => ({ path: "/v1/admin/incentives/program", body: program }),
    },
    {
      route: "POST /v1/admin/feeds/:channel/rotate",
      method: "POST",
      lead: 200,
      setup: async () => ({ path: "/v1/admin/feeds/google_v2_4/rotate" }),
    },
    {
      route: "POST /v1/admin/imports",
      method: "POST",
      lead: 200,
      setup: async () => ({ path: "/v1/admin/imports", body: { format: "judgeme", payload: csv } }),
    },
    {
      route: "POST /v1/admin/product-groups",
      method: "POST",
      lead: 200,
      setup: async () => ({ path: "/v1/admin/product-groups", body: group }),
    },
    {
      route: "POST /v1/admin/product-groups/:groupId/members",
      method: "POST",
      lead: 200,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, group);
        return {
          path: `/v1/admin/product-groups/${group.groupKey}/members`,
          body: { members: [{ productId: "mug-blue" }] },
        };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/:groupId/members/:productId",
      method: "DELETE",
      lead: 200,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, group);
        await deps.productGroups.addMembers(tenantId, group.groupKey, [{ productId: "mug-blue" }]);
        return { path: `/v1/admin/product-groups/${group.groupKey}/members/mug-blue` };
      },
    },
    {
      route: "POST /v1/admin/product-groups/:groupId/shares",
      method: "POST",
      lead: 201,
      setup: async (tenantId) => {
        await deps.productGroups.upsertGroup(tenantId, group);
        return {
          path: `/v1/admin/product-groups/${group.groupKey}/shares`,
          body: { targetTenantId: (await fresh()).id, targetProductId: "their-mug" },
        };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/:groupId/shares/:shareId",
      method: "DELETE",
      lead: 200,
      setup: async (tenantId) => {
        const granted = await share(tenantId, (await fresh()).id);
        return { path: `/v1/admin/product-groups/${group.groupKey}/shares/${granted.id}` };
      },
    },
    {
      route: "POST /v1/admin/product-groups/incoming-shares/:shareId/accept",
      method: "POST",
      lead: 200,
      setup: async (tenantId) => {
        const granted = await share((await fresh()).id, tenantId);
        return { path: `/v1/admin/product-groups/incoming-shares/${granted.id}/accept` };
      },
    },
    {
      route: "DELETE /v1/admin/product-groups/incoming-shares/:shareId",
      method: "DELETE",
      lead: 200,
      setup: async (tenantId) => {
        const granted = await share((await fresh()).id, tenantId);
        return { path: `/v1/admin/product-groups/incoming-shares/${granted.id}` };
      },
    },
  ];
  const matrix: Record<string, { moderator: number; lead: number }> = {};
  for (const route of routes) {
    const tenant = await fresh();
    const { path, body } = await route.setup(tenant.id);
    const options = body === undefined ? {} : { body };
    const refused = await http.send(
      admin(context, route.method, path, tenant.id, { ...options, role: "moderator" }),
    );
    const allowed = await http.send(admin(context, route.method, path, tenant.id, options));
    matrix[route.route] = { moderator: refused.status, lead: allowed.status };
    checks.equal(
      `RBAC: ${route.route} answers 403 to a moderator and ${route.lead} to a lead`,
      {
        moderator: refused.status,
        error: field(parseJson(refused), "error"),
        lead: allowed.status,
      },
      { moderator: 403, error: "actor_not_allowed", lead: route.lead },
    );
  }
  const reader = await fresh();
  const reads: Record<string, number> = {};
  for (const path of [
    "/v1/admin/billing/subscription",
    "/v1/admin/outbound-webhooks",
    "/v1/admin/syndication/targets",
    "/v1/admin/incentives/program",
    "/v1/admin/product-groups",
    "/v1/admin/product-groups/incoming-shares",
    "/v1/admin/profile",
    "/v1/admin/moderation/queue",
  ]) {
    reads[path] = (
      await http.send(admin(context, "GET", path, reader.id, { role: "moderator" }))
    ).status;
  }
  checks.expect(
    "RBAC: read routes beside the lead-only writes stay open to a moderator (200)",
    Object.values(reads).every((code) => code === 200),
    reads,
  );
  return { matrix, moderatorReads: reads };
}

async function planMatrixChecks(context: Context) {
  const { environment, checks, http } = context;
  const { deps, secrets } = environment;
  const plans: readonly PlanName[] = ["starter", "growth", "scale", "cancelled"];
  const expected: Readonly<Record<string, Readonly<Record<PlanName, number | string>>>> = {
    "GET public PDP reviews": { starter: 200, growth: 200, scale: 200, cancelled: 200 },
    "POST shopify-render blocks": {
      starter: "200 empty",
      growth: "200 blocks",
      scale: "200 blocks",
      cancelled: "200 empty",
    },
    "POST /v1/admin/experiments/rollup": { starter: 402, growth: 200, scale: 200, cancelled: 402 },
    "POST /v1/admin/product-groups": { starter: 402, growth: 200, scale: 200, cancelled: 402 },
    "POST public question": { starter: 404, growth: 201, scale: 201, cancelled: 404 },
    "POST /v1/admin/feeds/meta_commerce/rotate": {
      starter: 402,
      growth: 200,
      scale: 200,
      cancelled: 402,
    },
    "PUT /v1/admin/syndication/targets (retail)": {
      starter: 402,
      growth: 402,
      scale: 200,
      cancelled: 402,
    },
    "POST video upload": { starter: "402", growth: "not 402", scale: "not 402", cancelled: "402" },
  };
  const observed: Record<string, Record<string, number | string>> = {};
  const put = (row: string, plan: PlanName, value: number | string) => {
    observed[row] = { ...observed[row], [plan]: value };
  };
  for (const plan of plans) {
    const tenant = await createFixtureTenant(environment, `bb-plan-${plan}`, "scale");
    const exported = await deps.core.exportProfile(tenant.id);
    const profile = { ...exported.profile, checkoutCro: checkoutCroProfile() };
    await deps.core.applyProfile(
      tenant.id,
      profile,
      await deps.core.planProfile(tenant.id, profile),
      LEAD,
    );
    await publishReview(environment, tenant.id, `plan-${plan}`, {
      productId: "plan-product",
      rating: 5,
    });
    const link = await buyerLink(context, tenant, `plan-${plan}`);
    await setPlan(environment, tenant.id, plan);

    put(
      "GET public PDP reviews",
      plan,
      (
        await http.send({
          method: "GET",
          path: `/v1/${tenant.publicKey}/products/plan-product/reviews`,
        })
      ).status,
    );
    const render = await http.send(
      shopifyRenderCall({
        clientId: secrets.shopifyClientId,
        clientSecret: secrets.shopifyClientSecret,
        shopDomain: tenant.shopKey,
        cart: { slot: CHECKOUT_SLOT, cartToken: `plan-cart-${plan}`, productId: "plan-product" },
      }),
    );
    const blocks = field(parseJson(render), "blocks");
    put(
      "POST shopify-render blocks",
      plan,
      `${render.status} ${Array.isArray(blocks) && blocks.length > 0 ? "blocks" : "empty"}`,
    );
    put(
      "POST /v1/admin/experiments/rollup",
      plan,
      (await http.send(admin(context, "POST", "/v1/admin/experiments/rollup", tenant.id))).status,
    );
    put(
      "POST /v1/admin/product-groups",
      plan,
      (
        await http.send(
          admin(context, "POST", "/v1/admin/product-groups", tenant.id, {
            body: { groupKey: "plan-group", scope: "sku_family", title: "Plan group" },
          }),
        )
      ).status,
    );
    put(
      "POST public question",
      plan,
      (
        await http.send({
          method: "POST",
          path: `/v1/public/${tenant.publicKey}/products/plan-product/questions`,
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.210" },
          body: JSON.stringify({ body: "Does the plan matrix allow this question?" }),
        })
      ).status,
    );
    put(
      "POST /v1/admin/feeds/meta_commerce/rotate",
      plan,
      (await http.send(admin(context, "POST", "/v1/admin/feeds/meta_commerce/rotate", tenant.id)))
        .status,
    );
    put(
      "PUT /v1/admin/syndication/targets (retail)",
      plan,
      (
        await http.send(
          admin(context, "PUT", "/v1/admin/syndication/targets", tenant.id, {
            body: {
              partner: "walmart",
              channel: "retail_syndication",
              transport: "https_push",
              endpointUrl: "https://walmart.plan.loadtest.invalid/reviews",
            },
          }),
        )
      ).status,
    );
    const video = await http.send({
      method: "POST",
      path: `/v1/collect/${link.token}/reviews/${link.reviewId}/media`,
      headers: { "content-type": "video/mp4" },
      body: MP4_HEAD,
    });
    put(
      "POST video upload",
      plan,
      video.status === 402
        ? "402"
        : video.status > 0 && video.status < 500
          ? "not 402"
          : (video.error ?? String(video.status)),
    );
  }
  for (const [row, byPlan] of Object.entries(expected)) {
    checks.equal(
      `Plan matrix: ${row} (starter/growth/scale/cancelled)`,
      plans.map((plan) => observed[row]?.[plan]),
      plans.map((plan) => byPlan[plan]),
    );
  }
  return observed;
}

async function gdprRemovalChecks(context: Context) {
  const { environment, checks, http } = context;
  const { deps, outbound } = environment;
  const tenant = await createFixtureTenant(environment, "bb-gdpr", "scale");
  const first = await publishReview(environment, tenant.id, "gdpr-1");
  const second = await publishReview(environment, tenant.id, "gdpr-2");
  await publishReview(environment, tenant.id, "gdpr-3");
  const targetIds: string[] = [];
  for (const partner of ["walmart", "powerreviews"]) {
    const created = await http.send(
      admin(context, "PUT", "/v1/admin/syndication/targets", tenant.id, {
        body: {
          partner,
          channel: "retail_syndication",
          transport: "https_push",
          endpointUrl: `https://${partner}.gdpr.loadtest.invalid/reviews`,
        },
      }),
    );
    targetIds.push(String(field(parseJson(created), "target", "id")));
  }
  const snapshot = await deps.retailSyndicationDelivery.enqueueDelivery(
    tenant.id,
    targetIds[0] ?? "",
    { batchKey: "nightly-1" },
  );
  const sent = () =>
    outbound.syndication
      .filter((entry) => entry.url.hostname.endsWith(".gdpr.loadtest.invalid"))
      .map((entry) => `${entry.url.hostname.split(".")[0]} ${entry.headers["x-archway-batch-key"]}`)
      .toSorted();
  const snapshotStatus = async () =>
    (await deps.retailSyndicationDelivery.listDeliveries(tenant.id)).find(
      (entry) => entry.id === snapshot.deliveryId,
    )?.status;

  await setPlan(environment, tenant.id, "cancelled");
  const refused = await http.send(
    admin(context, "PUT", "/v1/admin/syndication/targets", tenant.id, {
      body: {
        partner: "target",
        channel: "retail_syndication",
        transport: "https_push",
        endpointUrl: "https://target.gdpr.loadtest.invalid/reviews",
      },
    }),
  );
  checks.equal(
    "GDPR: a cancelled tenant cannot add a syndication target (402)",
    refused.status,
    402,
  );
  await deps.core.eraseReview(tenant.id, first);
  await environment.worker.runTick();
  await environment.worker.runTick();
  checks.equal(
    "GDPR: a cancelled tenant's erasure removal still reaches Walmart and PowerReviews",
    sent(),
    [`powerreviews removal#erase:${first}`, `walmart removal#erase:${first}`],
  );
  checks.equal(
    "GDPR: the cancelled tenant's queued snapshot stays held",
    await snapshotStatus(),
    "pending",
  );

  const lookupErrors: string[] = [];
  const outage = createRetailSyndicationDeliveryService({
    pool: environment.appPool,
    clock: deps.clock,
    keyring: environment.config.keyring,
    syndicationFeed: deps.syndicationFeed,
    resolveHostIps: async () => [PUBLIC_PARTNER_IP],
    transportImpl: async (outgoing) => {
      outbound.syndication.push(outgoing);
      return { status: 200 };
    },
    getEntitlements: async () => {
      throw new Error("billing_unavailable");
    },
    onEntitlementsError: (error) =>
      lookupErrors.push(error instanceof Error ? error.message : "unknown"),
  });
  await deps.core.eraseReview(tenant.id, second);
  const report = await outage.dispatchDueDeliveries(tenant.id);
  checks.equal(
    "GDPR: removals still dispatch while the billing lookup throws",
    {
      claimed: report.claimed,
      delivered: report.delivered,
      lookupErrors: [...new Set(lookupErrors)],
    },
    { claimed: 2, delivered: 2, lookupErrors: ["billing_unavailable"] },
  );
  checks.equal(
    "GDPR: both partners received the second removal during the billing outage",
    sent().filter((entry) => entry.endsWith(second)),
    [`powerreviews removal#erase:${second}`, `walmart removal#erase:${second}`],
  );
  checks.equal(
    "GDPR: the snapshot is still held during the billing outage",
    await snapshotStatus(),
    "pending",
  );
  return { sent: sent(), report };
}

export async function runBlackboxSuite(
  environment: Environment,
  dataset: Dataset,
): Promise<SuiteResult> {
  const started = performance.now();
  const checks = new Checks();
  const http = createHttpClient(environment.port, 8);
  const context: Context = { environment, dataset, http, checks };
  const metrics: Record<string, unknown> = {};
  const run = async (name: string, work: () => Promise<unknown>) => {
    try {
      const result = await work();
      if (isObject(result)) metrics[name] = result;
    } catch (error) {
      checks.expect(
        `${name}: ran to completion`,
        false,
        error instanceof Error ? error.message : error,
      );
    }
  };
  await run("authentication", () => authenticationChecks(context));
  await run("sesWebhook", () => sesWebhookChecks(context));
  await run("oversizedInputs", () => oversizedInputChecks(context));
  await run("xss", () => xssChecks(context));
  await run("rbac", () => rbacChecks(context));
  await run("planMatrix", () => planMatrixChecks(context));
  await run("gdprRemovals", () => gdprRemovalChecks(context));
  http.close();
  checks.equal(
    "Outbound guard: no non-loopback fetch attempted",
    environment.outbound.blockedFetches,
    [],
  );
  return {
    id: "blackbox",
    title: "Suite 3: live black-box HTTP adversarial and negative verification",
    checks: checks.list,
    durationMs: Math.round(performance.now() - started),
    metrics,
  };
}
