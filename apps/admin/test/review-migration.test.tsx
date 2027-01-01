// @vitest-environment happy-dom
import { ServerPreview } from "../src/studio/views/importing/ServerPreview.tsx";
import { RatingsExport } from "../src/studio/views/reviews/RatingsExport.tsx";
import { SavedViews } from "../src/studio/views/reviews/SavedViews.tsx";
import { INITIAL_DECIDED_FILTERS } from "../src/studio/views/reviews/DecidedTab.tsx";
import type { ReviewExportRow } from "../../../src/domain/review-export.ts";
import type { SavedReviewView } from "../../../src/domain/review-views.ts";
import { FitPanel } from "../src/studio/views/reviews/FitPanel.tsx";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import { FileCheck } from "../src/studio/views/importing/FileCheck.tsx";
import { checkFile } from "../src/studio/views/importing/file-check.ts";
import { byText, click, deferred, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.useRealTimers();
});
const signal = new AbortController().signal;
const yotpo = [
  "Review ID,Review Score,Review Content,Product ID,Published,Review Status,Comment Content,Comment Public,Review Creation Date,Published Image URL,Reviewer Type",
  'a,1,"private,\nmultiline",11,true,hidden,staff only,false,2025-02-01,https://example.org/photo,Verified Buyer',
  "a,5,good,yotpo_site_reviews,true,published,thanks,true,,,",
  "c,2,,12,true,published,,,,,",
].join("\r\n");

describe("Local CSV preview", () => {
  it.each(["yotpo", "judgeme", "okendo"] as const)(
    "withholds %s affiliations and incentives regardless of rating",
    async (format) => {
      const payload = [
        "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,Afiliación,Tipo de incentivo",
        "a,42,1,Mala,published,employee,none",
        "b,42,5,Buena,published,none,coupon",
        "c,42,5,Otra,published,unknown,",
        "d,42,2,Normal,published,none,none",
      ].join("\n");
      expect(await checkFile(format, payload, signal)).toMatchObject({
        total: 4,
        published: 1,
        held: 3,
        publishedStars: { product: [0, 1, 0, 0, 0] },
        issues: { disclosure: { count: 3 } },
      });
    },
  );
  it.each(["yotpo", "judgeme", "okendo"] as const)(
    "checks translated %s columns in both previews",
    async (format) => {
      const payload = [
        "ID de la reseña,ID del producto,Puntuación de la reseña,Contenido de la reseña,Estado de la reseña,Respuesta del comercio,Respuesta pública,Reseña incentivada",
        "a,42,1,Mala,published,Gracias,true,no",
        "b,42,5,Buena,publicada,Privado,sí,no",
        "c,42,4,Otra,published,,,sí",
      ].join("\n");
      expect(await checkFile(format, payload, signal)).toMatchObject({
        total: 3,
        product: 3,
        published: 1,
        held: 2,
        hasStatus: true,
        publishedStars: { product: [1, 0, 0, 0, 0] },
        publicReplies: 1,
        privateReplies: 1,
        issues: {
          visibility: { examples: [2] },
          disclosure: { examples: [3] },
          rating: { count: 0 },
        },
      });
      const sample = await createSampleReviewsAdminClient().previewImport({ format, payload });
      expect(sample.rows).toMatchObject([
        { action: "create", rating: 1 },
        { action: "hold", privateReply: true },
        { action: "hold" },
      ]);
      await expect(
        checkFile(format, "Estado de la reseña," + payload, signal),
      ).rejects.toMatchObject({
        detail: { reason: "csv_duplicate_columns" },
      });
    },
  );

  it("excludes inconsistent Yotpo scores from the projected public counts", async () => {
    const r = await checkFile(
      "yotpo",
      [
        "Review ID,Review Score,Rating,Product ID,Review Content,Published",
        "a,1,5,11,Conflict,true",
        "b,2,2.0,11,Equal,true",
      ].join("\n"),
      signal,
    );
    expect(r.issues.scoreConflict).toEqual({ count: 1, examples: [1] });
    const sample = await createSampleReviewsAdminClient().previewImport({
      format: "yotpo",
      payload:
        "Review ID,Review Score,Rating,Product ID,Review Content,Published\na,1,5,11,Conflict,true",
    });
    expect(sample.rows[0]).toMatchObject({
      action: "reject",
      rating: null,
      reason: "score_conflict",
    });
    expect(r.publishedStars.product).toEqual([0, 1, 0, 0, 0]);
    expect(r.published).toBe(1);
  });
  it("counts multiline records, low ratings and restricted replies without retaining customer data", async () => {
    const r = await checkFile("yotpo", "\ufeff" + yotpo, signal);
    expect(r).toMatchObject({
      total: 3,
      product: 1,
      store: 1,
      published: 1,
      held: 1,
      pictures: 1,
      publicReplies: 1,
      privateReplies: 1,
      claims: 1,
      hasStatus: true,
      issues: {
        date: { examples: [2] },
        repeat: { examples: [2] },
        skipped: { examples: [3] },
        store: { count: 0 },
      },
    });
    expect(r.publishedStars).toEqual({ product: [0, 0, 0, 0, 0], store: [0, 0, 0, 0, 1] });
    expect(JSON.stringify(r)).not.toMatch(/multiline|staff only|example.org/);
  });
  it("shows unsupported data, unknown visibility and suspicious mappings", async () => {
    const r = await checkFile(
      "okendo",
      "ReviewId,ProductId,Rating,Body,VideoUrls,Attribute Fit,Reply,Incentivized,VariantId\na,shopify-56,4,ok,clip,large,thanks,gifted,987\nb,shopify-56,4.5,ok,,,,,",
      signal,
    );
    expect(r).toMatchObject({
      product: 1,
      published: 0,
      held: 1,
      hasStatus: false,
      issues: {
        rating: { count: 1 },
        skipped: { count: 1 },
        video: { count: 1 },
        disclosure: { count: 1 },
        variant: { count: 1 },
        // Okendo attributes import as review attributes, so they are counted, not warned about.
        extra: { count: 0 },
        reply: { count: 1 },
      },
      attributes: 1,
      skipped: 1,
      skippedByReason: { invalid_rating: 1 },
    });
  });
  it("skips unreadable dates as the CLI and the server do, instead of redating them", async () => {
    const r = await checkFile(
      "judgeme",
      [
        "id,product_id,rating,body,review_date,status",
        "jm-1,p,5,Good,2026-01-02 10:00:00 UTC,published",
        "jm-2,p,4,Good,31/31/2026,published",
        "jm-3,p,3,Good,,published",
      ].join("\n"),
      signal,
    );
    expect(r).toMatchObject({
      total: 3,
      ready: 2,
      published: 2,
      skipped: 1,
      skippedByReason: { invalid_date: 1 },
      issues: { invalidDate: { count: 1, examples: [2] }, date: { count: 1, examples: [3] } },
    });
    expect(r.publishedStars.product).toEqual([0, 0, 1, 0, 1]);
  });
  it("counts star-only rows, blocked mappings and manual holds separately", async () => {
    const r = await checkFile(
      "okendo",
      [
        "ReviewId,ProductId,Product ID,Rating,Body,DateCreated,Status",
        "a,shopify-10,10,1,,2025-01-01,approved",
        "b,11,10,5,Wrong,2025-01-01,approved",
        "c,10,,5,Good,2025-01-01,",
      ].join("\n"),
      signal,
    );
    expect(r).toMatchObject({
      total: 3,
      published: 1,
      held: 1,
      issues: {
        ratingOnly: { count: 1 },
        mapping: { examples: [2] },
        visibility: { examples: [3] },
      },
    });
  });
  it("retains Judge.me holds and limits examples", async () => {
    const r = await checkFile(
      "judgeme",
      "body,rating,curated,reply\n" + "ok,1,hidden,thanks\n".repeat(6),
      signal,
    );
    expect(r).toMatchObject({
      held: 6,
      published: 0,
      issues: { store: { count: 6, examples: [1, 2, 3] }, reply: { count: 6 } },
    });
  });
  it.each(["Body,body\na,b", "body,rating\nx,1,y", 'body,rating\n"x,2'])(
    "rejects ambiguous files in the preview",
    async (csv) => {
      await expect(checkFile("judgeme", csv, signal)).rejects.toThrow();
    },
  );
  it("separates published low and high scores from held rows for source comparison", async () => {
    const r = await checkFile(
      "judgeme",
      "product_id,rating,body,status\np,1,ok,published\np,5,ok,published\np,4,ok,hidden",
      signal,
    );
    expect(r.publishedStars.product).toEqual([1, 0, 0, 0, 1]);
    expect(r.published + r.held + r.skipped).toBe(r.total);
  });
  it("stops a superseded scan", async () => {
    await expect(checkFile("yotpo", yotpo, AbortSignal.abort())).rejects.toThrow();
  });
  it("warns about unsupported translated columns without displaying their contents", async () => {
    vi.useFakeTimers();
    const view = mount(
      <FileCheck source="yotpo" text={"Puntuación de la reseña,Notas internas\n5,Confidencial"} />,
    );
    mounted.push(view);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "unsupported column names",
    );
    expect(view.container.textContent).not.toMatch(/Confidencial|Notas internas/);
  });
  it("discards stale results as soon as the source changes", async () => {
    vi.useFakeTimers();
    const view = mount(<FileCheck source="yotpo" text={yotpo} />);
    mounted.push(view);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(view.container.textContent).toContain("Repeated review IDs");
    expect(view.container.textContent).toContain("24 hours");
    view.rerender(<FileCheck source="judgeme" text={"body,rating\nok,2"} />);
    expect(view.container.textContent).not.toContain("Repeated review IDs");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(view.container.textContent).toContain("No publication column");
  });
});

const openReviewViews = (client: ReturnType<typeof createSampleReviewsAdminClient>) => {
  const runtime = runtimeFor(client);
  const view = mount(<ReviewsView />, {
    runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
  });
  mounted.push(view);
  return view.container;
};

describe("Review views", () => {
  it("moves either way without changing pinned filters, team access or the default", async () => {
    const sample = createSampleReviewsAdminClient();
    const root = openReviewViews(sample);
    await settle();
    const button = (name: string) => byText(root, "button", name);
    for (const name of ["Morning", "Evening"]) {
      click(button("Save view"));
      setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, name);
      const boxes = root.querySelectorAll<HTMLInputElement>("form input[type=checkbox]");
      click(boxes[boxes.length - 1]!);
      if (name === "Evening") click(boxes[boxes.length - 2]!);
      click(button("Save changes"));
      await settle();
    }
    const action = (name: string) =>
      root.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
    click(action("Make default, Evening"));
    await settle();
    const before = await sample.getReviewViews();
    expect(before.views[1]).toMatchObject({ shared: true, pinned: true, defaultView: true });
    click(action("Move down, Morning"));
    await settle();
    const reordered = await sample.getReviewViews();
    expect(reordered.views).toEqual(before.views.toReversed());
    expect(root.textContent).toContain("Moved Morning to position 2 of 2");
    expect(action("Move down, Morning")).toBeNull();
    click(action("Move up, Morning"));
    await settle();
    expect((await sample.getReviewViews()).views).toEqual(before.views);
    click(action("Edit view Evening"));
    setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, "After hours");
    click(button("Save changes"));
    await settle();
    expect((await sample.getReviewViews()).views[1]).toEqual({
      ...before.views[1],
      name: "After hours",
    });
  });

  it("keeps private replies out of unanswered and classifies mixed threads by any site reply", async () => {
    const sample = createSampleReviewsAdminClient();
    const unanswered = await sample.listDecidedReviews({ state: "published", replied: false });
    const id = unanswered.items[0]!.id;
    const site = async () =>
      (await sample.exportReviewRows({ replied: "site" })).map((row) => row.id);
    const hidden = async () =>
      (await sample.exportReviewRows({ replied: "private" })).map((row) => row.id);
    expect(await hidden()).not.toContain(id);
    await sample.postReply(id, {
      body: "Thanks for the suggestion.",
      shownOnSite: false,
      emailed: true,
      recipientEmail: "example@example.invalid",
    });
    expect(await hidden()).toContain(id);
    expect(await site()).not.toContain(id);
    expect((await sample.exportReviewRows({ replied: false })).map((row) => row.id)).not.toContain(
      id,
    );
    await sample.postReply(id, {
      body: "Thanks for the feedback.",
      shownOnSite: true,
      emailed: false,
    });
    expect(await site()).toContain(id);
    expect(await hidden()).not.toContain(id);
  });

  it("restores filters and layout across navigation for the current store", async () => {
    const sample = createSampleReviewsAdminClient();
    const list = vi.spyOn(sample, "listDecidedReviews");
    const root = openReviewViews(sample);
    await settle();
    const button = (name: string) => byText(root, "button", name);
    click(button("Published without a reply"));
    await settle();
    expect(list).toHaveBeenLastCalledWith({
      state: "published",
      replied: false,
      offset: 0,
      limit: 25,
    });
    click(button("Filter"));
    click(byText(document.body, "button", "Compact table"));
    click(byText(document.body, "button", "Done"));
    setValue(root.querySelector('input[placeholder^="Search reviews"]')!, "unsubmitted");
    click(button("Save view"));
    expect(root.textContent).toContain("Search text is excluded");
    setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, "Morning");
    click(button("Save changes"));
    await settle();
    expect(button("Morning")).toBeTruthy();
    click(button("Save view"));
    setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, " morning ");
    expect(root.textContent).toContain("unique name");
    mounted.pop()!.unmount();
    const other = openReviewViews(createSampleReviewsAdminClient());
    await settle();
    expect(other.textContent).not.toContain("Morning");
    const back = openReviewViews(sample);
    await settle();
    click(byText(back, "button", "Morning"));
    await settle();
    expect(list).toHaveBeenLastCalledWith({
      state: "published",
      replied: false,
      offset: 0,
      limit: 25,
    });
    click(byText(back, "button", "Filter"));
    expect(document.querySelector('[data-view-toggle="table"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    click(byText(document.body, "button", "Done"));
    click(back.querySelector('[aria-label="Remove view Morning"]')!);
    await settle();
    expect(back.textContent).not.toContain("Morning");
  });
});

describe("Store-backed migration tools", () => {
  it("never uploads for a local preview and clears the report when the input changes", async () => {
    const previewImport = vi.fn(async () => ({
      id: "manifest",
      rows: [
        {
          row: 1,
          action: "hold" as const,
          reason: "disclosure",
          productId: "3",
          sourceVariantId: null,
          privateReply: true,
          rating: 4,
        },
      ],
    }));
    const client = { ...createSampleReviewsAdminClient(), previewImport };
    const view = mount(
      <ServerPreview client={client} format="judgeme" payload={"body,rating\ntest,4"} />,
    );
    mounted.push(view);
    await settle();
    expect(previewImport).not.toHaveBeenCalled();
    click(byText(view.container, "button", "Check against store"));
    await settle();
    expect(previewImport).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("disclosure");
    view.rerender(
      <ServerPreview client={client} format="judgeme" payload={"body,rating\nnew,5"} />,
    );
    expect(view.container.textContent).not.toContain("disclosure");
  });
  it("exports all matching pages, declining stale totals instead of downloading a partial file", async () => {
    const exportReviewRows = vi.fn(async () => []);
    const exportReviewRatings = vi.fn(async () => [
      { scope: "product" as const, id: "42", stars: [1, 0, 0, 0, 0] },
    ]);
    const view = mount(
      <RatingsExport
        client={{ ...createSampleReviewsAdminClient(), exportReviewRatings, exportReviewRows }}
        options={{ offset: 25, limit: 25, media: "image", state: "published", buyer: "verified" }}
        total={30}
      />,
    );
    mounted.push(view);
    click(byText(view.container, "button", "Export ratings"));
    await settle();
    expect(exportReviewRatings).toHaveBeenCalledWith({
      media: "image",
      state: "published",
      buyer: "verified",
    });
    expect(view.container.textContent).toContain("number of matches changed");
    click(byText(view.container, "button", "Export review index"));
    await settle();
    expect(exportReviewRows).toHaveBeenCalledWith({
      media: "image",
      state: "published",
      buyer: "verified",
    });
    expect(view.container.textContent).toContain("number of matches changed");
  });
  it.each(["client", "filter", "unmount"])(
    "discards a response after a change to %s",
    async (change) => {
      const pending = deferred<ReviewExportRow[]>();
      const sample = createSampleReviewsAdminClient();
      const client = { ...sample, exportReviewRows: () => pending.promise };
      const rows = await sample.exportReviewRows({});
      expect(rows.length).toBeGreaterThan(0);
      const options = { offset: 0, limit: 25 };
      const view = mount(<RatingsExport client={client} options={options} total={rows.length} />);
      mounted.push(view);
      const download = vi.spyOn(URL, "createObjectURL");
      try {
        click(byText(view.container, "button", "Export review index"));
        view.rerender(
          change === "unmount" ? null : (
            <RatingsExport
              client={change === "client" ? sample : client}
              options={change === "filter" ? { ...options, state: "published" } : options}
              total={rows.length}
            />
          ),
        );
        pending.resolve(rows);
        await settle();
        expect(download).not.toHaveBeenCalled();
        expect(view.container.textContent).not.toContain("Preparing file");
      } finally {
        download.mockRestore();
      }
    },
  );
  it("excludes private searches and sends versioned, explicitly shared operator filters", async () => {
    const setReviewViews = vi.fn(async (input: { version: number; views: SavedReviewView[] }) => ({
      ...input,
      version: 4,
      shared: [],
    }));
    const client = {
      ...createSampleReviewsAdminClient(),
      getReviewViews: async () => ({ version: 3, views: [], shared: [] }),
      setReviewViews,
    };
    const view = mount(
      <SavedViews
        client={client}
        layout="table"
        draft="buyer name"
        initial={INITIAL_DECIDED_FILTERS}
        filters={{
          ...INITIAL_DECIDED_FILTERS,
          search: "buyer name",
          from: "2025-03-01",
          buyer: "verified",
          media: "video",
          source: "import_yotpo",
        }}
        apply={() => {}}
      />,
    );
    mounted.push(view);
    await settle();
    const root = view.container;
    click(byText(root, "button", "Save view"));
    setValue(root.querySelector("input[maxlength]")!, "Migrated reviews");
    click(root.querySelector('input[type="checkbox"]')!);
    click(byText(root, "button", "Save changes"));
    await settle();
    const saved = setReviewViews.mock.calls[0]?.[0];
    expect(saved).toMatchObject({
      version: 3,
      views: [
        {
          layout: "table",
          shared: true,
          pinned: false,
          name: "Migrated reviews",
          filters: {
            from: "2025-03-01",
            buyer: "verified",
            media: "video",
            source: "import_yotpo",
          },
        },
      ],
    });
    expect(JSON.stringify(saved)).not.toMatch(/search|buyer name/);
    expect(root.textContent).toContain("Migrated reviews");
  });
});

it("fetches evidence on demand, abstains on sparse data and clears it on product changes", async () => {
  const client = createSampleReviewsAdminClient();
  const load = vi.spyOn(client, "getFitEvidence");
  const view = mount(<FitPanel client={client} productId="boots" />);
  mounted.push(view);
  expect(load).not.toHaveBeenCalled();
  click(byText(view.container, "button", "Check published reviews"));
  await settle();
  expect(load).toHaveBeenCalledWith("boots", undefined, "en");
  expect(view.container.textContent).toContain("Too few");
  view.rerender(<FitPanel client={client} productId="socks" />);
  expect(view.container.textContent).not.toContain("Too few");
});

it("flags email-only rows and conflicting permissions without showing private content", async () => {
  vi.useFakeTimers();
  const csv = [
    "body,rating,curated,reply,reply_is_public,reply_email_only",
    "Good,5,ok,Confidential A,false,true",
    "Fine,1,ok,Confidential B,true,true",
    "Nice,4,ok,Public,true,false",
  ].join("\n");
  expect(await checkFile("judgeme", csv, signal)).toMatchObject({
    publicReplies: 1,
    privateReplies: 2,
    issues: {
      emailOnly: { count: 1, examples: [1] },
      emailOnlyConflict: { count: 1, examples: [2] },
    },
  });
  const view = mount(<FileCheck source="judgeme" text={csv} />);
  mounted.push(view);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(view.container.textContent).toContain("Email-only replies");
  expect(view.container.textContent).toContain("Check conflicting or unclear email-only");
  expect(view.container.textContent).not.toContain("Confidential");
});

it("honors the Archway marker in translated migration copies", async () => {
  const csv = [
    "Puntuación de la reseña,Contenido de la reseña,Respuesta del comercio,Respuesta pública,reply_email_only",
    "5,Excelente,Confidencial,true,true",
  ].join("\n");
  for (const vendor of ["yotpo", "judgeme", "okendo"] as const) {
    expect(await checkFile(vendor, csv, signal)).toMatchObject({
      publicReplies: 0,
      privateReplies: 1,
      issues: { emailOnlyConflict: { count: 1 } },
    });
  }
});

it.each([
  ["yotpo", "Review ID,Product ID,Review Type,Review Score,Review Content", "site_review"],
  ["okendo", "ReviewId,ProductId,Handle,Rating,Body", "site_review"],
  ["judgeme", "id,product_id,review_type,rating,body", "store_review"],
  [
    "judgeme",
    "ID de la reseña,ID del producto,review_type,Puntuación de la reseña,Contenido de la reseña",
    "store_review",
  ],
] as const)(
  "distinguishes store review markers from implicit fallback for %s",
  async (vendor, header, marker) => {
    const result = await checkFile(
      vendor,
      [header, `s,,${marker},5,Delivery`, `c,42,${marker},5,Ambiguous`, "f,,,2,Fallback"].join(
        "\n",
      ),
      signal,
    );
    expect(result).toMatchObject({
      total: 3,
      store: 2,
      product: 0,
      issues: {
        store: { count: 1, examples: [3] },
        mapping: { count: 1, examples: [2] },
      },
    });
  },
);

it("keeps a conflicted view name visible and blocks a second save until reload", async () => {
  const client = createSampleReviewsAdminClient();
  const write = vi.spyOn(client, "setReviewViews").mockRejectedValue(new Error("conflict"));
  const view = mount(
    <SavedViews
      client={client}
      layout="table"
      draft=""
      initial={INITIAL_DECIDED_FILTERS}
      filters={INITIAL_DECIDED_FILTERS}
      apply={() => {}}
    />,
  );
  mounted.push(view);
  await settle();
  const root = view.container;
  click(byText(root, "button", "Save view"));
  setValue(root.querySelector("input[maxlength]")!, "Unanswered mugs");
  click(byText(root, "button", "Save changes"));
  await settle();
  expect(root.querySelector<HTMLInputElement>("input[maxlength]")?.value).toBe("Unanswered mugs");
  expect(byText<HTMLButtonElement>(root, "button", "Save changes").disabled).toBe(true);
  expect(root.querySelector("form [role=alert]")?.textContent).toContain("Reload views");
  expect(write).toHaveBeenCalledOnce();
});
