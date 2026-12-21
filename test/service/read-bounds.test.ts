import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createPublicQaAndAiHandler } from "../../src/api/qa-and-ai.ts";
import { computeIntegrity } from "../../src/domain/integrity.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createIncentiveService } from "../../src/service/incentives.ts";
import { createQaAndAiService } from "../../src/service/qa-and-ai.ts";
import { createRatingSyncService } from "../../src/service/rating-sync.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { DEFAULT_OUTBOX_LIST_LIMIT, type OutboxJob } from "../../src/store/outbox.ts";
import { agent, lead, TestClock } from "../support/world.ts";

const clock = new TestClock();
const tenant = "11111111-1111-4111-8111-111111111111";

describe("bounded reads", () => {
  const pool = new pg.Pool();
  vi.spyOn(pool, "connect").mockRejectedValue(new Error("Unexpected database connection"));
  vi.spyOn(pool, "query").mockRejectedValue(new Error("Unexpected database query"));
  const keyring = derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1");
  const qaAndAi = createQaAndAiService({ pool, keyring, clock });
  const incentives = createIncentiveService({ pool, clock });

  function integrityHandler() {
    const core = createReviewCore({ pool, keyring, clock });
    const report = computeIntegrity([]);
    const read = vi.spyOn(core, "integrityReport").mockResolvedValue(report);
    const handle = createAdminModerationHandler({
      core,
      clock,
      requests: { healthCard: vi.fn() },
      authenticate: async (request) => {
        const actor = request.headers.get("x-test-actor");
        return actor ? { tenantId: tenant, actor: actor === "lead" ? lead : agent } : null;
      },
    });
    const url = "https://reviews.example/v1/admin/integrity?tenantId=another";
    return { read, report, handle, url };
  }

  it("defaults the admin integrity report to the authenticated tenant and the last 30 whole days", async () => {
    const { read, report, handle, url } = integrityHandler();
    expect((await handle(new Request(url))).status).toBe(401);
    expect((await handle(new Request(url, { headers: { "x-test-actor": "agent" } }))).status).toBe(
      403,
    );
    expect(read).not.toHaveBeenCalled();
    const res = await handle(new Request(url, { headers: { "x-test-actor": "lead" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(report);
    expect(read).toHaveBeenCalledWith(tenant, {
      from: new Date("2026-11-02T00:00:00.000Z"),
      to: new Date("2026-12-02T00:00:00.000Z"),
    });
  });

  it.each([
    ["from=2026-01-01&to=2026-04-01T02:00:00%2B02:00", "2026-01-01", "2026-04-01"],
    ["from=2026-01-01T12:00:00Z&to=2026-04-01T12:00:00Z", "2026-01-01", "2026-04-02"],
    ["to=2026-02-01", "2026-01-02", "2026-02-01"],
    ["from=2026-11-15T03:00:00Z", "2026-11-15T00:00:00Z", "2026-12-02T00:00:00Z"],
    ["from=2026-11-01T12:00:00Z&to=2026-11-07T12:00:00Z", "2026-11-01", "2026-11-08"],
  ])("honors the integrity window %s", async (query, from, to) => {
    const { read, handle, url } = integrityHandler();
    const res = await handle(
      new Request(`${url}&${query}`, { headers: { "x-test-actor": "lead" } }),
    );
    expect(res.status).toBe(200);
    expect(read).toHaveBeenCalledWith(tenant, { from: new Date(from), to: new Date(to) });
  });

  it.each([
    "from=",
    "to=invalid",
    "from=11/11/2026",
    "from=2026-02-29&to=2026-03-05",
    "from=2026-11-10&to=2026-11-10",
    "from=2026-11-12&to=2026-11-10",
    "from=2026-01-01&to=2026-04-02T00:00:00.001Z",
    "from=2026-11-01T12:00:00Z&to=2026-11-07",
    "from=2026-11-30T23:59:59Z&to=2026-12-01T00:00:01Z",
  ])("rejects an invalid integrity window before querying: %s", async (query) => {
    const { read, handle, url } = integrityHandler();
    const res = await handle(
      new Request(`${url}&${query}`, { headers: { "x-test-actor": "lead" } }),
    );
    expect(res.status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects offsets above 10,000 before querying", async () => {
    const page = { offset: 10_001 };
    const error = { code: "invalid_command" };
    await expect(qaAndAi.listPublishedQa(tenant, "p", page)).rejects.toMatchObject(error);
    await expect(qaAndAi.listAdminQuestions(tenant, page, lead)).rejects.toMatchObject(error);
    await expect(incentives.listIssuances(tenant, page, lead)).rejects.toMatchObject(error);
  });

  it.each(["qa", "attributes", "summary-ai", "questions"])(
    "rejects unsafe product keys on %s",
    async (route) => {
      const handle = createPublicQaAndAiHandler({ pool, qaAndAi, clock });
      const method = route === "questions" ? "POST" : "GET";
      const request = new Request(
        `https://reviews.example/v1/public/pk_shopshop0123/products/a%20b/${route}`,
        {
          method,
          ...(method === "POST" ? { body: JSON.stringify({ body: "Does it fit?" }) } : {}),
        },
      );
      expect((await handle(request)).status).toBe(400);
    },
  );
});

it("yields after five pages and resumes past jobs without a configured adapter", async () => {
  const pool = new pg.Pool();
  const client = Object.assign(new pg.Client(), { release: vi.fn() });
  vi.spyOn(pool, "connect").mockImplementation(async () => client);
  const cap = 5 * DEFAULT_OUTBOX_LIST_LIMIT;
  vi.spyOn(client, "query").mockImplementation(async () => ({
    rows: [{ maxId: String(cap + 1) }],
  }));
  vi.spyOn(pool, "query").mockImplementation(async () => ({ rows: [] }));
  const jobs = Array.from({ length: cap + 1 }, (_, i): OutboxJob => ({
    id: String(i + 1),
    reviewId: "r",
    productId: "p",
    createdAt: clock.now(),
    doneAt: null,
    kind: i === 0 || i === cap ? "purge_cdn" : "sync_rating",
    cause: "publish",
    payload: {},
  }));
  const completed = new Set<string>();
  const sync = createRatingSyncService({
    pool,
    clock,
    core: {
      async outbox(_, options) {
        return jobs
          .filter((job) => !completed.has(job.id) && Number(job.id) > Number(options?.afterId ?? 0))
          .slice(0, DEFAULT_OUTBOX_LIST_LIMIT);
      },
      async markOutboxDone(_, ids) {
        for (const id of ids) completed.add(id);
      },
    },
    purgeCdn: async () => {},
  });
  expect(await sync.drainOutbox(tenant)).toBe(1);
  expect([...completed]).toEqual(["1"]);
  expect(await sync.drainOutbox(tenant)).toBe(1);
  expect([...completed]).toEqual(["1", String(cap + 1)]);
});
