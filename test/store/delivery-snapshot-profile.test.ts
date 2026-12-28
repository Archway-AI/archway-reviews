import { expect, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createIntegrationDeliveryService } from "../../src/service/integration-delivery.ts";
import { reviewsAppPool } from "../support/db.ts";
import { withRepeatableReadTenantTransaction, withTenantTransaction } from "../../src/store/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, type World } from "../support/world.ts";

function percentiles(times: number[]) {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * times.length) - 1];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), times };
}

const appendBatch = `insert into integration_delivery
  (tenant_id,connector_id,connector_kind,action,event_id,status,
   created_at,next_attempt_at,lifecycle_generation)
  select $1,id,kind,'klaviyo.event','append-'||n,'pending',
    $2::timestamptz + n*interval '1 millisecond',$2::timestamptz + n*interval '1 millisecond',1
  from integration_connector cross join generate_series($3::int,$3::int+99) n
  where tenant_id=$1 and kind='klaviyo'`;

// One independent observation per batch. A sample can miss short waits and reads.
async function activity(world: World) {
  const { rows } = await world.pool.query<{
    transactions: number;
    readers: number;
    writers: number;
    locks: number;
    lwlocks: number;
  }>(`select count(*) filter (where xact_start is not null)::int as transactions,
      count(*) filter (where state='active' and query like '%from integration_delivery%')::int as readers,
      count(*) filter (where state='active' and query like 'insert into integration_delivery%')::int as writers,
      count(*) filter (where wait_event_type='Lock')::int as locks,
      count(*) filter (where wait_event_type='LWLock')::int as lwlocks
    from pg_stat_activity
    where datname=current_database() and pid <> pg_backend_pid() and backend_type='client backend'`);
  return rows[0]!;
}

async function concurrentProfile(
  world: World,
  counter: ReturnType<typeof createQueryCounter>,
  service: ReturnType<typeof createIntegrationDeliveryService>,
  large: string,
  small: string,
) {
  const now = world.clock.now();
  const expected = (code: number) =>
    JSON.stringify({
      schemaVersion: 1,
      kind: "zendesk",
      limit: 200,
      truncated: false,
      deliveries: [
        {
          connectorKind: "zendesk",
          action: "helpdesk.ticket",
          status: "pending",
          attempts: 1,
          lastStatusCode: code,
          createdAt: new Date(+now + 1),
          deliveredAt: null,
          retryAt: new Date(+now + 600_000),
        },
      ],
    });
  const bodies = new Map([
    [large, expected(429)],
    [small, expected(503)],
  ]);
  const rounds = 101;
  const warmups = 4;
  const largeReads: number[] = [];
  const smallReads: number[] = [];
  const inserts: number[] = [];
  const probes: Awaited<ReturnType<typeof activity>>[] = [];
  const smallByReaderSlot = [0, 1, 2].map((slot) => ({ slot, offered: 0, finishedLast: 0 }));
  let statements = 0;
  let started = 0;
  let rssStart = 0;
  let cpu = process.cpuUsage();
  for (let round = 0; round < warmups + rounds; round++) {
    // Three application connections serve four requests. Rotate which read
    // waits for a free connection. Finish the burst before submitting another.
    const tenants = [large, large, large];
    const slot = round % 3;
    tenants[slot] = small;
    counter.reset();
    if (round === warmups) {
      rssStart = process.memoryUsage().rss;
      cpu = process.cpuUsage();
      started = performance.now();
    }
    let inserting!: () => void;
    const observation = new Promise<void>((resolve) => {
      inserting = resolve;
    }).then(() => activity(world));
    const begin = performance.now();
    const write = withTenantTransaction(counter.pool, large, (db) => {
      const pending = db.query(appendBatch, [large, now, 100002 + round * 100]);
      inserting();
      return pending;
    }).then(({ rowCount }) => ({ rowCount, ms: performance.now() - begin }));
    const reads = tenants.map(async (tenant) => {
      const body = JSON.stringify(await service.exportDeliveries(tenant, "zendesk", lead));
      return { body, ms: performance.now() - begin };
    });
    const [batch, results, probe] = await Promise.all([write, Promise.all(reads), observation]);
    expect(batch.rowCount).toBe(100);
    expect(counter.statements).toHaveLength(16);
    expect(
      counter.statements.filter((sql) => sql.includes("from integration_delivery")),
    ).toHaveLength(3);
    expect(
      counter.statements.filter((sql) => sql.startsWith("insert into integration_delivery")),
    ).toHaveLength(1);
    for (const [i, result] of results.entries()) {
      expect(result.body).toBe(bodies.get(tenants[i]!));
      if (round >= warmups) (i === slot ? smallReads : largeReads).push(result.ms);
    }
    if (round >= warmups) {
      probes.push(probe);
      statements += counter.statements.length;
      inserts.push(batch.ms);
      const position = smallByReaderSlot[slot]!;
      position.offered++;
      if (results.every((result) => result.ms <= results[slot]!.ms)) position.finishedLast++;
    }
  }
  // Throughput includes the probe and checks between bursts. Operation
  // latencies run from burst release through commit and read serialization.
  const elapsedMs = performance.now() - started;
  const used = process.cpuUsage(cpu);
  const rssEnd = process.memoryUsage().rss;
  const overlap = probes.filter((p) => p.writers && p.transactions > 1).length;
  expect(overlap).toBeGreaterThan(0);
  const appended = (warmups + rounds) * 100;
  for (const tenant of [large, small]) {
    // No WHERE tenant_id here. The app role must see only the bound tenant.
    const { rows } = await withTenantTransaction(counter.pool, tenant, (db) =>
      db.query(
        `select count(*)::int as total,
        count(*) filter (where event_id like 'append-%')::int as appended,
        count(*) filter (where tenant_id <> $1)::int as foreign_rows
        from integration_delivery`,
        [tenant],
      ),
    );
    expect(rows).toEqual([
      tenant === large
        ? { total: 100001 + appended, appended, foreign_rows: 0 }
        : { total: 17, appended: 0, foreign_rows: 0 },
    ]);
  }
  return {
    rounds,
    warmups,
    connections: 3,
    statements,
    elapsedMs,
    readsPerSecond: ((largeReads.length + smallReads.length) * 1000) / elapsedMs,
    insertedRowsPerSecond: (inserts.length * 100 * 1000) / elapsedMs,
    clientCpuUs: used.user + used.system,
    rssStart,
    rssEnd,
    smallByReaderSlot,
    largeSparse: percentiles(largeReads),
    smallSparse: percentiles(smallReads),
    insert100: percentiles(inserts),
    polls: probes.length,
    writerWithAnotherTransaction: overlap,
    simultaneousReadWriteSamples: probes.filter((p) => p.writers && p.readers).length,
    lockSamples: probes.reduce((total, p) => total + p.locks, 0),
    lwlockSamples: probes.reduce((total, p) => total + p.lwlocks, 0),
  };
}

const mixed = process.env.REVIEWS_DELIVERY_PROFILE === "mixed";

// Fresh disposable databases keep both variants at the same starting cardinality.
it.runIf((mixed || process.env.REVIEWS_DELIVERY_PROFILE === "1") && !process.env.TEST_DATABASE_URL)(
  mixed
    ? "measures concurrent sparse reads and inserts across two tenants"
    : "measures broad, dense, sparse and empty connector snapshots with a neighboring tenant",
  async () => {
    const baseline = new Map<string, string>();
    const order = process.env.REVIEWS_DELIVERY_FIRST === "indexed" ? [true, false] : [false, true];
    for (const candidate of order) {
      const world = await createWorld();
      const app = await reviewsAppPool(world.pool, mixed ? 3 : 2);
      try {
        if (!candidate) {
          // This clone is owned by createWorld and is dropped when the fixture closes.
          const db = await world.pool.query("select current_database() as name");
          expect(db.rows[0].name).toMatch(/^t_[0-9a-f]{12}$/);
          await world.pool.query("drop index public.integration_delivery_connector_log");
        }
        const counter = createQueryCounter(app);
        const service = createIntegrationDeliveryService({
          pool: counter.pool,
          clock: world.clock,
          keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
          senderHmacSecret: "local-snapshot-profile",
          resolveHostIps: async () => {
            throw new Error("Unexpected lookup");
          },
          transportImpl: async () => {
            throw new Error("Unexpected delivery");
          },
        });
        const info = await app.query(
          "select current_user as role, current_setting('server_version_num')::int as version",
        );
        const { role, version } = info.rows[0];
        expect(role).toBe("reviews_app");
        expect(Math.floor(version / 10000)).toBe(18);
        const large = (await world.tenant()).id;
        const small = (await world.tenant()).id;
        for (const [tenant, rows] of [
          [large, 100001],
          [small, 17],
        ] as const) {
          await world.pool.query(
            `with connectors as (
           insert into integration_connector (tenant_id,kind,created_at,updated_at)
           values ($1,'klaviyo',$2,$2),($1,'zendesk',$2,$2)
           returning id,kind
         )
         insert into integration_delivery
           (tenant_id,connector_id,connector_kind,action,event_id,status,attempts,
            last_status_code,created_at,next_attempt_at,lifecycle_generation)
         select $1,id,kind,case when n=1 then 'helpdesk.ticket' else 'klaviyo.profile' end,
            'delivery-'||n,'pending',1,$4::int,$2::timestamptz + n*interval '1 millisecond',
            $2::timestamptz + interval '10 minutes',1
         from generate_series(1,$3::int) n
         join connectors on kind=case when n=1 then 'zendesk' else 'klaviyo' end`,
            [tenant, world.clock.now(), rows, mixed && tenant === small ? 503 : 429],
          );
        }
        await world.pool.query("analyze integration_delivery");
        const cases = [
          { name: "all", kind: null, count: 200 },
          { name: "dense", kind: "klaviyo", count: 200 },
          { name: "sparse", kind: "zendesk", count: 1 },
          { name: "empty", kind: "gorgias", count: 0 },
          { name: "neighbor", kind: null, count: 17 },
        ] as const;
        const size = await world.pool.query(
          "select coalesce(pg_relation_size(to_regclass('public.integration_delivery_connector_log')),0)::int as bytes",
        );
        const indexBytes = size.rows[0].bytes;
        expect(indexBytes > 0).toBe(candidate);
        if (mixed) {
          const results = await concurrentProfile(world, counter, service, large, small);
          console.log(
            JSON.stringify({
              profile: "delivery-concurrent",
              role,
              version,
              candidate,
              indexBytes,
              largeRows: 100001,
              smallRows: 17,
              ...results,
            }),
          );
          continue;
        }
        const samples = cases.map(() => [] as number[]);
        const before = process.cpuUsage();
        const rssStart = process.memoryUsage().rss;
        for (let round = 0; round < 105; round++) {
          for (let step = 0; step < cases.length; step++) {
            const i = (round + step) % cases.length;
            const { name, kind, count } = cases[i]!;
            counter.reset();
            const started = performance.now();
            const snapshot = await service.exportDeliveries(
              name === "neighbor" ? small : large,
              kind,
              lead,
            );
            const body = JSON.stringify(snapshot);
            const elapsed = performance.now() - started;
            expect(counter.statements).toHaveLength(4);
            expect(snapshot.deliveries).toHaveLength(count);
            expect(snapshot.truncated).toBe(count === 200);
            if (!baseline.has(name)) baseline.set(name, body);
            expect(body).toBe(baseline.get(name));
            if (round >= 4) samples[i]!.push(elapsed);
          }
        }
        const cpu = process.cpuUsage(before);
        const rssEnd = process.memoryUsage().rss;
        // Capture the actual query as the same tenant-bound role, outside the timed loops.
        const statement = counter.statements[2]!;
        expect(statement).toContain("integration_delivery");
        const scans = [];
        for (const { name, kind } of cases) {
          const tenant = name === "neighbor" ? small : large;
          const { rows } = await withRepeatableReadTenantTransaction(app, tenant, (db) =>
            db.query("explain (analyze,buffers,timing off,format json) " + statement, [
              tenant,
              kind,
              201,
            ]),
          );
          const plan = rows[0]["QUERY PLAN"][0].Plan;
          const nodes = [plan];
          for (const node of nodes) {
            nodes.push(...(node.Plans ?? []));
            if (node["Relation Name"] === "integration_delivery")
              scans.push({
                name,
                node: node["Node Type"],
                index: node["Index Name"] ?? null,
                rows: node["Actual Rows"],
                filtered: node["Rows Removed by Filter"] ?? 0,
                hits: node["Shared Hit Blocks"],
                reads: node["Shared Read Blocks"],
              });
          }
        }
        expect(new Set(scans.map((row) => row.name)).size).toBe(cases.length);
        const results = cases.map(({ name }, i) => {
          const times = samples[i]!;
          return {
            name,
            responseBytes: Buffer.byteLength(baseline.get(name)!),
            ...percentiles(times),
          };
        });
        // Writes follow all reads. Include BEGIN, tenant binding and COMMIT in the measured batch.
        const inserts: number[] = [];
        for (let round = 0; round < 105; round++) {
          counter.reset();
          const start = performance.now();
          const write = await withTenantTransaction(counter.pool, large, (db) =>
            db.query(appendBatch, [large, world.clock.now(), 100002 + round * 100]),
          );
          const duration = performance.now() - start;
          expect(write.rowCount).toBe(100);
          expect(counter.statements).toHaveLength(4);
          if (round >= 4) inserts.push(duration);
        }
        console.log(
          JSON.stringify({
            profile: "delivery-snapshot",
            role,
            version,
            candidate,
            indexBytes,
            insert100: percentiles(inserts),
            largeRows: 100001,
            smallRows: 17,
            rounds: 101,
            statements: 4,
            clientCpuUs: cpu.user + cpu.system,
            rssStart,
            rssEnd,
            scans,
            results,
          }),
        );
      } finally {
        await app.end();
        await world.close();
      }
    }
  },
  120000,
);
