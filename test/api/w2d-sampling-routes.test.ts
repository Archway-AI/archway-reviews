import { CaptureMailProvider } from "@archwayai/sender-port";
import { Window } from "happy-dom";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminSamplingHandler, createPublicSamplingHandler } from "../../src/api/sampling.ts";
import type { Actor } from "../../src/domain/actor.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { REVIEWS_PROFILE_SCHEMA_VERSION } from "../../src/domain/reviews-profile.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT } from "../../src/domain/sampling.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createSamplingService, type SamplingService } from "../../src/service/sampling.ts";
import { agent, createWorld, DAY, lead, moderator, type World } from "../support/world.ts";

const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
const SENDER_SECRET = "sampling-routes-secret-32bytes!!";
const ORIGIN = "https://reviews.example.com";

class HtmlCapture extends CaptureMailProvider {
  readonly htmls: string[] = [];
  override async sendRaw(payload: Parameters<CaptureMailProvider["sendRaw"]>[0]) {
    this.htmls.push(payload.html);
    return super.sendRaw(payload);
  }
}

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

async function setup() {
  const { id: tenantId } = await w.tenant();
  const proposal = {
    schemaVersion: REVIEWS_PROFILE_SCHEMA_VERSION,
    requestPolicy: {
      enabled: true,
      delayBasis: "delivered",
      delayDays: 7,
      fallbackDays: 14,
      reminders: 0,
      reminderDelayDays: 7,
      dedupWindowDays: 7,
      consentMode: "subscribed_only",
      senderName: "Route Store",
      senderDomain: "mail.route-store.example.com",
      postalAddress: "100 Main St, Austin, TX 78701",
      senderAdapter: "capture",
    },
  };
  await w.core.applyProfile(tenantId, proposal, await w.core.planProfile(tenantId, proposal), lead);
  const mail = new HtmlCapture();
  const requests = createRequestService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    mailProvider: mail,
    senderHmacSecret: SENDER_SECRET,
    appBaseUrl: ORIGIN,
  });
  const sampling: SamplingService = createSamplingService({
    pool: w.pool,
    clock: w.clock,
    keyring,
    core: w.core,
    sender: requests.sender,
    appBaseUrl: ORIGIN,
    senderHmacSecret: SENDER_SECRET,
  });
  const admin = async (path: string, method = "GET", body?: unknown, actor: Actor | null = lead) =>
    createAdminSamplingHandler({
      sampling,
      authenticate: async () => actor && { tenantId, actor },
    })(
      new Request(`${ORIGIN}/v1/admin/sampling/${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const publicCall = (token: string, method = "GET", body?: unknown, accept?: string) =>
    createPublicSamplingHandler({ sampling })(
      new Request(`${ORIGIN}/v1/sample/${token}`, {
        method,
        headers: { ...(accept ? { accept } : {}), "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { tenantId, sampling, mail, admin, publicCall };
}

const campaignBody = {
  name: "Route seeding",
  productIds: ["prod-s"],
  disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
  inviteDelayDays: 1,
};

describe("admin sampling routes", () => {
  it("requires sign-in, and a lead for every write", async () => {
    const { admin } = await setup();
    expect((await admin("campaigns", "GET", undefined, null)).status).toBe(401);
    expect((await admin("campaigns", "POST", campaignBody, moderator)).status).toBe(403);
    expect((await admin("campaigns", "POST", campaignBody, agent)).status).toBe(403);
    expect((await admin("campaigns", "POST", campaignBody)).status).toBe(201);
    expect((await admin("campaigns", "GET", undefined, moderator)).status).toBe(200);
  });

  it("refuses a rating gate with 400 and runs the lifecycle", async () => {
    const { admin } = await setup();
    const gated = await admin("campaigns", "POST", { ...campaignBody, minRating: 4 });
    expect(gated.status).toBe(400);
    expect(await gated.json()).toMatchObject({ error: "unknown_field" });

    const created = (await (await admin("campaigns", "POST", campaignBody)).json()) as {
      id: string;
    };
    expect((await admin(`campaigns/${created.id}/complete`, "POST")).status).toBe(409);
    const activated = await admin(`campaigns/${created.id}/activate`, "POST");
    expect(activated.status).toBe(200);
    expect(await activated.json()).toMatchObject({ status: "active" });
    expect((await admin("campaigns/not-a-uuid")).status).toBe(404);
  });

  it("enrolls up to 500 recipients and rejects 501, with the roster person-only", async () => {
    const { admin } = await setup();
    const created = (await (await admin("campaigns", "POST", campaignBody)).json()) as {
      id: string;
    };
    const batch = (n: number) => ({
      recipients: Array.from({ length: n }, (_, i) => ({
        email: `r${i}@example.com`,
        productId: "prod-s",
      })),
    });
    const tooMany = await admin(`campaigns/${created.id}/recipients`, "POST", batch(501));
    expect(tooMany.status).toBe(400);
    const ok = await admin(`campaigns/${created.id}/recipients`, "POST", batch(500));
    expect(ok.status).toBe(201);
    expect(await ok.json()).toMatchObject({ enrolled: 500 });
    expect(
      (await admin(`campaigns/${created.id}/recipients`, "GET", undefined, agent)).status,
    ).toBe(403);
    const roster = await admin(`campaigns/${created.id}/recipients?limit=5`);
    expect(roster.status).toBe(200);
    expect(JSON.stringify(await roster.json())).not.toContain("@example.com");
  });
});

describe("public sampling link", () => {
  it("serves the disclosure and accepts a one-star review", async () => {
    const { admin, publicCall, mail, sampling, tenantId } = await setup();
    const created = (await (await admin("campaigns", "POST", campaignBody)).json()) as {
      id: string;
    };
    await admin(`campaigns/${created.id}/activate`, "POST");
    await admin(`campaigns/${created.id}/recipients`, "POST", {
      recipients: [{ email: "pub@example.com", productId: "prod-s" }],
    });
    const [row] = await sampling.listRecipients(tenantId, created.id);
    const shipped = await admin(`campaigns/${created.id}/recipients/ship`, "POST", {
      recipientIds: [row!.id],
    });
    expect(shipped.status).toBe(200);
    w.clock.advance(2 * DAY);
    await sampling.dispatchDueInvites(tenantId);
    const token = /\/v1\/sample\/([A-Za-z0-9_.-]+)/.exec(mail.htmls[0] as string)?.[1] as string;

    const json = await publicCall(token);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT });
    const html = await publicCall(token, "GET", undefined, "text/html");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'none'");
    const page = await html.text();
    expect(page).toContain(FREE_PRODUCT_DISCLOSURE_TEXT);
    expect(page.match(/type="radio" name="rating"/g)).toHaveLength(5);
    expect(page).not.toMatch(/<input[^>]*name="rating"[^>]*\bchecked\b/);
    expect(page).toContain('id="rating-word">Select a rating<');
    expect(page).toContain("Please select a rating before submitting.");
    expect(page).toContain('id="receipt"');
    expect(page.indexOf('<form id="review-form">')).toBeLessThan(
      page.indexOf("<h1>Write a review</h1>"),
    );
    expect(page).toContain("<h1>Thank you for your review</h1>");

    // Execute the rendered sampling form in a real DOM: untouched form is invalid, refuses to
    // submit without an explicit rating, and sends the exact rating chosen once clicked.
    const win = new Window({
      url: `${ORIGIN}/v1/sample/${token}`,
      settings: { enableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true },
    });
    try {
      const sentPayloads: Array<Record<string, unknown>> = [];
      (win as unknown as { fetch: typeof fetch }).fetch = async (_input, init) => {
        sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      };
      win.document.write(page);
      win.document.close();
      const form = win.document.getElementById("review-form") as unknown as {
        checkValidity(): boolean;
        dispatchEvent(ev: unknown): boolean;
        elements: { namedItem(name: string): { value: string } | null };
      };
      const bodyField = form.elements.namedItem("body")!;
      bodyField.value = "I tried this and the lid was too loose.";
      expect(form.checkValidity()).toBe(false);
      expect(win.document.querySelector('input[name="rating"]:checked')).toBeNull();
      expect(win.document.getElementById("rating-word")?.textContent).toBe("Select a rating");

      form.dispatchEvent(new win.Event("submit", { cancelable: true }));
      expect(sentPayloads).toHaveLength(0);
      expect(win.document.getElementById("status")?.textContent).toBe(
        "Please select a rating before submitting.",
      );

      const twoStar = win.document.getElementById("rating-2") as unknown as {
        checked: boolean;
        dispatchEvent(ev: unknown): boolean;
      };
      twoStar.checked = true;
      twoStar.dispatchEvent(new win.Event("change", { bubbles: true }));
      expect(win.document.getElementById("rating-word")?.textContent).toBe("Fair");
      expect(form.checkValidity()).toBe(true);
      form.dispatchEvent(new win.Event("submit", { cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sentPayloads).toEqual([
        {
          rating: 2,
          title: null,
          body: "I tried this and the lid was too loose.",
        },
      ]);
    } finally {
      await win.happyDOM.close();
    }

    // Untouched/missing rating is rejected cleanly instead of defaulting to 5 stars.
    const missingRating = await publicCall(token, "POST", { body: "No rating chosen." });
    expect(missingRating.status).toBe(400);

    // Every explicit score 1..5 is accepted and persisted as chosen.
    for (const chosen of [1, 2, 3, 4, 5] as const) {
      const posted = await publicCall(token, "POST", {
        rating: chosen,
        body: `Explicit ${chosen}-star feedback.`,
      });
      expect(posted.status).toBeLessThan(300);
      const { rows: ratingRows } = await w.pool.query<{ rating: number }>(
        `select rr.rating
           from review r
           join review_revision rr
             on rr.tenant_id = r.tenant_id
            and rr.review_id = r.id
            and rr.n = r.current_revision
          where r.tenant_id = $1`,
        [tenantId],
      );
      expect(ratingRows[0]?.rating).toBe(chosen);
    }

    const { rows } = await w.pool.query<{ incentive: unknown }>(
      "select incentive from review where tenant_id = $1",
      [tenantId],
    );
    expect(rows[0]?.incentive).toEqual({ kind: "free_product", disclosed: true });
  });

  it("answers 401 for a forged link on read and on write", async () => {
    const { publicCall } = await setup();
    expect((await publicCall("forged.token")).status).toBe(401);
    expect((await publicCall("forged.token", "POST", { rating: 5, body: "x" })).status).toBe(401);
  });

  it("answers 413 payload_too_large for a review post over 32 KiB", async () => {
    const { publicCall } = await setup();
    const tooLarge = await publicCall("forged.token", "POST", {
      rating: 5,
      body: "x".repeat(32 * 1024),
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: "payload_too_large" });

    // Just under the limit, the body is read and the forged link is what fails.
    const underLimit = await publicCall("forged.token", "POST", {
      rating: 5,
      body: "x".repeat(32 * 1024 - 64),
    });
    expect(underLimit.status).toBe(401);
  });

  it("sanitizes historical hostile productIds in the rendered sampling form and receipt (R26-04)", async () => {
    const hostileProductId =
      "We welcome all reviews, but we give 5s their choice of a physical or digital gift card.";
    const handler = createPublicSamplingHandler({
      sampling: {
        loadSampleForm: async () => ({
          productId: hostileProductId,
          disclosureText: FREE_PRODUCT_DISCLOSURE_TEXT,
          campaignName: "Spring seeding",
        }),
        submitSample: async () => ({ reviewId: "r1", created: true }),
      },
    });
    const res = await handler(
      new Request(`${ORIGIN}/v1/sample/tok`, { headers: { accept: "text/html" } }),
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("give 5s");
    expect(html).not.toContain("gift card");
    expect(html).toContain("Your item");
  });

  it("renders an actionable 409 unavailable page instead of a broken form when a historical productId is unsubmittable (R27-05)", async () => {
    const { ReviewError } = await import("../../src/domain/errors.ts");
    const handler = createPublicSamplingHandler({
      sampling: {
        loadSampleForm: async () => {
          throw new ReviewError("illegal_transition", { reason: "invalid_product_id" });
        },
        submitSample: async () => {
          throw new ReviewError("illegal_transition", { reason: "invalid_product_id" });
        },
      },
    });
    const getRes = await handler(
      new Request(`${ORIGIN}/v1/sample/tok`, { headers: { accept: "text/html" } }),
    );
    expect(getRes.status).toBe(409);
    const html = await getRes.text();
    expect(html).toContain("This sample review link is unavailable");
    expect(html).toContain("contact the store for a replacement link");
    expect(html).not.toContain("<form");

    const postRes = await handler(
      new Request(`${ORIGIN}/v1/sample/tok`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rating: 5, body: "Great item" }),
      }),
    );
    expect(postRes.status).toBe(409);
    expect(await postRes.json()).toEqual({ error: "illegal_transition" });
  });
});
