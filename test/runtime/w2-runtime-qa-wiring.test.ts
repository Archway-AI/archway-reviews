import { CaptureMailProvider, type MailProviderSendPayload } from "@archwayai/sender-port";
import { randomSecret } from "@archwayai/host-kit/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRuntimeConfig } from "../../src/runtime/config.ts";
import { composeReviewsApp } from "../../src/runtime/server.ts";
import { createMemoryCouponProvider } from "../../src/service/incentives.ts";
import { ASKER_EMAIL_RETENTION_MS } from "../../src/service/qa-and-ai.ts";
import { createMemoryBillingProvider } from "../../src/service/webhooks-and-billing.ts";
import { createReviewsWorkerRunner } from "../../src/service/worker-runner.ts";
import { createWorld, moderator, type World } from "../support/world.ts";

const config = parseRuntimeConfig({
  DATABASE_URL: "postgresql://localhost/reviews",
  APP_BASE_URL: "https://reviews.example.org",
  KEYRING_JSON: JSON.stringify({ primary: randomBytes(32).toString("base64") }),
  KEYRING_PRIMARY_KEY_ID: "primary",
  CHECKOUT_SIGNING_SECRET: randomSecret(),
  SENDER_HMAC_SECRET: randomSecret(),
  ADMIN_HMAC_SECRET: randomSecret(),
  DEFAULT_SUPPORT_EMAIL: "help@reviews.example.org",
});

class PayloadCaptureMailProvider extends CaptureMailProvider {
  readonly payloads: MailProviderSendPayload[] = [];
  override async sendRaw(payload: MailProviderSendPayload) {
    this.payloads.push(payload);
    return super.sendRaw(payload);
  }
}

describe("Q&A answer notices and asker address retention in the composed runtime", () => {
  const mail = new PayloadCaptureMailProvider();
  let w: World;
  let deps: ReturnType<typeof composeReviewsApp>;

  beforeAll(async () => {
    w = await createWorld();
    deps = composeReviewsApp(w.pool, config, w.clock, {
      mailProvider: mail,
      couponProvider: createMemoryCouponProvider(),
      billingProvider: createMemoryBillingProvider(),
    });
  });
  afterAll(() => w.close());

  async function askerAddressKept(questionId: string): Promise<boolean> {
    const { rows } = await w.pool.query<{ kept: boolean }>(
      `select asker_email_ciphertext is not null as kept from product_question where id = $1`,
      [questionId],
    );
    return rows[0]?.kept ?? false;
  }

  async function publishedQuestion(tenantId: string, body: string) {
    const question = await deps.qaAndAi.submitQuestion(tenantId, {
      productId: "prod-1",
      body,
      email: "asker@example.com",
    });
    await deps.qaAndAi.moderateQuestion(tenantId, question.id, "published", moderator);
    return question;
  }

  it("emails the asker from DEFAULT_SUPPORT_EMAIL when a merchant answer is published", async () => {
    const { id } = await w.tenant();
    const question = await publishedQuestion(id, "Does it fit a cup holder?");
    expect(await askerAddressKept(question.id)).toBe(true);

    await deps.qaAndAi.answerQuestion(
      id,
      question.id,
      { authorKind: "merchant", body: "Yes, it fits." },
      moderator,
    );
    expect(mail.payloads.at(-1)).toMatchObject({
      toEmail: "asker@example.com",
      fromEmail: "help@reviews.example.org",
      tenantKey: id,
    });
    expect(await askerAddressKept(question.id)).toBe(false);
  });

  it("drops an unanswered asker address on the first worker tick past 30 days", async () => {
    const { id } = await w.tenant();
    const question = await publishedQuestion(id, "Is the lid dishwasher safe?");
    const worker = createReviewsWorkerRunner({
      pool: w.pool,
      clock: w.clock,
      core: w.core,
      cro: { refreshDailyRollups: async () => ({ upsertedRows: 0 }) },
      requests: null,
      qaRetention: deps.qaAndAi,
    });

    await worker.runTick();
    expect(await askerAddressKept(question.id)).toBe(true);
    w.clock.advance(ASKER_EMAIL_RETENTION_MS);
    await worker.runTick();
    expect(await askerAddressKept(question.id)).toBe(false);
  });
});
