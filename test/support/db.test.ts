import { expect, it } from "vitest";
import { createTestDb, reviewsAppPool } from "./db.ts";

it("closes all idle app connections before the test database can be dropped", async () => {
  const db = await createTestDb();
  try {
    const app = await reviewsAppPool(db.pool, 3);
    const clients = await Promise.all([app.connect(), app.connect(), app.connect()]);
    const removed = new Set<(typeof clients)[number]>();
    app.on("remove", (client) => removed.add(client));
    for (const client of clients) client.release();
    await app.end();
    expect(removed.size).toBe(3);
  } finally {
    await db.drop();
  }
});

it("waits for checked-out clients with callback teardown", async () => {
  const db = await createTestDb();
  try {
    const app = await reviewsAppPool(db.pool);
    const client = await app.connect();
    let removed = false;
    app.on("remove", () => {
      removed = true;
    });
    const closed = new Promise<boolean>((resolve) => app.end(() => resolve(removed)));
    client.release();
    expect(await closed).toBe(true);
  } finally {
    await db.drop();
  }
});

it("keeps live pool errors visible", async () => {
  const db = await createTestDb();
  try {
    const app = await reviewsAppPool(db.pool);
    try {
      for (const pool of [app, db.pool]) {
        const err = Object.assign(new Error("unexpected termination"), { code: "57P01" });
        expect(() => pool.emit("error", err)).toThrow(err);
      }
    } finally {
      await app.end();
    }
  } finally {
    await db.drop();
  }
});
