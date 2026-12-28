import { describe, expect, it } from "vitest";
import {
  createReviewsAdminClient,
  isIntegrationDeliverySnapshot,
  ReviewsAdminApiError,
  type AdminIntegrationConnector,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

const ISO = "2026-03-04T05:06:07.000Z";
const CONNECTOR = {
  id: "c1",
  kind: "gorgias",
  enabled: true,
  settings: {
    triggerOn: "low_rating_published",
    account: "acme",
    apiUserEmail: "a@acme.com",
  } as const,
  credentialSet: true,
  credentialSecretRef: null,
  updatedAt: ISO,
};
const DELIVERY = {
  id: "d1",
  connectorKind: "klaviyo",
  action: "klaviyo.event",
  eventId: "review.published:r1",
  status: "dead_letter",
  attempts: 6,
  lastStatusCode: 500,
  lastError: "boom",
  reviewId: "r1",
  questionId: null,
  createdAt: ISO,
  deliveredAt: null,
};
const RUN = {
  actionRunId: "run-1",
  handle: "refresh-ai-summary",
  status: "accepted",
  result: {},
  createdAt: ISO,
};

function harness(status: number, body: unknown) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const client = createReviewsAdminClient({
    baseUrl: "https://api.example.test",
    fetchImpl: async (input, init) => {
      calls.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(body === null ? null : JSON.stringify(body), { status });
    },
  });
  return { client, calls };
}

function bad(label: string, run: () => Promise<unknown>) {
  it(`rejects ${label}`, async () => {
    await expect(run()).rejects.toBeInstanceOf(ReviewsAdminApiError);
  });
}

describe("connector delivery snapshot", () => {
  const row = {
    connectorKind: "klaviyo",
    action: "klaviyo.event",
    status: "pending",
    attempts: 1,
    lastStatusCode: 429,
    createdAt: ISO,
    deliveredAt: null,
    retryAt: "2026-03-04T05:08:07.000Z",
  };
  const snapshot = {
    schemaVersion: 1,
    kind: "klaviyo",
    limit: 200,
    truncated: false,
    deliveries: [row],
  };
  const endpoint = "https://api.example.test/v1/admin/integrations/deliveries/export";

  it("requests only the selected kind and decodes the exact delivery times", async () => {
    const { client, calls } = harness(200, snapshot);
    const result = await client.exportIntegrationDeliveries("klaviyo");
    expect(calls).toEqual([{ method: "GET", url: endpoint + "?kind=klaviyo", body: undefined }]);
    expect(result).toEqual({
      ...snapshot,
      deliveries: [{ ...row, createdAt: new Date(ISO), retryAt: new Date(row.retryAt) }],
    });
    expect(isIntegrationDeliverySnapshot(result, null)).toBe(false);
    result.deliveries[0]!.createdAt.setTime(NaN);
    expect(isIntegrationDeliverySnapshot(result, "klaviyo")).toBe(false);
  });

  it("omits the query for all connectors and accepts exactly 200 rows with ties", async () => {
    const ticket = {
      ...row,
      connectorKind: "gorgias",
      action: "helpdesk.ticket",
      status: "delivered",
      lastStatusCode: 201,
      deliveredAt: ISO,
      retryAt: null,
    };
    const deliveries = Array.from({ length: 200 }, (_, i) => (i % 2 ? row : ticket));
    for (const truncated of [true, false]) {
      const { client, calls } = harness(200, { ...snapshot, kind: null, truncated, deliveries });
      const result = await client.exportIntegrationDeliveries(null);
      expect(calls).toEqual([{ method: "GET", url: endpoint, body: undefined }]);
      expect(result.deliveries).toHaveLength(200);
      expect(result.deliveries[0]?.deliveredAt).toEqual(new Date(ISO));
      expect(result.truncated).toBe(truncated);
    }
  });

  it.each([
    ["wrong version", { schemaVersion: 2 }],
    ["different filter", { kind: "zendesk" }],
    ["broader scope", { kind: null }],
    ["different limit", { limit: 201 }],
    ["missing truncation flag", { truncated: undefined }],
    ["short truncated result", { truncated: true }],
    ["extra top-level data", { account: "private marker" }],
    ["oversized page", { deliveries: Array.from({ length: 201 }, () => row) }],
    ["wrong order", { deliveries: [row, { ...row, createdAt: row.retryAt }] }],
  ] as const)("rejects a snapshot with %s", async (_, change) => {
    const { client } = harness(200, { ...snapshot, ...change });
    await expect(client.exportIntegrationDeliveries("klaviyo")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it.each([
    ["different connector", { connectorKind: "loyalty", action: "loyalty.award" }],
    ["unknown action", { action: "klaviyo.other" }],
    ["incompatible action", { action: "helpdesk.ticket" }],
    ["unknown status", { status: "queued" }],
    ["fractional attempts", { attempts: 1.5 }],
    ["invalid HTTP status", { lastStatusCode: 999 }],
    ["missing nullable field", { lastStatusCode: undefined }],
    ["invalid timestamp", { createdAt: "2026-02-30T05:06:07Z" }],
    ["missing retry field", { retryAt: undefined }],
    ["retry before creation", { retryAt: "2025-03-04T05:06:07Z" }],
    ["retry on a queued delivery", { attempts: 0 }],
    ["retry on a failed delivery", { status: "dead_letter" }],
    ["success time on a pending delivery", { deliveredAt: ISO }],
    ["missing success time", { status: "delivered", retryAt: null }],
    ["provider text", { lastError: "private marker" }],
    ["event identifier", { eventId: "private marker" }],
    ["customer payload", { payload: { email: "private marker" } }],
  ] as const)("rejects the entire response for one row with %s", async (_, change) => {
    const { client } = harness(200, { ...snapshot, deliveries: [row, { ...row, ...change }] });
    await expect(client.exportIntegrationDeliveries("klaviyo")).rejects.toMatchObject({
      code: "invalid_response",
      detail: undefined,
    });
  });

  it("does not broaden an invalid request or fall back to the log after denial", async () => {
    const { client, calls } = harness(403, { error: "forbidden" });
    // @ts-expect-error Exercise a caller outside TypeScript.
    await expect(client.exportIntegrationDeliveries("")).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
    await expect(client.exportIntegrationDeliveries(null)).rejects.toMatchObject({ status: 403 });
    expect(calls).toHaveLength(1);
  });

  it("bounds the response before parsing even when a single field is oversized", async () => {
    const { client } = harness(200, { ...snapshot, extra: "x".repeat(128 * 1024) });
    await expect(client.exportIntegrationDeliveries("klaviyo")).rejects.toMatchObject({
      code: "response_too_large",
    });
  });

  it("rejects extra fields attached to an already decoded snapshot before download", async () => {
    const { client } = harness(200, snapshot);
    const result = await client.exportIntegrationDeliveries("klaviyo");
    expect(isIntegrationDeliverySnapshot(result, "klaviyo")).toBe(true);
    Object.assign(result.deliveries, { toJSON: () => "private marker" });
    expect(isIntegrationDeliverySnapshot(result, "klaviyo")).toBe(false);
  });

  it("projects only downloadable sample facts in deterministic order without changing the log", async () => {
    const client = createSampleReviewsAdminClient({ now: () => new Date(ISO) });
    const before = await client.listIntegrationDeliveries();
    const result = await client.exportIntegrationDeliveries(null);
    expect(isIntegrationDeliverySnapshot(result, null)).toBe(true);
    expect(result.deliveries.map((item) => [item.action, item.status])).toEqual([
      ["klaviyo.event", "pending"],
      ["klaviyo.profile", "delivered"],
      ["klaviyo.event", "delivered"],
      ["klaviyo.profile", "skipped"],
      ["klaviyo.event", "dead_letter"],
    ]);
    expect(await client.exportIntegrationDeliveries("gorgias")).toEqual({
      ...snapshot,
      kind: "gorgias",
      deliveries: [],
    });
    result.deliveries[0]!.createdAt.setTime(0);
    expect(await client.listIntegrationDeliveries()).toEqual(before);
  });

  it("removes only the disconnected sample connector's history and keeps prior downloads intact", async () => {
    const client = createSampleReviewsAdminClient({ now: () => new Date(ISO) });
    const saved = await client.exportIntegrationDeliveries("klaviyo");
    await client.saveIntegration("gorgias", { enabled: true, settings: CONNECTOR.settings });
    await client.deleteIntegration("gorgias");
    expect(await client.exportIntegrationDeliveries("klaviyo")).toEqual(saved);
    await client.deleteIntegration("klaviyo");
    expect(await client.listIntegrationDeliveries()).toEqual([]);
    expect((await client.exportIntegrationDeliveries("klaviyo")).deliveries).toEqual([]);
    expect((await client.exportIntegrationDeliveries(null)).deliveries).toEqual([]);
    expect(saved.deliveries).toHaveLength(5);
  });
});

describe("W2-C integrations client", () => {
  it("lists connectors and revives updatedAt", async () => {
    const { client, calls } = harness(200, { connectors: [CONNECTOR] });
    const [connector] = await client.listIntegrations();
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://api.example.test/v1/admin/integrations",
    });
    expect(connector?.updatedAt).toBeInstanceOf(Date);
    expect(connector?.credentialSet).toBe(true);
  });

  it("never exposes a credential on the connector type", () => {
    const connector = {} as AdminIntegrationConnector;
    // @ts-expect-error The credential is write-only, so the type has no such field.
    void connector.credential;
    expect(Object.keys(CONNECTOR)).not.toContain("credential");
  });

  it("saves with PUT and sends the credential only when one is given", async () => {
    const { client, calls } = harness(200, { connector: CONNECTOR });
    const settings = {
      triggerOn: "all_published",
      account: "acme",
      apiUserEmail: "a@acme.com",
    } as const;
    await client.saveIntegration("gorgias", { enabled: true, settings });
    await client.saveIntegration("gorgias", { enabled: true, settings, credential: "key-1" });
    await client.saveIntegration("gorgias", { enabled: true, settings, credential: null });
    expect(calls.map((call) => [call.method, call.url])).toEqual(
      Array.from({ length: 3 }, () => [
        "PUT",
        "https://api.example.test/v1/admin/integrations/gorgias",
      ]),
    );
    expect(calls[0]?.body).toEqual({ enabled: true, settings });
    expect(calls[1]?.body).toEqual({ enabled: true, settings, credential: "key-1" });
    expect(calls[2]?.body).toEqual({ enabled: true, settings, credential: null });
  });

  it("tests, deletes and lists the logs on the contract routes", async () => {
    const test = harness(200, { ok: false, statusCode: 401, error: "refused", shadow: false });
    expect(await test.client.testIntegration("klaviyo")).toEqual({
      ok: false,
      statusCode: 401,
      error: "refused",
      shadow: false,
    });
    expect(test.calls[0]).toMatchObject({
      method: "POST",
      url: "https://api.example.test/v1/admin/integrations/klaviyo/test",
    });

    const del = harness(200, { deleted: true, kind: "klaviyo" });
    expect(await del.client.deleteIntegration("klaviyo")).toMatchObject({ deleted: true });
    expect(del.calls[0]).toMatchObject({ method: "DELETE" });
    expect(await harness(204, null).client.deleteIntegration("klaviyo")).toBeNull();

    const log = harness(200, { deliveries: [DELIVERY] });
    const [delivery] = await log.client.listIntegrationDeliveries({ kind: "klaviyo", limit: 25 });
    expect(log.calls[0]?.url).toBe(
      "https://api.example.test/v1/admin/integrations/deliveries?kind=klaviyo&limit=25",
    );
    expect(delivery?.createdAt).toBeInstanceOf(Date);

    const runs = harness(200, { runs: [RUN] });
    expect(await runs.client.listFlowActionRuns({ limit: 10 })).toHaveLength(1);
    expect(runs.calls[0]?.url).toBe(
      "https://api.example.test/v1/admin/integrations/flow-action-runs?limit=10",
    );
  });

  it("revives retry eligibility and preserves omitted and null retry times", async () => {
    const pending = { ...DELIVERY, status: "pending", attempts: 2 };
    const { client } = harness(200, {
      deliveries: [
        pending,
        { ...pending, id: "d2", retryAt: null },
        { ...pending, id: "d3", retryAt: "2026-03-04T07:08:09.123+02:00" },
      ],
    });
    const [older, unavailable, eligible] = await client.listIntegrationDeliveries();
    expect(older).not.toHaveProperty("retryAt");
    expect(unavailable?.retryAt).toBeNull();
    expect(eligible?.retryAt).toEqual(new Date("2026-03-04T05:08:09.123Z"));
    expect(eligible?.deliveredAt).toBeNull();
  });

  it.each(["2026-02-30T05:06:07Z", "2026-03-04T05:08:09", 123])(
    "rejects an invalid integration retry time %s",
    async (retryAt) => {
      const { client } = harness(200, {
        deliveries: [{ ...DELIVERY, status: "pending", attempts: 2, retryAt }],
      });
      await expect(client.listIntegrationDeliveries()).rejects.toMatchObject({
        code: "invalid_response",
      });
    },
  );

  bad("an unknown connector kind", () =>
    harness(200, { connectors: [{ ...CONNECTOR, kind: "mailchimp" }] }).client.listIntegrations(),
  );
  bad("settings that do not fit the kind", () =>
    harness(200, {
      connectors: [{ ...CONNECTOR, settings: { syncProfileAttributes: true } }],
    }).client.listIntegrations(),
  );
  bad("a connector without credentialSet", () =>
    harness(200, {
      connectors: [{ ...CONNECTOR, credentialSet: undefined }],
    }).client.listIntegrations(),
  );
  bad("a delivery with an unknown status", () =>
    harness(200, {
      deliveries: [{ ...DELIVERY, status: "failed" }],
    }).client.listIntegrationDeliveries(),
  );
  bad("a flow run with an unknown handle", () =>
    harness(200, { runs: [{ ...RUN, handle: "delete-everything" }] }).client.listFlowActionRuns(),
  );
  bad("a test result without shadow", () =>
    harness(200, { ok: true, statusCode: null, error: null }).client.testIntegration("klaviyo"),
  );
});
