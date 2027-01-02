import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getDataRequestExport,
  listDataRequestExports,
  pruneExpiredDataRequestExports,
  saveDataRequestExport,
  type NewDataRequestExport,
} from "../../src/store/data-request-exports.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createWorld, type World } from "../support/world.ts";

const T0 = new Date("2026-06-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const exportFor = (
  tenantId: string,
  overrides: Partial<NewDataRequestExport> = {},
): NewDataRequestExport => ({
  tenantId,
  shopifyDataRequestId: "9001",
  payload: { customerId: "gid://shopify/Customer/1", reviews: [{ rating: 5 }] },
  reviewCount: 1,
  questionCount: 2,
  samplingCount: 3,
  createdAt: at(0),
  expiresAt: at(60),
  ...overrides,
});

describe("customer data request export store under reviews_app", () => {
  let w: World;
  let app: pg.Pool;

  beforeAll(async () => {
    w = await createWorld();
    app = await reviewsAppPool(w.pool);
  });
  afterAll(async () => {
    await app?.end();
    await w?.close();
  });

  it("returns a saved export by id and lists it newest first without the payload", async () => {
    const { id: tenantId } = await w.tenant();
    const older = await saveDataRequestExport(app, exportFor(tenantId));
    const newer = await saveDataRequestExport(
      app,
      exportFor(tenantId, { shopifyDataRequestId: null, createdAt: at(5) }),
    );

    expect(await getDataRequestExport(app, tenantId, older.id, at(1))).toEqual({
      id: older.id,
      tenantId,
      shopifyDataRequestId: "9001",
      payload: { customerId: "gid://shopify/Customer/1", reviews: [{ rating: 5 }] },
      reviewCount: 1,
      questionCount: 2,
      samplingCount: 3,
      createdAt: at(0),
      expiresAt: at(60),
    });
    const { exports: listed } = await listDataRequestExports(app, tenantId, at(6));
    expect(listed.map((row) => row.id)).toEqual([newer.id, older.id]);
    expect(listed[0]).toMatchObject({ shopifyDataRequestId: null, createdAt: at(5) });
    expect(listed[0]).not.toHaveProperty("payload");
    expect(await getDataRequestExport(app, tenantId, "not-a-uuid", at(1))).toBeNull();
  });

  it("pages newest first with ties in id order, each export once", async () => {
    const { id: tenantId } = await w.tenant();
    const saved: { id: string; createdAt: Date }[] = [];
    for (let i = 0; i < 7; i++) {
      saved.push(await saveDataRequestExport(app, exportFor(tenantId, { createdAt: at(i % 3) })));
    }
    const expected = saved
      .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : 1))
      .map((row) => row.id);
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await listDataRequestExports(app, tenantId, at(3), { limit: 3, cursor });
      listed.push(...page.exports.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(listed).toEqual(expected);
    await expect(
      listDataRequestExports(app, tenantId, at(3), { cursor: "not-a-cursor" }),
    ).rejects.toMatchObject({ code: "invalid_command" });
  });

  it("hides an export from its expiry on and prunes it", async () => {
    const { id: tenantId } = await w.tenant();
    const expiring = await saveDataRequestExport(app, exportFor(tenantId, { expiresAt: at(30) }));
    const lasting = await saveDataRequestExport(app, exportFor(tenantId, { expiresAt: at(90) }));

    expect(await getDataRequestExport(app, tenantId, expiring.id, at(29))).not.toBeNull();
    expect(await getDataRequestExport(app, tenantId, expiring.id, at(30))).toBeNull();
    expect(
      (await listDataRequestExports(app, tenantId, at(30))).exports.map((row) => row.id),
    ).toEqual([lasting.id]);

    expect(await pruneExpiredDataRequestExports(app, tenantId, at(30))).toBe(1);
    expect(await pruneExpiredDataRequestExports(app, tenantId, at(30))).toBe(0);
    // The pruned row is gone even for a reader whose clock is earlier.
    expect(await getDataRequestExport(app, tenantId, expiring.id, at(0))).toBeNull();
    expect(await getDataRequestExport(app, tenantId, lasting.id, at(0))).not.toBeNull();
  });

  it("keeps each tenant's exports from every other tenant", async () => {
    const a = (await w.tenant()).id;
    const b = (await w.tenant()).id;
    const saved = await saveDataRequestExport(app, exportFor(a));

    expect(await getDataRequestExport(app, b, saved.id, at(1))).toBeNull();
    expect(await listDataRequestExports(app, b, at(1))).toEqual({ exports: [], nextCursor: null });
    expect(await pruneExpiredDataRequestExports(app, b, at(120))).toBe(0);
    expect(await getDataRequestExport(app, a, saved.id, at(1))).not.toBeNull();
    expect(await pruneExpiredDataRequestExports(app, a, at(120))).toBe(1);
  });
});
