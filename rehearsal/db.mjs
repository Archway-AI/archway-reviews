// Runs on the server, from the new version's folder, signed in as the owner of the Reviews database.
// "look" and "after" only read. "step" runs the 22 database files 0047 to 0068, the grant script and every check in ONE transaction: all of it stays, or nothing.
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
  if (!["look", "step", "built", "after"].includes(mode)) stop("look, step or after");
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
    const has = await applied();
    if (mode === "after") {
      await after(one, has);
      return;
    }
    const strange = has.filter((f) => !files.includes(f)),
      missing = files.filter((f) => !has.includes(f));
    if (strange.length)
      stop(`the database has files that the new version does not know: ${strange.join(", ")}`);
    if (missing.length && !same(missing, coming))
      stop(`other files are missing than expected: ${missing.join(", ")}`);
    // Two things that would only stop the step while Reviews is already down.
    const foreign = await all(
      `select c.relname::text as name from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v') and not pg_has_role(current_user, c.relowner, 'member')
        union all select p.oid::regprocedure::text from pg_proc p where p.pronamespace = 'public'::regnamespace and not pg_has_role(current_user, p.proowner, 'member')
          and not exists (select 1 from pg_depend x where x.classid = 'pg_proc'::regclass and x.objid = p.oid and x.deptype = 'e') order by 1`,
    );
    if (foreign.length)
      stop(
        `this sign-in does not own ${foreign.length} tables or functions, first ${foreign[0].name}`,
      );
    if (missing.length) {
      const bad = await one(
        "select count(*)::int as n from public.custom_question_definition where scope not in ('store', 'products') or (scope = 'products') is distinct from (cardinality(product_ids) > 0)",
      );
      if (bad.n) stop(`file 0053 would refuse ${bad.n} questions`);
    }
    if (mode === "look") {
      if (
        !(await one(
          "select rolsuper or pg_has_role(oid, 'pg_read_all_stats', 'usage') as yes from pg_roles where rolname = current_user",
        )).yes
      )
        say("NOTE: this sign-in cannot see open transactions of others. One could block the step.");
      const open = await all(
        "select coalesce(nullif(application_name, ''), usename::text) as who, floor(extract(epoch from now() - xact_start))::int as s from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend' and usename is distinct from 'reviews_app' and xact_start is not null order by xact_start",
      );
      for (const x of open.slice(0, 5))
        say(`NOTE: ${x.who} has had a transaction open for ${x.s} seconds. It can block the step.`);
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
    if ((await db.query("commit")).command !== "COMMIT") stop("the database did not keep the step");
    say(
      `database files: ${missing.length ? `${missing.length} files, ${missing[0].slice(0, 4)} to ${missing.at(-1).slice(0, 4)}` : "none left to run"}, in ${Date.now() - t} ms. Rights as in the runbook, ${parts} parts as in the rehearsal`,
    );
    say(`${was[0].n} shown reviews, all states and all rating counts are the same`);
    say("STEP DONE");
  } finally {
    await db.end().catch(() => {});
  } // an open transaction ends here without any change
}

// After going back: what the new version wrote and the version before does not know. Counts only.
async function after(one, has) {
  if (!has.includes(files.at(-1))) {
    say("left behind: nothing, the database step did not run");
    return;
  }
  const c =
    await one(`select (select count(*)::int from public.reply_command where email_status is not null) as replies,
    (select count(*)::int from public.review_media m join public.review r on r.tenant_id = m.tenant_id and r.id = m.review_id
      where m.status = 'pending' and m.requires_media_approval and r.state <> 'erased' and (r.state <> 'published' or r.current_revision > r.published_revision)) as pictures,
    (select count(*)::int from public.import_reply_restriction) as marks,
    (select count(*)::int from public.custom_question_definition where scope = 'variants') as variants,
    (select count(*)::int from public.customer_redaction_job where completed_at is null) + (select count(*)::int from public.tenant where redact_requested_at is not null and redacted_at is null) as deletions`);
  say(
    `left behind: ${c.replies} replies that may have gone out by email. Above 0: do not send them again.`,
  );
  say(
    `left behind: ${c.pictures} pictures that wait for their own approval. Above 0: a person rejects those that must not show, or they appear with the review.`,
  );
  say(
    `left behind: ${c.marks} marks for private replies. Above 0: no review import on this version.`,
  );
  say(
    `left behind: ${c.variants} questions for single variants. Above 0: the question list does not open.`,
  );
  say(`open deletions: ${c.deletions}. This version finishes them but leaves small remains.`);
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
    // What changes for this store with the release, as counts. A person reads them before the switch.
    const c = await one(
      `with clock as (select cur.submitted_at + make_interval(days => coalesce((select (p.config->>'deadline_days')::int from public.publish_policy p where p.tenant_id = $1 order by p.version desc limit 1), 14)) as due
          from public.review r join public.review_revision cur on cur.review_id = r.id and cur.n = r.current_revision
          where r.tenant_id = $1 and r.held_back_as is null and (r.state = 'pending' or (r.state = 'published' and r.current_revision > r.published_revision
            and not exists (select 1 from public.decision d where d.review_id = r.id and d.revision_n = r.current_revision and d.scope = 'revision' and d.action = 'reject'))))
      select (select count(*)::int from public.custom_question_definition q where q.tenant_id = $1 and q.display_on_review_card = false) as questions,
        (select count(*)::int from public.review_attribute a join public.custom_question_definition q on q.tenant_id = a.tenant_id and q.attribute_key = a.attribute_key where a.tenant_id = $1 and q.display_on_review_card = false) as answers,
        (select count(*)::int from public.review_attribute a join public.custom_question_definition q on q.tenant_id = a.tenant_id and q.attribute_key = a.attribute_key join public.review r on r.tenant_id = a.tenant_id and r.id = a.review_id
          where a.tenant_id = $1 and q.display_on_review_card = false and r.state = 'published') as answers_shown,
        (select count(*)::int from clock) as waiting_free,
        (select ceil(extract(epoch from min(due) - now()) / 86400)::int from clock) as due_days,
        (select count(*)::int from public.review where tenant_id = $1 and state = 'published' and app_verification_status = 'verified_buyer') as badges,
        (select count(*)::int from public.review_media m join public.review r on r.tenant_id = m.tenant_id and r.id = m.review_id where m.tenant_id = $1 and m.status = 'pending') as pictures,
        (select count(*)::int from public.checkout_cro_order_attribution where tenant_id = $1) as orders,
        (select string_agg(x.source || ' ' || x.n || ' (last ' || x.last || ')', ', ') from (select source, count(*) as n, max(created_at)::date as last from public.import_batch where tenant_id = $1 group by source order by source) x) as imports`,
      [s.id],
    );
    say(
      `  questions not on the card: ${c.questions}. Their answers, which leave the cards for good: ${c.answers}, of these on shown reviews ${c.answers_shown}`,
    );
    say(
      `  waiting and not held back by the old app: ${c.waiting_free}${c.waiting_free ? `, the first goes live by itself in ${c.due_days} days if nobody decides, in both versions` : ""}. Shown with a verified badge: ${c.badges}. Pictures that wait: ${c.pictures}`,
    );
    // The new version writes to Shopify (ratings, coupons) only when the connection names the store's own address.
    const link = await one(
      `select t.host::text as host, coalesce(i.install_state = 'installed' and i.uninstalled_at is null, false) as open, coalesce(lower(i.shop_domain) = lower(t.shop_key), false) as own, coalesce(i.deployment, 'default') <> 'default' as numbered
        from public.tenant t left join public.host_install i on i.tenant_id = t.id and i.host = t.host where t.id = $1`,
      [s.id],
    );
    if (link.host === "shopify")
      say(
        `  Shopify connection: ${!link.open ? "none, so nothing is written to Shopify, before and after" : !link.numbered ? "without the store's number, so nothing is written to Shopify, before and after" : link.own ? "works as before" : "NOTE, its address is not the store's own. The new version would stop writing ratings to Shopify. Look at that first."}`,
      );
    say(`  checkout test orders: ${c.orders}. Imports so far: ${c.imports ?? "none"}`);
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
  // Only an error that PostgreSQL itself sent has a severity. The text of any other one can name the address of the database.
  const text = e.severity
    ? String(e.message).replace(/postgres(ql)?:\/\/\S+/g, "<address>")
    : /^(Connection terminated|timeout expired)/.test(e.message)
      ? "the connection to the database broke or was not made in time"
      : `${e.name}, not sent by the database. Its text is left out, it can name the address`;
  say(`STOP: ${e.ours ? e.message : `${e.code ?? ""} ${text}`.trim()}`);
  process.exitCode = 1;
});
