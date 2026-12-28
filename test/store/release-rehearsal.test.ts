// Rehearsal of one release: the real old program, the release's own database step, the real new program, and the old program again on the changed database.
// Made-up data only. Runs on a throwaway database.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import pg from "pg";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createCanonicalImportService } from "../../src/service/canonical-import.ts";
import { createReviewCore } from "../../src/service/review-core.ts";

const OLD_SHA = "88c457d9273576066c2816112458a75f7a3293a0",
  NEW_SHA = "49be6e7764d88dc847464f41636d5830af61aa4b";
const root = process.cwd(),
  work = mkdtempSync(join(tmpdir(), "rehearsal-")),
  rel = join(work, "release");
const say = (...a: unknown[]) =>
  process.stderr.write(
    "REHEARSAL " + a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n",
  );
const unpack = (sha: string, name: string) => {
  const d = join(work, name);
  mkdirSync(d);
  execFileSync("sh", ["-c", `git archive ${sha} | tar -x -C "${d}"`], {
    cwd: root,
    stdio: ["ignore", "ignore", "inherit"],
  });
  symlinkSync(join(root, "node_modules"), join(d, "node_modules"));
  return d;
};
let OLD = "",
  NEW = "";
const made: string[] = [];
const pools: pg.Pool[] = [];
const urlOf = (name: string) => {
  const u = new URL(inject("pgAdminUrl"));
  u.pathname = `/${name}`;
  return u.toString();
};
const admin = async (sql: string) => {
  const c = new pg.Client({ connectionString: inject("pgAdminUrl") });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
};
const empty = async () => {
  const name = `r_${randomBytes(6).toString("hex")}`;
  await admin(`create database ${name} template template0`);
  made.push(name);
  return name;
};
const poolOf = (name: string) => {
  const p = new pg.Pool({ connectionString: urlOf(name), max: 3 });
  p.on("error", () => {});
  pools.push(p);
  return p;
};
const node = (args: string[], cwd: string, env: Record<string, string>) =>
  new Promise<{ code: number; out: string }>((done) => {
    let out = "";
    const c = spawn(process.execPath, args, { cwd, env: { PATH: process.env.PATH ?? "", ...env } });
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("exit", (code) => done({ code: code ?? 99, out }));
  });
const db = async (mode: string, name: string, url = urlOf(name)) => {
  const r = await node([join(rel, "db.mjs"), mode], NEW, { DATABASE_URL: url });
  if (mode !== "built") {
    say(`${mode} -> ${r.code}`);
    r.out
      .split("\n")
      .filter(Boolean)
      .forEach((l) => say("   ", l.startsWith("PROBE") ? "PROBE (a line)" : l));
  }
  return r;
};
const migrateWith = async (tree: string, pool: pg.Pool) => {
  const m = await import(pathToFileURL(`${tree}/src/store/migrate.ts`).href);
  return (await m.migrate(pool, `${tree}/migrations/`)).applied as string[];
};
const grants = (tree: string, pool: pg.Pool) =>
  pool.query(readFileSync(`${tree}/scripts/grant-app-role.sql`, "utf8"));

beforeAll(async () => {
  OLD = unpack(OLD_SHA, "old");
  NEW = unpack(NEW_SHA, "new");
  mkdirSync(rel);
  copyFileSync(`${root}/rehearsal/db.mjs`, join(rel, "db.mjs"));
  await admin(
    "do $$ begin if not exists (select 1 from pg_roles where rolname='reviews_app') then create role reviews_app nologin nosuperuser nocreatedb nocreaterole nobypassrls; end if; exception when duplicate_object or unique_violation then null; end $$",
  );
}, 120_000);
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
  for (const n of made) await admin(`drop database if exists ${n} with (force)`);
}, 60_000);

const START = new Date("2026-12-20T09:00:00.000Z"),
  clock = { now: () => new Date(START) };
const key = new Uint8Array(32).fill(7),
  keyring = derivedKeyring({ k1: key }, "k1");
const ST = [
  "approved",
  "spam",
  "rejected",
  "hidden",
  "spam",
  "pending",
  "approved",
  "rejected",
  "spam",
  "hidden",
];
const rec = (i: number, status: string) => ({
  contract_version: "archway.migration.v1",
  entity_type: "review",
  source_system: "okendo",
  external_id: `r${i}`,
  source_updated_at: new Date(START.getTime() - 86_400_000 + i).toISOString(),
  source_created_at: "2024-03-05T10:00:00Z",
  is_deleted: false,
  product_external_id: String(100 + (i % 40)),
  product_name: `Kettle ${i % 40}`,
  reviewer_display_name: `Person ${i}`,
  reviewer_email: `p${i}@example.com`,
  rating: 1 + (i % 5),
  title: "T",
  body: `The lid of number ${i} leaks when it boils.`,
  status,
  sentiment: null,
  verified_buyer: i % 3 === 0,
  tags_json: null,
  payload_json: null,
});

/** A database as the live version leaves it: its own files, its own import, and rows in every table that the new files change. */
async function filled(total: number) {
  const name = await empty(),
    pool = poolOf(name);
  expect(await migrateWith(OLD, pool)).toHaveLength(47);
  await grants(OLD, pool);
  const core = createReviewCore({ pool, clock, keyring }),
    a = await core.createTenant({ host: "shopify", shopKey: "one.myshopify.com" }),
    b = await core.createTenant({ host: "shopify", shopKey: "two.myshopify.com" });
  const svc = createCanonicalImportService({ pool, clock, keyring } as never);
  for (let from = 0; from < total; from += 500)
    await svc.importCanonicalNdjson(a.id, {
      ndjson: Array.from({ length: Math.min(500, total - from) }, (_, k) =>
        JSON.stringify(rec(from + k, ST[(from + k) % ST.length]!)),
      ).join("\n"),
    } as never);
  await svc.importCanonicalNdjson(b.id, {
    ndjson: [rec(1, "approved"), rec(2, "spam")].map((x) => JSON.stringify(x)).join("\n"),
  } as never);
  const q = (sql: string, v: unknown[] = [a.id]) => pool.query(sql, v);
  await q(`insert into custom_question_definition (tenant_id, attribute_key, kind, label, options, display_on_review_card, scope, product_ids, created_at, updated_at) values
    ($1, 'age', 'profile_attribute', 'Age', '{Under 30,Over 30}', false, 'store', '{}', now(), now()), ($1, 'skin', 'profile_attribute', 'Skin', '{Dry,Oily}', true, 'store', '{}', now(), now()), ($1, 'use', 'profile_attribute', 'Use', '{Home,Work}', false, 'products', '{101,102}', now(), now())`);
  await q(`insert into review_attribute (tenant_id, review_id, attribute_key, attribute_label, value_text, created_at) select r.tenant_id, r.id, k.key, k.label, case when row_number() over (order by r.id) % 2 = 0 then k.one else k.two end, now()
    from review r cross join (values ('age','Age','Under 30','Over 30'), ('skin','Skin','Dry','Oily'), ('gone','Gone','x','y')) k(key, label, one, two) where r.tenant_id = $1`);
  await q(
    `insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height) select tenant_id, id, 'image', 'k/' || id, case when state = 'published' then 'published' else 'pending' end::media_status, 10, 10 from review where tenant_id = $1 order by id limit 300`,
  ).catch(async (e) => {
    say("media:", (e as Error).message);
    say(
      (
        await q(
          "select enumtypid::regtype::text t, string_agg(enumlabel, ',') l from pg_enum group by 1",
          [],
        )
      ).rows.filter((r) => /media/.test(r.t)),
    );
    throw e;
  });
  await q(
    `insert into product_question (tenant_id, product_id, body, state, submitted_at, published_at) select $1, (100 + g % 40)::text, 'Does it fit ' || g || '?', (array['pending','published','hidden','erased'])[1 + g % 4], now(), case when g % 4 = 1 then now() end from generate_series(1, 60) g`,
  );
  await q(
    `insert into product_answer (tenant_id, question_id, author_kind, author_display_name, body, state, created_at) select tenant_id, id, 'merchant', 'Shop', 'Yes.', 'published', now() from product_question where tenant_id = $1 and state = 'published'`,
  );
  await q(
    `insert into checkout_cro_order_attribution (tenant_id, order_id, cart_token, experiment_id, variant_key, order_total_cents, currency_code, attributed_at) select $1, 'o' || g, 'c' || g, 'exp_checkout_reviews_banner_v1', 'rating_plus_trust_grid', 2500 + g, 'USD', now() from generate_series(1, 80) g`,
  );
  await q(
    `insert into checkout_cro_daily_rollup (tenant_id, experiment_id, variant_key, day_utc, currency_code, sessions, orders, revenue_cents, revenue_sq_sum, updated_at) select $1, 'exp_checkout_reviews_banner_v1', 'rating_plus_trust_grid', date '2026-12-01' + g, 'USD', 10, 2, 5000, 12500000, now() from generate_series(1, 15) g`,
  );
  await q(
    `insert into incentive_program (tenant_id, enabled, reward_type, reward_value, code_prefix, expires_in_days, disclosure_text, updated_at) values ($1, false, 'percentage_off', 10, 'THX', 30, 'Reviewers got a coupon.', now())`,
  );
  await q(
    `insert into incentive_issuance (tenant_id, review_id, reward_type, reward_value, coupon_code, provider, state, issued_at, expires_at) select tenant_id, id, 'percentage_off', 10, 'THX' || row_number() over (), 'shopify', (array['pending','issued','revoked','erased'])[1 + (row_number() over ())::int % 4], now(), now() + interval '30 days' from review where tenant_id = $1 order by id limit 40`,
  );
  await q(
    `insert into review_request_order (tenant_id, order_id, customer_id, items, created_at, updated_at) select $1, 'o' || g, 'cust' || g, '[]', now(), now() from generate_series(1, 120) g`,
  );
  await q(
    `update review set order_id = 'o' || x.n from (select id, row_number() over (order by id) n from review where tenant_id = $1 limit 100) x where review.id = x.id`,
  ).catch((e) => say("orders on reviews left out:", (e as Error).message));
  await q(
    `insert into reply (tenant_id, review_id, shown_on_site, emailed, body, author_id, posted_at) select tenant_id, id, true, id::text < '8', 'Thanks!', 'p', now() from review where tenant_id = $1 and state = 'published' order by id limit 60`,
  );
  const n = async (s: string) => (await q(s, [])).rows[0];
  say(
    "filled:",
    await n(
      "select (select count(*) from review)::int reviews, (select count(*) from review where state='published')::int shown, (select count(*) from review_attribute)::int answers, (select count(*) from review where order_id is not null)::int with_order, (select count(*) from outbox where done_at is null)::int open_jobs",
    ),
  );
  return { name, pool, a, b };
}

const app = (tree: string, name: string, worker: boolean) => {
  // the real program, as the app's own role
  const url = new URL(urlOf(name));
  url.searchParams.set("options", "-c role=reviews_app");
  const port = 21000 + Math.floor(Math.random() * 9000),
    secret = () => randomBytes(32).toString("base64");
  let log = "",
    ended: number | null | undefined;
  const child = spawn(
    process.execPath,
    ["--max-old-space-size=512", "--max-http-header-size=16384", "src/runtime/server.ts"],
    {
      cwd: tree,
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(port),
        HTTP_WORKERS: "1",
        DATABASE_URL: url.toString(),
        APP_BASE_URL: "https://reviews.example.org",
        KEYRING_JSON: JSON.stringify({ k1: Buffer.from(key).toString("base64") }),
        KEYRING_PRIMARY_KEY_ID: "k1",
        CHECKOUT_SIGNING_SECRET: secret(),
        SENDER_HMAC_SECRET: secret(),
        ADMIN_HMAC_SECRET: secret(),
        ALLOW_IN_MEMORY_MEDIA: "true",
        WORKER_INTERVAL_MS: "1000",
        ...(worker ? {} : { REVIEWS_DISABLE_BACKGROUND_WORKER: "true" }),
      },
    },
  );
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  child.on("exit", (c) => {
    ended = c;
  });
  const base = `http://127.0.0.1:${port}`,
    get = (p: string) =>
      fetch(base + p).then(
        async (r) => ({ status: r.status, body: await r.text() }),
        () => ({ status: 0, body: "" }),
      );
  return {
    get,
    async up() {
      const until = Date.now() + 40_000;
      while (Date.now() < until && ended === undefined && (await get("/readyz")).status !== 200)
        await new Promise((r) => setTimeout(r, 200));
      return {
        healthz: (await get("/healthz")).status,
        readyz: (await get("/readyz")).status,
        ended: ended ?? "no",
      };
    },
    async down() {
      child.kill("SIGTERM");
      await new Promise<void>((r) => {
        if (ended !== undefined) return r();
        child.on("exit", () => r());
        setTimeout(() => child.kill("SIGKILL"), 9000).unref();
      });
      return [
        ...new Set(
          log
            .replace(/postgres(ql)?:\/\/\S+/g, "<address>")
            .split("\n")
            .filter(Boolean),
        ),
      ];
    },
  };
};
const ids = (body: string) => [...body.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]).toSorted();
const PAGES = (k: string) => [
  `/v1/${k}/products/100/reviews`,
  `/v1/${k}/products/106/reviews`,
  `/v1/${k}/reviews`,
  `/v1/${k}/store-reviews`,
  `/v1/public/${k}/products/101/qa`,
  `/v1/public/${k}/products/105/qa`,
  `/v1/public/${k}/products/106/attributes`,
  `/v1/public/${k}/products/106/topics`,
  `/v1/${k}/products/106/reviews?rating=2`,
  `/v1/${k}/products/106/reviews?sort=most_helpful`,
  `/v1/${k}/products/106/reviews?attributeKey=age&attributeValue=Under%2030`,
  `/v1/${k}/products/106/reviews?attributeKey=skin&attributeValue=Dry`,
  `/v1/public/${k}/products/106/attribute-summary`,
];
const counts = async (pool: pg.Pool) => {
  const t = (
    await pool.query("select tablename t from pg_tables where schemaname='public' order by 1")
  ).rows.map((r) => r.t as string);
  const o: Record<string, number> = {};
  for (const x of t) o[x] = (await pool.query(`select count(*)::int n from public.${x}`)).rows[0].n;
  return o;
};
const state = async (pool: pg.Pool) =>
  (
    await pool.query(
      "select md5(string_agg(id::text || state::text || coalesce(published_revision, 0)::text, ',' order by id)) s from review",
    )
  ).rows[0].s as string;
/** Runs one version for a while and compares the pages and what it wrote by itself. */
async function run(
  label: string,
  tree: string,
  f: Awaited<ReturnType<typeof filled>>,
  worker: boolean,
  was?: string[],
) {
  const before = await counts(f.pool),
    s = await state(f.pool),
    p = app(tree, f.name, worker),
    up = await p.up();
  say(label, "|", up);
  const pages = up.readyz === 200 ? await Promise.all(PAGES(f.a.publicKey).map(p.get)) : [];
  if (worker) await new Promise((r) => setTimeout(r, 7000));
  const admin401 = (await p.get("/v1/admin/setup")).status,
    log = await p.down();
  say(
    label,
    "| said:",
    log.slice(0, 12).map((l) => l.slice(0, 260)),
  );
  const after = await counts(f.pool),
    diff = Object.keys(after)
      .filter((k) => after[k] !== before[k])
      .map((k) => `${k} ${before[k]}>${after[k]}`);
  say(
    label,
    "| tables that changed by themselves:",
    diff,
    "states",
    s === (await state(f.pool)) ? "same" : "CHANGED",
    "admin without sign-in",
    admin401,
  );
  const out = pages.map((x) => `${x.status} ${x.body}`);
  say(
    label,
    "| pages:",
    pages.map(
      (x, i) =>
        `${x.status}/${x.body.length}/${ids(x.body).length}${was ? (out[i] === was[i] ? "=" : ids(was[i]!).join() === ids(x.body).join() ? "~" : "!") : ""}`,
    ),
  );
  if (was)
    out.forEach((x, i) => {
      if (x !== was[i]) {
        let k = 0;
        while (x[k] === was[i]![k]) k++;
        say(`   page ${i + 1} before:`, was[i]!.slice(Math.max(0, k - 60), k + 160));
        say(`   page ${i + 1} now:   `, x.slice(Math.max(0, k - 60), k + 160));
      }
    });
  expect(up.readyz).toBe(200);
  expect(log.filter((l) => /Maintenance failed|unhandled|error:/i.test(l))).toEqual([]);
  return out;
}
const dump = (label: string, text: string) => {
  const b = deflateRawSync(text).toString("base64");
  for (let i = 0, n = 0; i < b.length; i += 900, n++)
    process.stderr.write(`FILE ${label} ${String(n).padStart(4, "0")} ${b.slice(i, i + 900)}\n`);
};

it("releases 49be6e77 over 88c457d9 and goes back", { timeout: 400_000 }, async () => {
  // How each side is built by the normal way: the old files, then the new files with the new version's own runner, one transaction per file.
  const plain = await empty(),
    pp = poolOf(plain);
  await migrateWith(OLD, pp);
  await grants(OLD, pp);
  const b0 = await db("built", plain);
  expect(b0.code).toBe(0);
  writeFileSync(join(rel, "schema-before.txt"), b0.out);
  expect(await migrateWith(NEW, pp)).toHaveLength(22);
  await grants(NEW, pp);
  const b1 = await db("built", plain);
  expect(b1.code).toBe(0);
  writeFileSync(join(rel, "schema-after.txt"), b1.out);
  dump("schema-before.txt", b0.out);
  dump("schema-after.txt", b1.out);
  const f = await filled(Number(process.env.TOTAL ?? 2500)),
    files = async () =>
      (await f.pool.query("select count(*)::int n from schema_migrations")).rows[0].n as number,
    first = await state(f.pool);
  const look = await db("look", f.name);
  expect(look.code).toBe(0);
  expect(look.out).toContain("database: 47 of 69 files are in, 22 to come");
  expect(look.out).toContain("LOOKED");
  expect(await files()).toBe(47);
  const live = await run("old version, before the step", OLD, f, true);
  // Everything that must stop the step, each time without any change.
  const nothing = async () => {
    expect(await files()).toBe(47);
    expect(
      (await f.pool.query("select to_regclass('public.import_preview') t")).rows[0].t,
    ).toBeNull();
    expect((await db("built", f.name)).out).toBe(b0.out);
  };
  const asApp = new URL(urlOf(f.name));
  asApp.searchParams.set("options", "-c role=reviews_app");
  expect((await db("look", f.name, asApp.toString())).code).toBe(1);
  // The connection to Shopify in every state a store can have.
  const line = async (id: string, domain: string, number: string, state = "installed") => {
    await f.pool.query(
      "insert into host_install (tenant_id, host, deployment, shop_domain, install_state, installed_at, updated_at) values ($1, 'shopify', $3, $2, $4, now(), now()) on conflict (tenant_id) do update set deployment = excluded.deployment, shop_domain = excluded.shop_domain, install_state = excluded.install_state",
      [id, domain, number, state],
    );
    return (await db("look", f.name)).out;
  };
  expect(look.out.match(/Shopify connection: none/g)).toHaveLength(2);
  expect(await line(f.a.id, "one.myshopify.com", "default")).toContain(
    "without the store's number",
  );
  expect(await line(f.a.id, "other.myshopify.com", "123")).toContain("NOTE, its address is not");
  expect(await line(f.a.id, "one.myshopify.com", "123", "uninstalled")).toContain(
    "none, so nothing",
  );
  expect(await line(f.a.id, "One.myshopify.com", "123")).toContain("works as before");
  const early = await db("after", f.name);
  expect([early.code, early.out]).toEqual([
    0,
    expect.stringContaining("the database step did not run"),
  ]);
  // A sign-in that is no superuser, as on a careful server: fine while it owns everything, refused as soon as one function is not its own.
  const other = `else_${randomBytes(4).toString("hex")}`,
    owner = `owner_${randomBytes(4).toString("hex")}`;
  await f.pool.query(`create role ${other} nologin`);
  await f.pool.query(`create role ${owner} nologin nosuperuser bypassrls`);
  await f.pool.query(`do $$ begin execute format('grant %I to ${owner}', current_user); end $$`);
  const asOwner = new URL(urlOf(f.name));
  asOwner.searchParams.set("options", `-c role=${owner}`);
  const asOwnerLook = await db("look", f.name, asOwner.toString());
  expect(asOwnerLook.code).toBe(0);
  expect(asOwnerLook.out).toContain("cannot see open transactions of others");
  // A connection that fails names no address, no user and no password.
  const nowhere = await db("look", f.name, "postgres://some_user:some_word@127.0.0.1:1/some_db");
  expect(nowhere.code).toBe(1);
  expect(nowhere.out).toContain("STOP: ECONNREFUSED");
  expect(nowhere.out).not.toMatch(/127\.0\.0\.1|some_/);
  await f.pool.query("create function public.not_ours() returns int language sql as 'select 1'");
  await f.pool.query(`grant create on schema public to ${other}`);
  await f.pool.query(`alter function public.not_ours() owner to ${other}`);
  const guest = await db("look", f.name, asOwner.toString());
  expect(guest.code).toBe(1);
  expect(guest.out).toContain("does not own 1 tables or functions, first not_ours()");
  await f.pool.query("drop function public.not_ours()");
  await f.pool.query(`drop owned by ${other}`);
  await f.pool.query(`drop role ${other}`);
  await f.pool.query(`drop role ${owner}`);
  await f.pool
    .query("update custom_question_definition set product_ids = '{}' where attribute_key = 'use'")
    .then(
      async () => {
        expect((await db("look", f.name)).out).toContain("0053 would refuse 1 questions");
        await f.pool.query(
          "update custom_question_definition set product_ids = '{101,102}' where attribute_key = 'use'",
        );
      },
      (e) => say("a question that 0053 refuses cannot exist |", (e as Error).message),
    );
  await f.pool.query("alter table review add column drift int");
  for (const m of ["look", "step"]) {
    const r = await db(m, f.name);
    expect(r.code).toBe(1);
    expect(r.out).toContain("not built as in the rehearsal");
  }
  await f.pool.query("alter table review drop column drift");
  await nothing();
  await f.pool.query("create index shop_intake_recent on import_batch (tenant_id)");
  const late = await db("step", f.name);
  expect(late.code).toBe(1);
  expect(late.out).toContain("stopped in 0067");
  await f.pool.query("drop index shop_intake_recent");
  await nothing();
  await f.pool.query("insert into schema_migrations (name) values ('0048_other.sql')");
  expect((await db("step", f.name)).code).toBe(1);
  await f.pool.query("delete from schema_migrations where name = '0048_other.sql'");
  await nothing();
  const refused = app(NEW, f.name, false),
    r0 = await refused.up();
  say("new version on the old database |", r0, (await refused.down()).slice(0, 6));
  expect(r0.readyz).not.toBe(200);
  const s0 = await state(f.pool);
  expect(s0).toBe(first);
  const step = await db("step", f.name);
  expect(step.code).toBe(0);
  expect(step.out).toContain("STEP DONE");
  expect(await files()).toBe(69);
  expect((await db("built", f.name)).out).toBe(b1.out);
  expect(await state(f.pool)).toBe(s0);
  say(
    "answers after the step:",
    (
      await f.pool.query(
        "select attribute_key k, visibility v, count(*)::int n from review_attribute group by 1, 2 order by 1, 2",
      )
    ).rows,
  );
  const again = await db("look", f.name);
  expect(again.code).toBe(0);
  expect(again.out).toContain("the step ran before");
  expect((await db("step", f.name)).out).toContain("STEP DONE");
  await run("new version", NEW, f, true, live);
  expect(await state(f.pool)).toBe(s0);
  // Rows as the new version writes them, for the version before to meet.
  await f.pool.query(
    "insert into reply_command (tenant_id, command_id, review_id, reply_id, email_status) select tenant_id, gen_random_uuid(), review_id, id, 'accepted' from reply where emailed limit 5",
  );
  await f.pool.query(
    "insert into review_media (tenant_id, review_id, kind, storage_key, status, width, height, requires_media_approval) select tenant_id, id, 'image', 'late/' || id, 'pending', 10, 10, true from review where state in ('pending', 'published') order by state, id limit 260",
  );
  await f.pool.query(
    "insert into import_reply_restriction (tenant_id, reference_digest, product_digest, permission_digest) select id, sha256('a'), sha256('b'), sha256('c') from tenant",
  );
  const left = await db("after", f.name);
  expect(left.code).toBe(0);
  expect(left.out).toMatch(/left behind: [1-9]\d* replies/);
  expect(left.out).toMatch(/left behind: [1-9]\d* pictures/);
  expect(left.out).toContain("left behind: 2 marks");
  const late0 = async () =>
    (
      await f.pool.query(
        "select md5(string_agg(id::text || status::text, ',' order by id)) s from review_media where requires_media_approval",
      )
    ).rows[0].s as string;
  const media = await late0();
  await run("old version on the new database, with rows of the new one", OLD, f, true, live);
  expect(await late0()).toBe(media);
  expect(await state(f.pool)).toBe(s0);
  // The deadline, with a picture that needs its own approval. The new version leaves the picture waiting, the version before shows it.
  const due = async (label: string, tree: string) => {
    const { id } = (
      await f.pool.query(
        "select r.id from review r join review_media m on m.review_id = r.id and m.requires_media_approval where r.tenant_id = $1 and r.state = 'pending' and r.held_back_as is null order by r.id limit 1",
        [f.a.id],
      )
    ).rows[0] as { id: string };
    const c = await f.pool.connect();
    try {
      await c.query("set session_replication_role = replica");
      await c.query(
        "update review_revision set submitted_at = now() - interval '20 days' where review_id = $1",
        [id],
      );
    } finally {
      c.release(true);
    }
    expect((await db("look", f.name)).out).toContain("the first goes live by itself in -");
    await run(label, tree, f, true);
    const r = (
      await f.pool.query(
        "select r.state::text as state, (select string_agg(distinct m.status::text, ',') from review_media m where m.review_id = r.id and m.requires_media_approval) as picture from review r where r.id = $1",
        [id],
      )
    ).rows[0];
    say(label, "| the overdue review and its picture:", r);
    return r;
  };
  expect(await due("new version, one review is overdue", NEW)).toEqual({
    state: "published",
    picture: "pending",
  });
  expect(await due("old version on the new database, one review is overdue", OLD)).toEqual({
    state: "published",
    picture: "published",
  });
});
