// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { ReviewsView } from "../src/studio/views/ReviewsView.tsx";
import { FileCheck } from "../src/studio/views/importing/FileCheck.tsx";
import { checkFile } from "../src/studio/views/importing/file-check.ts";
import { byText, click, mount, runtimeFor, setValue, settle } from "./dom-harness.tsx";

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
  vi.useRealTimers();
});
const signal = new AbortController().signal;
const yotpo = [
  "Review ID,Review Score,Review Content,Product ID,Published,Review Status,Comment Content,Comment Public,Review Creation Date,Published Image URL,Reviewer Type",
  'a,1,"private,\nmultiline",11,true,hidden,staff only,false,2025-02-01,https://example.org/photo,Verified Buyer',
  "a,5,good,yotpo_site_reviews,true,published,thanks,true,invalid,,",
  "c,2,,12,true,published,,,,,",
].join("\r\n");

describe("Local CSV preview", () => {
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
      "ReviewId,ProductId,Rating,Body,VideoUrls,Attribute Fit,Reply,Incentivized,VariantId\na,shopify-56,4.5,ok,clip,large,thanks,gifted,987",
      signal,
    );
    expect(r).toMatchObject({
      product: 1,
      published: 1,
      hasStatus: false,
      issues: {
        rating: { count: 1 },
        video: { count: 1 },
        disclosure: { count: 1 },
        variant: { count: 1 },
        extra: { count: 1 },
        reply: { count: 1 },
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
    expect(r.published + r.held + r.issues.skipped.count).toBe(r.total);
  });
  it("stops a superseded scan", async () => {
    await expect(checkFile("yotpo", yotpo, AbortSignal.abort())).rejects.toThrow();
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

describe("Review views", () => {
  const open = (client: ReturnType<typeof createSampleReviewsAdminClient>) => {
    const runtime = runtimeFor(client);
    const view = mount(<ReviewsView />, {
      runtime: { ...runtime, location: { ...runtime.location, tab: "published" } },
    });
    mounted.push(view);
    return view.container;
  };
  it("restores a named query and layout across navigation only in the same store session", async () => {
    const sample = createSampleReviewsAdminClient();
    const list = vi.spyOn(sample, "listDecidedReviews");
    const root = open(sample);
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
    click(button("Compact table"));
    setValue(root.querySelector('input[placeholder^="Search reviews"]')!, "unsubmitted");
    click(button("Save view"));
    expect(root.textContent).toContain("unsubmitted search is excluded");
    setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, "Morning");
    click(button("Save for this session"));
    expect(button("Morning")).toBeTruthy();
    click(button("Save view"));
    setValue(root.querySelector('input[autocomplete="off"][maxlength="48"]')!, " morning ");
    expect(root.textContent).toContain("already in use");
    mounted.pop()!.unmount();
    const other = open(createSampleReviewsAdminClient());
    await settle();
    expect(other.textContent).not.toContain("Morning");
    const back = open(sample);
    await settle();
    click(byText(back, "button", "Morning"));
    await settle();
    expect(list).toHaveBeenLastCalledWith({
      state: "published",
      replied: false,
      offset: 0,
      limit: 25,
    });
    expect(back.querySelector('[data-view-toggle="table"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    click(back.querySelector('[aria-label="Remove view Morning"]')!);
    expect(back.textContent).not.toContain("Morning");
  });
});
