// Runs on the server, from the new version's folder, signed in as the owner of the Reviews database.
// "look" only reads. "step" runs the 22 database files 0047 to 0068, the grant script and every check in ONE transaction: all of it stays, or nothing.
// Prints counts, on/off values, role, table and file names, never a customer, a store's name or the address of the database. The one PROBE line names a store's public key.
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = process.cwd(),
  mode = process.argv[2],
  own = dirname(fileURLToPath(import.meta.url));
const pg = createRequire(`${here}/package.json`)("pg"),
  say = (...a) => console.log(...a);
const stop = (why) => {
  throw Object.assign(new Error(why), { ours: true });
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const url = process.env.DATABASE_URL || process.env.MIGRATION_DATABASE_URL;
const onOff = (v) => (v === true ? "ON" : v === false ? "off" : "UNREADABLE");
const LOCK_KEY = "7283450123"; // the one of src/store/migrate.ts, so that no other migration runs at the same time
const files = readdirSync(`${here}/migrations`)
  .filter((f) => f.endsWith(".sql") && f !== "schema.sql")
  .toSorted();
const coming = files.filter((f) => f >= "0047"),
  before = files.filter((f) => f < "0047");

// How the database is built, one line per part. No rows, no owners, no rights.
const BUILT = `select 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || case when a.attnotnull then ' not null' else '' end || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') as line
    from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') and a.attnum > 0 and not a.attisdropped
  union all select 'table ' || relname || ' rls ' || relrowsecurity || ' ' || relforcerowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
  union all select 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) || case when convalidated then '' else ' unchecked' end from pg_constraint where connamespace = 'public'::regnamespace and contype <> 'n'
  union all select 'index ' || pg_get_indexdef(indexrelid) || ' ' || indisvalid from pg_index join pg_class c on c.oid = indexrelid where c.relnamespace = 'public'::regnamespace
  union all select 'policy ' || polrelid::regclass || ' ' || polname || ' ' || polcmd::text || ' ' || polpermissive || ' ' || coalesce(pg_get_expr(polqual, polrelid), '-') || ' check ' || coalesce(pg_get_expr(polwithcheck, polrelid), '-') from pg_policy
  union all select 'function ' || p.oid::regprocedure || ' ' || md5(p.prosrc) || ' ' || p.prosecdef || ' ' || p.provolatile::text || ' ' || coalesce(array_to_string(p.proconfig, ','), '-') from pg_proc p
    where p.pronamespace = 'public'::regnamespace and not exists (select 1 from pg_depend x where x.classid = 'pg_proc'::regclass and x.objid = p.oid and x.deptype = 'e')
  union all select 'trigger ' || pg_get_triggerdef(t.oid) || ' ' || t.tgenabled::text from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal
  union all select 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' order by e.enumsortorder) from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typnamespace = 'public'::regnamespace group by t.typname
  union all select 'view ' || c.relname || ' ' || md5(pg_get_viewdef(c.oid)) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')`;

async function main() {
  if (!["look", "step", "built"].includes(mode)) stop("look or step");
  if (!url) stop("the settings file has neither DATABASE_URL nor MIGRATION_DATABASE_URL");
  if (
    before.length !== 47 ||
    coming.length !== 22 ||
    coming[0] !== "0047_review_workspace.sql" ||
    coming[21] !== "0068_rls_tenant_helper_and_comments.sql"
  )
    stop("the new version does not hold the 47 old and 22 new files");
  const db = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 8000,
    options: `-c lock_timeout=10000 -c statement_timeout=120000 -c search_path=public${mode === "step" ? "" : " -c default_transaction_read_only=on"}`,
  });
  db.on("error", () => {});
  const all = async (q, v) => (await db.query(q, v)).rows,
    one = async (q, v) => (await all(q, v))[0];
  const applied = async () =>
    (await all("select name from public.schema_migrations")).map((r) => r.name).toSorted();
  const built = async () => (await all(BUILT)).map((r) => r.line.replace(/\s+/g, " ")).toSorted();
  const as_tested = async (name) => {
    // schema-before.txt and schema-after.txt come from the rehearsal
    const want = readFileSync(`${own}/schema-${name}.txt`, "utf8").split("\n").filter(Boolean),
      is = await built(),
      extra = is.filter((l) => !want.includes(l)),
      gone = want.filter((l) => !is.includes(l));
    for (const l of extra.slice(0, 12)) say(`  only here: ${l.slice(0, 170)}`);
    for (const l of gone.slice(0, 12)) say(`  missing here: ${l.slice(0, 170)}`);
    if (extra.length || gone.length)
      stop(
        `the database is not built as in the rehearsal (${name}): ${extra.length} parts more, ${gone.length} fewer`,
      );
    return is.length;
  };
  const shown = () =>
    one(
      `select count(*)::int as n, md5(coalesce(string_agg(id::text || ':' || coalesce(published_revision::text, ''), ',' order by id), '')) as sum from public.review where state = 'published'`,
    );
  const states = () =>
    one(
      `select md5(coalesce(string_agg(id::text || ':' || state::text, ',' order by id), '')) as sum from public.review`,
    );
  const ratings = () =>
    one(
      `select md5(coalesce(string_agg((to_jsonb(s) - 'updated_at')::text, ',' order by (to_jsonb(s) - 'updated_at')::text), '')) as sum from public.store_rating_summary s`,
    );
  try {
    await db.connect();
    if (mode === "built") {
      for (const l of await built()) say(l);
      return;
    }
    const me = await one(
      "select r.rolsuper or r.rolbypassrls as free, r.rolsuper or pg_has_role(r.rolname, c.relowner, 'member') as owner, current_setting('server_version_num')::int as v from pg_roles r, pg_class c where r.rolname = current_user and c.oid = 'public.review'::regclass",
    );
    if (!me?.free) stop("this sign-in is held back by row level security, the files would fail");
    if (!me.owner) stop("this sign-in does not own the tables");
    if (Math.floor(me.v / 10000) !== 18)
      stop(`the database program is version ${me.v}, the rehearsal used 18`);
    if (!(await one("select 1 as yes from pg_roles where rolname = 'reviews_app'")))
      stop("there is no role reviews_app");
    const has = await applied(),
      strange = has.filter((f) => !files.includes(f)),
      missing = files.filter((f) => !has.includes(f));
    if (strange.length)
      stop(`the database has files that the new version does not know: ${strange.join(", ")}`);
    if (missing.length && !same(missing, coming))
      stop(`other files are missing than expected: ${missing.join(", ")}`);
    if (mode === "look") {
      say(
        missing.length
          ? `database: ${has.length} of ${files.length} files are in, ${missing.length} to come`
          : "database: NOTE, all files are in already, the step ran before",
      );
      say(
        `built as in the rehearsal, ${await as_tested(missing.length ? "before" : "after")} parts compared`,
      );
      await look(all, one);
      return;
    }
    let busy = 1;
    for (let i = 0; i < 15 && busy; i++) {
      busy = (
        await one(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and usename = 'reviews_app'",
        )
      ).n;
      if (busy) await new Promise((r) => setTimeout(r, 1000));
    }
    if (busy) stop("the app is still connected to the database");
    const t = Date.now();
    await db.query("begin");
    await db.query("select pg_advisory_xact_lock($1)", [LOCK_KEY]);
    if (!same(await applied(), has))
      stop("another program changed the database files at the same time");
    const was = [await shown(), await states(), await ratings()];
    for (const f of missing) {
      try {
        await db.query(readFileSync(`${here}/migrations/${f}`, "utf8"));
      } catch (e) {
        say(`stopped in ${f}`);
        throw e;
      }
      await db.query("insert into public.schema_migrations (name) values ($1)", [f]);
    }
    await db.query(readFileSync(`${here}/scripts/grant-app-role.sql`, "utf8"));
    const check = /returns `f, f, f, f, t[^]*?```sql\n([^]*?)```/.exec(
      readFileSync(`${here}/docs/pilot-cutover-runbook.md`, "utf8"),
    )?.[1];
    if (!check) stop("the runbook's check was not found");
    const v = (await db.query({ text: check, rowMode: "array" })).rows[0] ?? [];
    if (!same(v, [false, false, false, false, true, true, true, true, true, true]))
      stop(`the app's rights are not as the runbook says: ${v}`);
    if (!same(await applied(), files)) stop("not all files are in");
    if (!same([await shown(), await states(), await ratings()], was))
      stop("the shown reviews, the states or the rating counts differ after the step");
    const parts = await as_tested("after");
    await db.query("commit");
    say(
      `database files: ${missing.length ? `${missing.length} files, ${missing[0].slice(0, 4)} to ${missing.at(-1).slice(0, 4)}` : "none left to run"}, in ${Date.now() - t} ms. Rights as in the runbook, ${parts} parts as in the rehearsal`,
    );
    say(`${was[0].n} shown reviews, all states and all rating counts are the same`);
    say("STEP DONE");
  } finally {
    await db.end().catch(() => {});
  } // an open transaction ends here without any change
}

async function look(all, one) {
  const stores = await all(
    "select id from public.tenant where uninstalled_at is null and redacted_at is null order by created_at",
  );
  let auto = 0,
    seen = 0;
  for (const [i, s] of stores.entries()) {
    const r = await one(
      "select count(*)::int as n, count(*) filter (where state = 'published')::int as shown, count(*) filter (where state = 'pending')::int as waiting from public.review where tenant_id = $1",
      [s.id],
    );
    const publish = await one(
      "select config->'auto_publish_clean' as v from public.publish_policy where tenant_id = $1 order by version desc limit 1",
      [s.id],
    );
    const asks =
      (await one(
        "select config->'enabled' as v from public.request_policy where tenant_id = $1 order by version desc limit 1",
        [s.id],
      )) ??
      (await one(
        "select profile->'requestPolicy'->'enabled' as v from public.tenant_profile_revision where tenant_id = $1 order by version desc limit 1",
        [s.id],
      ));
    const coupons = await one(
      "select enabled as v from public.incentive_program where tenant_id = $1",
      [s.id],
    );
    if (publish || asks || r.n) seen++;
    if (publish && publish.v !== false) auto++;
    say(
      `store ${i + 1}: ${r.n} reviews, ${r.shown} shown, ${r.waiting} waiting. Publishing without a person ${publish ? onOff(publish.v) : "no row"}, asking buyers ${asks ? onOff(asks.v) : "no row, so off"}, coupons ${coupons ? onOff(coupons.v) : "no row, so off"}`,
    );
  }
  if (!stores.length || !seen) stop("no store data visible, so nothing above may be trusted");
  if (auto) stop(`${auto} store(s) publish reviews without a person. Look at that first.`);
  // One product with shown reviews, for a check of the public address. server.sh takes this line out before anything is logged.
  const x =
    await one(`select t.public_key as key, r.product_id as product from public.review r join public.tenant t on t.id = r.tenant_id
    where r.state = 'published' and r.product_id is not null and t.uninstalled_at is null and t.redacted_at is null group by 1, 2 order by count(*) desc, 1, 2 limit 1`);
  if (x)
    say(`PROBE /v1/${encodeURIComponent(x.key)}/products/${encodeURIComponent(x.product)}/reviews`);
  say("LOOKED");
}
main().catch((e) => {
  say(
    `STOP: ${e.ours ? e.message : `${e.code ?? ""} ${String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "<address>")}`.trim()}`,
  );
  process.exitCode = 1;
});
