import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCollectionHandler, isMediaUploadPath } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { createCollectionService } from "../../src/service/collection.ts";
import { createCustomQuestionService } from "../../src/service/custom-questions.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const APP = "https://reviews.example.com";
const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");

function minimalJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x0a, 0x00, 0x0a, 0x01, 0x01, 0x11, 0x00, 0xff,
    0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xab, 0xff, 0xd9,
  ]);
}

const QUESTIONS = [
  {
    kind: "single_choice",
    attributeKey: "fit",
    label: "How does it fit?",
    required: true,
    options: ["Small", "True to size", "Large"],
  },
  {
    kind: "scale_1_5",
    attributeKey: "comfort",
    label: "Comfort",
    helpText: "From first wear.",
    lowLabel: "Stiff",
    midLabel: "Fine",
    highLabel: "Cloud-like",
  },
  {
    kind: "multi_choice",
    attributeKey: "uses",
    label: "What do you use it for?",
    options: ["Running", "Walking", "Gym"],
    maxSelections: 2,
  },
  {
    kind: "profile_attribute",
    attributeKey: "height",
    label: "Your height",
    options: ["Under 160 cm", "160-180 cm", "Over 180 cm"],
  },
  {
    kind: "single_choice",
    attributeKey: "lid",
    label: "Does the lid seal?",
    required: true,
    options: ["Yes", "No"],
    scope: "products",
    productIds: ["prod-mug"],
  },
] as const;

const VALID_ANSWERS = {
  fit: "true to size",
  comfort: 4,
  uses: ["Gym", "Running"],
  height: "160-180 cm",
};

async function created(res: Response) {
  expect(res.status).toBe(201);
  return (await res.json()) as { reviewId: string; state: string; uploadToken: string };
}

describe("on-site and hosted-form custom answers and on-site uploads", () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(() => w.close());

  async function setup(shop: string) {
    const tenant = await w.tenant(shop);
    const plan = await w.core.planProfile(tenant.id, {
      schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
      requestPolicy: { enabled: true, senderName: "Shop", postalAddress: "1 Main St" },
    });
    await w.core.applyProfile(tenant.id, plan.desired, plan, lead);
    const questions = createCustomQuestionService({ pool: w.pool, clock: w.clock, keyring });
    for (const question of QUESTIONS) await questions.create(tenant.id, question, lead);
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
      mailProvider: new CaptureMailProvider(),
      senderHmacSecret: "sender-secret-collect-32bytes!!!",
      appBaseUrl: APP,
    });
    const collection = createCollectionService({
      pool: w.pool,
      clock: w.clock,
      keyring,
      core: w.core,
    });
    const handler = createCollectionHandler({ collection, requests });

    const submitOnsite = (body: Record<string, unknown>) =>
      handler(
        new Request(`${APP}/v1/${tenant.publicKey}/reviews`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
          body: JSON.stringify({
            productId: "prod-shoe",
            rating: 5,
            body: "Light and comfortable on long walks.",
            ...body,
          }),
        }),
      );
    const upload = (
      reviewId: string,
      token: string | null,
      options: { publicKey?: string; contentType?: string } = {},
    ) =>
      handler(
        new Request(
          `${APP}/v1/${options.publicKey ?? tenant.publicKey}/reviews/${reviewId}/media`,
          {
            method: "POST",
            headers: {
              "content-type": options.contentType ?? "image/jpeg",
              ...(token === null ? {} : { "x-upload-token": token }),
            },
            body: minimalJpeg(),
          },
        ),
      );
    const answersOf = async (reviewId: string) =>
      (
        await w.pool.query<{ key: string; value: string; scale: number | null }>(
          `select attribute_key as key, value_text as value, numeric_scale as scale
           from review_attribute where tenant_id = $1 and review_id = $2 order by attribute_key`,
          [tenant.id, reviewId],
        )
      ).rows;
    const reviewCount = async () =>
      (
        await w.pool.query<{ n: number }>(
          "select count(*)::int as n from review where tenant_id = $1",
          [tenant.id],
        )
      ).rows[0]!.n;
    const mintLink = async (orderId: string) => {
      await requests.recordOrderCreated(tenant.id, {
        orderId,
        customerId: `cust-${orderId}`,
        email: `${orderId}@example.com`,
        displayName: "Pat",
        hasMarketingConsent: true,
        isTestOrder: false,
        items: [
          { lineItemId: "li-shoe", productId: "prod-shoe", title: "Trail shoe", imageUrl: null },
          { lineItemId: "li-mug", productId: "prod-mug", title: "Travel mug", imageUrl: null },
        ],
      });
      await requests.handleFulfillmentDelivered(tenant.id, orderId);
      return requests.mintLinkForOrder(tenant.id, orderId)!;
    };
    return { tenant, handler, submitOnsite, upload, answersOf, reviewCount, mintLink };
  }

  it("persists valid on-site answers with the review and returns an upload token", async () => {
    const t = await setup("cq-onsite-ok");
    const body = await created(await t.submitOnsite({ customAnswers: VALID_ANSWERS }));
    expect(body.state).toBe("pending");
    expect(typeof body.uploadToken).toBe("string");
    const { rows } = await w.pool.query<{ state: string }>(
      "select state from review where tenant_id = $1 and id = $2",
      [t.tenant.id, body.reviewId],
    );
    expect(rows[0]!.state).toBe("pending");
    expect(await t.answersOf(body.reviewId)).toEqual([
      { key: "comfort", value: "Fine – Cloud-like", scale: 4 },
      { key: "fit", value: "True to size", scale: null },
      { key: "height", value: "160-180 cm", scale: null },
      { key: "uses", value: JSON.stringify(["Running", "Gym"]), scale: null },
    ]);
  });

  it("refuses invalid on-site answers with 400 and writes no review", async () => {
    const t = await setup("cq-onsite-bad");
    const cases: readonly [unknown, readonly { attributeKey: string; code: string }[]][] = [
      [
        { comfort: 6, uses: ["Running", "Walking", "Gym"] },
        [
          { attributeKey: "fit", code: "required_answer_missing" },
          { attributeKey: "comfort", code: "scale_out_of_range" },
          { attributeKey: "uses", code: "too_many_selections" },
        ],
      ],
      [
        { fit: "Huge", lid: "Yes" },
        [
          { attributeKey: "lid", code: "unknown_attribute_key" },
          { attributeKey: "fit", code: "invalid_option" },
        ],
      ],
      [["fit"], [{ attributeKey: "*", code: "invalid_value_type" }]],
    ];
    for (const [customAnswers, issues] of cases) {
      const res = await t.submitOnsite({ customAnswers });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; issues: unknown[] };
      expect(body.error).toBe("invalid_custom_answers");
      expect(body.issues).toEqual(expect.arrayContaining(issues as unknown[]));
      expect(body.issues).toHaveLength(issues.length);
    }
    expect(await t.reviewCount()).toBe(0);
  });

  it("takes an upload with the token as a pending media row", async () => {
    const t = await setup("cq-upload-ok");
    const { reviewId, uploadToken } = await created(
      await t.submitOnsite({ customAnswers: VALID_ANSWERS }),
    );
    const res = await t.upload(reviewId, uploadToken);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { mediaId: string; status: string };
    expect(body).toEqual({ mediaId: expect.any(String), status: "pending" });
    const { rows } = await w.pool.query<{ status: string; review: string }>(
      "select status, review_id as review from review_media where tenant_id = $1 and id = $2",
      [t.tenant.id, body.mediaId],
    );
    expect(rows).toEqual([{ status: "pending", review: reviewId }]);
  });

  it("refuses a missing token, another review's token, and another tenant's token with 401", async () => {
    const t = await setup("cq-upload-scope");
    const other = await setup("cq-upload-scope-other");
    const first = await created(await t.submitOnsite({ customAnswers: VALID_ANSWERS }));
    const second = await created(await t.submitOnsite({ customAnswers: VALID_ANSWERS }));
    const foreign = await created(await other.submitOnsite({ customAnswers: VALID_ANSWERS }));

    expect((await t.upload(second.reviewId, null)).status).toBe(401);
    expect((await t.upload(second.reviewId, first.uploadToken)).status).toBe(401);
    expect((await t.upload(second.reviewId, `${second.uploadToken}x`)).status).toBe(401);
    // Tenant B's genuine token, presented on tenant A's public key.
    expect((await t.upload(foreign.reviewId, foreign.uploadToken)).status).toBe(401);
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review_media where tenant_id = any($1::uuid[])",
      [[t.tenant.id, other.tenant.id]],
    );
    expect(rows[0]!.n).toBe(0);
    expect((await t.upload(second.reviewId, second.uploadToken)).status).toBe(201);
  });

  it("refuses an expired token with 401", async () => {
    const t = await setup("cq-upload-expired");
    const { reviewId, uploadToken } = await created(
      await t.submitOnsite({ customAnswers: VALID_ANSWERS }),
    );
    const now = w.clock.now().toISOString();
    w.clock.advance(31 * 60 * 1000);
    try {
      expect((await t.upload(reviewId, uploadToken)).status).toBe(401);
    } finally {
      w.clock.set(now);
    }
    expect((await t.upload(reviewId, uploadToken)).status).toBe(201);
  });

  it("answers 404 for an inactive tenant and a rejected review, and 415 for a non-media type", async () => {
    const t = await setup("cq-upload-states");
    const rejected = await created(await t.submitOnsite({ customAnswers: VALID_ANSWERS }));
    await w.pool.query("update review set state = 'rejected' where tenant_id = $1 and id = $2", [
      t.tenant.id,
      rejected.reviewId,
    ]);
    expect((await t.upload(rejected.reviewId, rejected.uploadToken)).status).toBe(404);

    const live = await created(await t.submitOnsite({ customAnswers: VALID_ANSWERS }));
    const pdf = await t.upload(live.reviewId, live.uploadToken, {
      contentType: "application/pdf",
    });
    expect(pdf.status).toBe(415);

    await w.pool.query("update tenant set uninstalled_at = $2 where id = $1", [
      t.tenant.id,
      w.clock.now(),
    ]);
    expect((await t.upload(live.reviewId, live.uploadToken)).status).toBe(404);
    const { rows } = await w.pool.query<{ n: number }>(
      "select count(*)::int as n from review_media where tenant_id = $1",
      [t.tenant.id],
    );
    expect(rows[0]!.n).toBe(0);
  });

  it("streams on-site upload bodies past the JSON cap, like collection-link uploads", () => {
    expect(isMediaUploadPath("/v1/pk_live/reviews/2b1c/media")).toBe(true);
    expect(isMediaUploadPath("/v1/collect/tok/reviews/2b1c/media")).toBe(true);
    expect(isMediaUploadPath("/v1/collect/tok/media")).toBe(true);
    expect(isMediaUploadPath("/v1/admin/reviews/2b1c/media")).toBe(false);
    expect(isMediaUploadPath("/v1/pk_live/reviews")).toBe(false);
  });

  it("renders the questions asked on the selected item in the hosted form", async () => {
    const t = await setup("cq-form-render");
    const token = await t.mintLink("ord-render");
    const page = (productId: string) =>
      t.handler(
        new Request(`${APP}/v1/collect/${token}?productId=${productId}`, {
          headers: { accept: "text/html" },
        }),
      );
    const html = await (await page("prod-shoe")).text();
    const fieldset = (key: string) =>
      new RegExp(`<fieldset class="cq" id="cq-${key}"[^>]*>`).exec(html)?.[0] ?? "";

    expect(fieldset("fit")).toContain('data-required="1"');
    expect(fieldset("fit")).not.toContain("hidden");
    expect(html).toContain("<legend>How does it fit?</legend>");
    expect(html).toContain('name="cq-fit" value="True to size"');
    expect(html).toContain('<p class="hint" id="cq-comfort-help">From first wear.</p>');
    expect(html).toContain('<span class="vh">1, Stiff</span>');
    expect(html).toContain('<span class="vh">5, Cloud-like</span>');
    expect(html).toContain('Comfort <span class="opt">(optional)</span>');
    expect(fieldset("uses")).toContain('data-max="2"');
    expect(html).toContain('type="checkbox" name="cq-uses" value="Gym"');
    expect(html).toContain('<p class="hint" id="cq-uses-max">Choose up to 2.</p>');
    expect(html).toContain('type="radio" name="cq-height" value="Over 180 cm"');
    expect(html).toContain('<p class="err" id="cq-fit-error" role="alert" hidden></p>');
    // The mug-only question is on the page for the script but hidden while the shoe is picked.
    expect(fieldset("lid")).toContain(" hidden");
    expect(fieldset("lid")).toContain('data-products="[&quot;prod-mug&quot;]"');

    const mug = await (await page("prod-mug")).text();
    expect(/<fieldset class="cq" id="cq-lid"[^>]*>/.exec(mug)![0]).not.toContain("hidden");
  });

  it("writes the custom-question hint and error messages in the page language", async () => {
    const t = await setup("cq-form-locale");
    const token = await t.mintLink("ord-locale");
    const html = await (
      await t.handler(
        new Request(`${APP}/v1/collect/${token}?productId=prod-shoe&lang=es`, {
          headers: { accept: "text/html" },
        }),
      )
    ).text();
    expect(html).toContain('<html lang="es"');
    expect(html).toContain('<p class="hint" id="cq-uses-max">Elige hasta 2.</p>');
    expect(html).not.toContain("Choose up to 2.");
    const i18n = /<script type="application\/json" id="form-i18n">([\s\S]*?)<\/script>/.exec(html);
    const messages = JSON.parse(i18n![1]!) as {
      answerSummary: string;
      answerErrors: Record<string, string>;
    };
    expect(messages.answerSummary).toBe("Revisa tus respuestas a las preguntas.");
    expect(messages.answerErrors).toEqual({
      required_answer_missing: "Responde a esta pregunta.",
      invalid_option: "Elige una de las opciones que se muestran.",
      scale_out_of_range: "Elige un valor del 1 al 5.",
      too_many_selections: "Elige menos opciones.",
      other: "Revisa esta respuesta.",
    });
  });

  it("persists hosted-form answers and refuses a missing required answer without a review", async () => {
    const t = await setup("cq-form-submit");
    const token = await t.mintLink("ord-submit");
    const submit = (productId: string, customAnswers: unknown) =>
      t.handler(
        new Request(`${APP}/v1/collect/${token}/submit`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            productId,
            rating: 4,
            body: "Keeps coffee hot all morning.",
            customAnswers,
          }),
        }),
      );

    const missing = await submit("prod-mug", { fit: "Small" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({
      error: "invalid_custom_answers",
      issues: [{ attributeKey: "lid", code: "required_answer_missing" }],
    });
    expect(await t.reviewCount()).toBe(0);

    const ok = await submit("prod-mug", { fit: "Small", lid: "yes" });
    expect(ok.status).toBe(201);
    const { reviewId } = (await ok.json()) as { reviewId: string };
    expect(await t.answersOf(reviewId)).toEqual([
      { key: "fit", value: "Small", scale: null },
      { key: "lid", value: "Yes", scale: null },
    ]);

    // A refused revision rolls back with its answers: the review keeps revision 1 and its answers.
    const refused = await submit("prod-mug", { lid: "No" });
    expect(refused.status).toBe(400);
    const revisionOf = async (id: string) =>
      (
        await w.pool.query<{ n: number }>(
          "select current_revision as n from review where tenant_id = $1 and id = $2",
          [t.tenant.id, id],
        )
      ).rows[0]!.n;
    expect(await revisionOf(reviewId)).toBe(1);
    expect((await t.answersOf(reviewId)).map((row) => row.value)).toEqual(["Small", "Yes"]);

    // A valid revision replaces the answers.
    const shoe = await submit("prod-shoe", { fit: "Small" });
    expect(shoe.status).toBe(201);
    const shoeId = ((await shoe.json()) as { reviewId: string }).reviewId;
    const revised = await submit("prod-shoe", { fit: "Large", comfort: 2 });
    expect(revised.status).toBe(200);
    expect(await revisionOf(shoeId)).toBe(2);
    expect(await t.answersOf(shoeId)).toEqual([
      { key: "comfort", value: "Stiff – Fine", scale: 2 },
      { key: "fit", value: "Large", scale: null },
    ]);
  });
});
