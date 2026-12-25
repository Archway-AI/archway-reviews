// R6 API advisories:
// - a test send that loses the race with shop/redact answers 409 tenant_inactive, not a 502
//   delivery failure, and mails nothing;
// - a profile apply on an ended shop answers 409 illegal_transition, as admin-moderation does;
// - a custom question's key is escaped wherever the hosted form writes it into an id.
import { CaptureMailProvider } from "@archwayai/sender-port";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminEmailTemplatesHandler } from "../../src/api/email-templates.ts";
import { createAdminProfileHandler } from "../../src/api/admin-profile.ts";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { DEFAULT_REVIEWS_PROFILE } from "../../src/domain/reviews-profile.ts";
import type { CollectionFormView, CollectionService } from "../../src/service/collection.ts";
import { createRequestService } from "../../src/service/requests.ts";
import { createWorld, lead, type World } from "../support/world.ts";

const TENANT_INACTIVE = { error: "illegal_transition", detail: { reason: "tenant_inactive" } };
const REDACTING =
  "update tenant set uninstalled_at = now(), redact_requested_at = now() where id = $1";
const HOSTILE_KEY = `fit"><img src=x onerror=alert(1)>`;

let w: World;
beforeAll(async () => {
  w = await createWorld();
});
afterAll(() => w.close());

async function count(table: string, tenantId: string): Promise<number> {
  const { rows } = await w.pool.query<{ n: number }>(
    `select count(*)::int as n from ${table} where tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!.n;
}

async function shopWithPolicy(): Promise<string> {
  const { id } = await w.tenant();
  const profile = {
    ...DEFAULT_REVIEWS_PROFILE,
    requestPolicy: {
      ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
      enabled: true,
      senderName: "Fieldwork Goods",
      senderDomain: "reviews.example.org",
      postalAddress: "100 Plaza, Austin, TX 78701",
      senderAdapter: "capture",
    },
  };
  await w.core.applyProfile(id, profile, await w.core.planProfile(id, profile), lead);
  return id;
}

describe("test send when shop/redact begins after the active check", () => {
  it("answers 409 tenant_inactive, mails nothing and keeps no idempotency row", async () => {
    const tenantId = await shopWithPolicy();
    const mail = new CaptureMailProvider();
    const requests = createRequestService({
      pool: w.pool,
      clock: w.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
      core: w.core,
      senderHmacSecret: "r6-advisories-sender-secret-32b!",
      appBaseUrl: "https://reviews.example.com",
      mailProvider: mail,
    });
    const handler = createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: w.core,
      // shop/redact starts between the handler's active check and the send.
      sender: {
        send: async (message) => {
          await w.pool.query(REDACTING, [tenantId]);
          return requests.sender.send(message);
        },
      },
      authenticate: async () => ({ tenantId, actor: lead }),
    });

    const res = await handler(
      new Request("https://reviews.example.com/v1/admin/requests/test-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "lead@example.com" }),
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject(TENANT_INACTIVE);
    expect(mail.sent).toHaveLength(0);
    expect(await count("mail_send_idempotency", tenantId)).toBe(0);
  });

  it("still answers 502 for any other delivery failure", async () => {
    const tenantId = await shopWithPolicy();
    const handler = createAdminEmailTemplatesHandler({
      pool: w.pool,
      core: w.core,
      sender: {
        send: async () => {
          throw new Error("provider down");
        },
      },
      authenticate: async () => ({ tenantId, actor: lead }),
    });
    const res = await handler(
      new Request("https://reviews.example.com/v1/admin/requests/test-send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: "lead@example.com" }),
      }),
    );
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "mail_delivery_failed" });
  });
});

describe("profile apply on an ended shop", () => {
  it.each([
    ["uninstalled", "update tenant set uninstalled_at = now() where id = $1"],
    ["asked to redact", REDACTING],
  ])("answers 409 illegal_transition for a shop that is %s", async (_, end) => {
    const { id: tenantId } = await w.tenant();
    const proposal = {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, senderName: "Ended Shop" },
    };
    const plan = await w.core.planProfile(tenantId, proposal);
    await w.pool.query(end, [tenantId]);
    const handler = createAdminProfileHandler({
      core: w.core,
      authenticate: async () => ({ tenantId, actor: lead }),
    });

    const res = await handler(
      new Request("https://reviews.invalid/v1/admin/profile/apply", {
        method: "POST",
        body: JSON.stringify({
          proposal,
          expectedVersion: plan.baseVersion,
          planHash: plan.planHash,
        }),
      }),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject(TENANT_INACTIVE);
  });
});

describe("hosted form question ids", () => {
  it("escapes the question key in every id and aria reference", async () => {
    const view: CollectionFormView = {
      orderId: "o-1",
      storeName: "Fieldwork Goods",
      accentColor: "#0F766E" as CollectionFormView["accentColor"],
      logoUrl: null,
      incentiveDisclosure: null,
      incentiveRequiresMedia: false,
      allowVideo: false,
      items: [
        { lineItemId: "l1", productId: "p1", title: "Mug", imageUrl: null, alreadyReviewed: false },
      ],
      questions: [
        {
          attributeKey: HOSTILE_KEY,
          kind: "multi_choice",
          label: "Fit",
          helpText: "Pick what applies",
          required: true,
          sortOrder: 0,
          options: ["Snug", "Loose"],
          maxSelections: 2,
          forProductIds: ["p1"],
        },
      ],
    };
    const handler = createCollectionHandler({
      collection: { loadFormByToken: async () => view } as unknown as CollectionService,
      requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
    });

    const res = await handler(
      new Request("https://reviews.example.com/v1/collect/tok?productId=p1", {
        headers: { accept: "text/html" },
      }),
    );
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).not.toContain("<img src=x");
    const fieldset = /<fieldset class="cq"[^>]*>/.exec(html)?.[0] ?? "";
    expect(fieldset).not.toBe("");
    // Every attribute value in the tag is closed by its own quote: nothing broke out.
    expect(fieldset).toMatch(/^<fieldset(?:\s[\w-]+(?:="[^"<>]*")?)*\s*>$/);
    for (const suffix of ["-help", "-max", "-error"]) {
      const tag = new RegExp(`<p class="(?:hint|err)" id="cq-fit[^"]*${suffix}"`).exec(html);
      expect(tag, suffix).not.toBeNull();
      expect(tag![0]).not.toMatch(/[<>]/);
    }
  });
});
