import { readFileSync } from "node:fs";
import type pg from "pg";
import { expect, it } from "vitest";
import { withRepeatableReadTenantTransaction, withTransaction } from "../../src/store/db.ts";
import { createTestDb, reviewsAppPool } from "../support/db.ts";

const SQL = readFileSync(
  new URL("../../migrations/0069_integration_delivery_connector_log.sql", import.meta.url),
  "utf8",
);
const INCOMPATIBLE = "integration_delivery_connector_log is incomplete or incompatible";
const PREBUILD = `create index concurrently integration_delivery_connector_log
  on public.integration_delivery (tenant_id, connector_kind, created_at desc, id desc)`;

async function rejectFailedPrebuild(pool: pg.Pool, tenantId: string) {
  // Historical connector_kind is text. An oversized synthetic value fails a real concurrent
  // build after PostgreSQL registers the index, without writing system catalogs ourselves.
  await pool.query(
    `update integration_delivery
     set connector_kind = (select string_agg(md5(n::text), '') from generate_series(1, 512) n)
     where tenant_id = $1`,
    [tenantId],
  );
  await expect(pool.query(PREBUILD)).rejects.toMatchObject({ code: "54000" });
  const invalid = await pool.query(
    `select indisvalid from pg_index
     where indexrelid = 'public.integration_delivery_connector_log'::regclass`,
  );
  expect(invalid.rows).toEqual([{ indisvalid: false }]);
  await expect(withTransaction(pool, (db) => db.query(SQL))).rejects.toThrow(INCOMPATIBLE);
  await pool.query("drop index public.integration_delivery_connector_log");
  await pool.query(
    "update integration_delivery set connector_kind = 'zendesk' where tenant_id = $1",
    [tenantId],
  );
}

async function indexes(pool: pg.Pool) {
  const { rows } = await pool.query(
    `select indexrelid, pg_get_indexdef(indexrelid) as definition
     from pg_index where indrelid = 'public.integration_delivery'::regclass
       and indexrelid in ('public.integration_delivery_log'::regclass,
                          'public.integration_delivery_connector_log'::regclass)
       and indisvalid and indisready order by indexrelid`,
  );
  return rows;
}

it("rejects a failed concurrent build and reuses the corrected index on a populated log", async () => {
  const fixture = await createTestDb();
  const { pool } = fixture;
  try {
    // The index is 0069's only schema change. Remove it on this disposable clone
    // to exercise a populated table. The release suite covers the migration runner.
    await pool.query("drop index public.integration_delivery_connector_log");
    const { rows } = await pool.query<{ tenant_id: string }>(
      `with stores as (
         insert into tenant (host, shop_key, public_key, created_at)
         values ('shopify', 'index.myshopify.com', 'pk_shop', now()),
                ('commerce', 'index.example', 'pk_commerce', now())
         returning id
       ), connectors as (
         insert into integration_connector (tenant_id, kind, created_at, updated_at)
         select id, 'zendesk', now(), now() from stores returning tenant_id, id, kind
       )
       insert into integration_delivery
         (tenant_id, connector_id, connector_kind, action, event_id, status, created_at,
          next_attempt_at, lifecycle_generation)
       select tenant_id, id, kind, 'helpdesk.ticket', 'same-event', 'pending', now(), now(), 1
       from connectors returning tenant_id`,
    );
    expect(rows).toHaveLength(2);
    await rejectFailedPrebuild(pool, rows[0]!.tenant_id);
    await pool.query(PREBUILD);
    const before = await indexes(pool);
    expect(before).toHaveLength(2);
    const client = await pool.connect();
    try {
      await client.query("set lock_timeout = '19s'");
      for (let i = 0; i < 2; i++) {
        await client.query("begin");
        try {
          await client.query(SQL);
          expect((await client.query("show lock_timeout")).rows).toEqual([{ lock_timeout: "5s" }]);
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          throw error;
        }
        expect((await client.query("show lock_timeout")).rows).toEqual([{ lock_timeout: "19s" }]);
      }
    } finally {
      client.release();
    }
    expect(await indexes(pool)).toEqual(before);

    const app = await reviewsAppPool(pool, 1);
    try {
      for (const { tenant_id } of rows) {
        await withRepeatableReadTenantTransaction(app, tenant_id, async (db) => {
          const visible = await db.query(
            `select tenant_id, event_id from integration_delivery where connector_kind = 'zendesk'
             order by created_at desc, id desc`,
          );
          expect(visible.rows).toEqual([{ tenant_id, event_id: "same-event" }]);
        });
      }
    } finally {
      await app.end();
    }
  } finally {
    await fixture.drop();
  }
}, 120_000);

it.each([
  ["missing connector", "(tenant_id, created_at desc, id desc)"],
  ["wrong tie order", "(tenant_id, connector_kind, created_at desc, id)"],
  [
    "partial history",
    "(tenant_id, connector_kind, created_at desc, id desc) where status='pending'",
  ],
] as const)("refuses a connector log prebuild with %s", async (_kind, definition) => {
  const db = await createTestDb();
  try {
    await expect(
      withTransaction(db.pool, async (client) => {
        await client.query("alter index integration_delivery_connector_log rename to original_log");
        await client.query(
          `create index integration_delivery_connector_log on integration_delivery ${definition}`,
        );
        await client.query(SQL);
      }),
    ).rejects.toThrow(INCOMPATIBLE);
  } finally {
    await db.drop();
  }
});
