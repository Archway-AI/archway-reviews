import { loadavg } from "node:os";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAdminEmailTemplatesHandler } from "../../src/api/email-templates.ts";
import { DEFAULT_EMAIL_TEMPLATE, type RenderedEmail } from "../../src/domain/email-template.ts";
import { derivedKeyring } from "../../src/domain/keyring.ts";
import { createReviewCore } from "../../src/service/review-core.ts";
import { reviewsAppPool } from "../support/db.ts";
import { createQueryCounter } from "../support/query-counter.ts";
import { createWorld, lead, moderator, type World } from "../support/world.ts";

let world: World;
let pool: Awaited<ReturnType<typeof reviewsAppPool>>;
beforeAll(async () => {
  world = await createWorld();
  pool = await reviewsAppPool(world.pool);
});
afterAll(async () => {
  await pool.end();
  await world.close();
});

const previewUrl = "https://reviews.example.org/v1/admin/requests/email-preview";
const stores = [
  {
    host: "shopify",
    locale: "es",
    name: "Alba",
    first: "¿Qué tal tu pedido de Alba?",
    reminder: "Un pequeño recordatorio: comparte tu opinión con Alba",
    cta: "Escribir una opinión",
  },
  {
    host: "commerce",
    locale: "ja",
    name: "Haru",
    first: "Haruでのご注文はいかがでしたか？",
    reminder: "【リマインド】Haruへレビューをお寄せください",
    cta: "レビューを書く",
  },
] as const;

async function measure(
  host: string,
  scenario: string,
  counter: ReturnType<typeof createQueryCounter>,
  preview: () => Promise<RenderedEmail>,
  expected: RenderedEmail,
) {
  // Time the in-process request, handler, PostgreSQL and decoded response. Validate outside timing.
  const samples: number[] = [];
  const counts = new Set<number>();
  const reads = new Set<number>();
  const cpu = process.cpuUsage();
  for (let i = 0; i < 100; i++) {
    counter.reset();
    const start = performance.now();
    const actual = await preview();
    samples.push(performance.now() - start);
    counts.add(counter.statements.length);
    reads.add(
      counter.statements.filter(
        (sql) => sql.startsWith("select ") && !sql.startsWith("select set_config("),
      ).length,
    );
    if (
      actual.subject !== expected.subject ||
      actual.html !== expected.html ||
      actual.text !== expected.text
    )
      throw new Error("Preview output changed");
  }
  const used = process.cpuUsage(cpu);
  samples.sort((a, b) => a - b);
  expect(counts.size).toBe(1);
  expect(reads.size).toBe(1);
  const [selects] = reads;
  expect(selects).toBeGreaterThan(0);
  console.info(
    JSON.stringify({
      phase: "request-email-preview",
      host,
      scenario,
      samples: samples.length,
      statementsPerPreview: counter.statements.length,
      readsExcludingTenantSetup: selects,
      load1m: loadavg()[0],
      p50Ms: samples[49],
      p95Ms: samples[94],
      p99Ms: samples[98],
      maxMs: samples[99],
      nodeCpuMs: (used.user + used.system) / 1000,
      rssBytes: process.memoryUsage.rss(),
    }),
  );
}

it.each(stores)(
  "previews $host request languages without persisting drafts or sending",
  async (store) => {
    const { id } = await world.core.createTenant({
      host: store.host,
      shopKey: store.name + ".example",
    });
    const counter = createQueryCounter(pool);
    const core = createReviewCore({
      pool: counter.pool,
      clock: world.clock,
      keyring: derivedKeyring({ k1: new Uint8Array(32).fill(7) }, "k1"),
    });
    const send = vi.fn(async () => {
      throw new Error("A preview cannot deliver mail");
    });
    let activeTenant = id;
    const handle = createAdminEmailTemplatesHandler({
      pool: counter.pool,
      core,
      sender: { send },
      authenticate: async () => ({ tenantId: activeTenant, actor: moderator }),
    });
    const post = (body: unknown) =>
      handle(
        new Request(previewUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const preview = async (body: unknown = {}): Promise<RenderedEmail> => {
      const response = await post(body);
      if (response.status !== 200) throw new Error(`Unexpected preview status ${response.status}`);
      return (await response.json()) as RenderedEmail;
    };
    const { profile } = await core.exportProfile(id);
    expect(profile.widgets.defaultLocale).toBeUndefined();
    const initial = await preview();
    expect(initial.subject).toBe("How was your order from Your store?");
    expect(initial.html).toContain('<html lang="en" dir="ltr">');

    const saved = {
      ...profile,
      widgets: { ...profile.widgets, defaultLocale: store.locale },
      requestPolicy: {
        ...profile.requestPolicy,
        senderName: store.name,
        emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, heading: "Studio & Co {{storeName}}" },
      },
    };
    await world.core.applyProfile(id, saved, await world.core.planProfile(id, saved), lead);
    const original = await core.exportProfile(id);
    const first = await preview();
    expect(first.subject).toBe(store.first);
    expect(first.html).toContain(`<html lang="${store.locale}" dir="ltr">`);
    expect(first.text).toContain(store.cta);
    expect(first.html).toContain(`/v1/collect/preview?lang=${store.locale}&amp;productId=sample-1`);
    expect((await preview({ step: "reminder" })).subject).toBe(store.reminder);

    const draft = {
      locale: "ar",
      step: "reminder",
      emailTemplate: { ctaLabel: "Tell us & share" },
    };
    const rtl = await preview(draft);
    expect(rtl.subject).toBe(`تذكير سريع: شارك مراجعتك مع ${store.name}`);
    const last = await preview({ ...draft, step: "reminder_2" });
    expect(last.subject).toBe(`تذكير أخير: كيف كان طلبك من ${store.name}؟`);
    expect(last.html).toContain('<html lang="ar" dir="rtl">');
    expect((await post({ ...draft, step: "reminder_3" })).status).toBe(400);
    expect(rtl.html).toContain('<html lang="ar" dir="rtl">');
    expect(rtl.html).toContain(`Studio &amp; Co ${store.name}`);
    expect(rtl.text).toContain(`Studio & Co ${store.name}`);
    expect(rtl.html).toContain("Tell us &amp; share");
    expect(rtl.text).toContain("Tell us & share: https://reviews.example.org/v1/collect/preview");
    expect(rtl.text).toContain("إلغاء الاشتراك");
    const custom = await preview({
      locale: "he",
      emailTemplate: { subjectTemplate: "A note from {{storeName}}" },
    });
    expect(custom.subject).toBe(`A note from ${store.name}`);
    expect(custom.html).toContain('<html lang="he" dir="rtl">');
    expect(custom.text).toContain("כתיבת חוות דעת");
    for (const locale of ["es-MX", "", null, 42]) {
      const refused = await post({ locale });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: "invalid_content",
        detail: { issues: [expect.stringContaining("locale")] },
      });
    }

    // Switch the authenticated store on the same handler, then come back to the original.
    const other = await world.core.createTenant({
      host: store.host,
      shopKey: "other-" + store.name + ".example",
    });
    const german = {
      ...profile,
      widgets: { ...profile.widgets, defaultLocale: "de" },
      requestPolicy: { ...profile.requestPolicy, senderName: "Ginkgo" },
    };
    await world.core.applyProfile(
      other.id,
      german,
      await world.core.planProfile(other.id, german),
      lead,
    );
    activeTenant = other.id;
    const isolated = await preview();
    expect(isolated.subject).toBe("Wie war Ihre Bestellung bei Ginkgo?");
    expect(isolated.text).not.toContain("Studio & Co");
    activeTenant = id;
    expect(await preview()).toEqual(first);

    if (process.env.REVIEWS_EMAIL_PREVIEW_BENCH === "1") {
      await measure(store.host, "saved", counter, () => preview(), first);
      await measure(store.host, "rtl-reminder", counter, () => preview(draft), rtl);
    }
    expect(await preview()).toEqual(first);
    expect(await core.exportProfile(id)).toEqual(original);
    expect(send).not.toHaveBeenCalled();
  },
);
