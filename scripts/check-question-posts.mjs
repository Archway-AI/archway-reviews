// Replay actual widget writes through the public handler. Reads stay local fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { verifyQuestionForms } from "../packages/reviews-widgets/scripts/verify-question-submission.mjs";
import { createPublicQaAndAiHandler } from "../src/api/qa-and-ai.ts";
import { systemClock as clock } from "../src/domain/deadline.ts";
import { derivedKeyring } from "../src/domain/keyring.ts";
import { createQaAndAiService } from "../src/service/qa-and-ai.ts";
import { createReviewCore } from "../src/service/review-core.ts";
import { withTenantTransaction } from "../src/store/db.ts";
import { TestPool, reviewsAppPool } from "../test/support/db.ts";
import setup from "../test/support/global-setup.ts";

// This standalone run owns the whole short-lived cluster, including its migrated database.
assert(!process.env.TEST_DATABASE_URL, "Run against the disposable local cluster only");
const settings = new Map();
const stop = await setup({ provide: (key, value) => settings.set(key, value) });
let owner;
let app;
try {
  const url = new URL(settings.get("pgAdminUrl"));
  assert.equal(url.hostname, "127.0.0.1");
  url.pathname = "/" + settings.get("pgTemplate");
  owner = new TestPool({ connectionString: url.href, max: 1 });
  app = await reviewsAppPool(owner);
  const keyring = derivedKeyring({ test: randomBytes(32) }, "test");
  const core = createReviewCore({ pool: owner, keyring, clock });
  const events = [];
  const service = createQaAndAiService({
    pool: app,
    clock,
    keyring,
    onQaEvent: (event) => events.push(event),
  });
  const handle = createPublicQaAndAiHandler({
    pool: app,
    qaAndAi: service,
    publicRateLimitPerMinute: 24,
    publicIpRateLimitPerMinute: 60,
  });
  const shops = new Map();
  for (const host of ["shopify", "commerce"]) {
    const { id, publicKey } = await core.createTenant({
      host,
      shopKey: "questions.example.invalid",
    });
    shops.set(host, { id, publicKey, handle });
  }
  const accepted = await verifyQuestionForms(process.argv[2], shops);
  const ids = new Set();
  for (const [host, { id }] of shops) {
    const rows = await withTenantTransaction(
      app,
      id,
      async (db) =>
        (await db.query("select id, state, tenant_id, product_id from product_question")).rows,
    );
    assert.equal(rows.length, 6);
    assert.deepEqual(new Set(rows.map((row) => row.id)), accepted.get(host));
    for (const row of rows) {
      assert.equal(row.tenant_id, id);
      assert.equal(row.product_id, "hat");
      assert.equal(row.state, "pending");
      ids.add(row.id);
    }
    assert.deepEqual(await service.listPublishedQa(id, "hat"), []);
  }
  assert.equal(ids.size, 12);
  assert.equal(events.length, 12);
  assert(events.every((event) => event.kind === "question.submitted"));
  assert.deepEqual(new Set(events.map((event) => event.questionId)), ids);
} finally {
  try {
    await app?.end();
    await owner?.end();
  } finally {
    await stop();
  }
}
