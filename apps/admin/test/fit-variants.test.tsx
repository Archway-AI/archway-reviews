// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createReviewsAdminClient } from "../src/client.ts";
import { FitPanel } from "../src/studio/views/reviews/FitPanel.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { byText, click, deferred, mount, selectValue, settle } from "./dom-harness.tsx";

const variantId = "gid://shopify/ProductVariant/123";
const counts = { sampled: 10, narrow: 3 };
const variant = { variantId, current: counts, previous: counts };

async function productEvidence() {
  const empty = await createSampleReviewsAdminClient().getFitEvidence("boots");
  const data = { sampled: 10, matched: 4, mentions: { narrow: 3, standard: 1, wide: 0 } };
  return {
    ...empty,
    current: { ...empty.current, ...data },
    previous: { ...empty.previous, ...data },
    status: "mixed" as const,
    narrowShareChangePoints: 0,
    recurringNarrowFit: true,
    recurringVariants: [variant],
    fallback: null,
  };
}

it("claims a published review in the sample store without overwriting private fields", async () => {
  const client = createSampleReviewsAdminClient();
  const item = (await client.listDecidedReviews({ limit: 25 })).items.find(
    (entry) => entry.state === "published" && entry.productId,
  )!;
  const { version } = await client.getReviewFollowUp(item.id);
  const saved = await client.saveReviewFollowUp(item.id, {
    version,
    assignment: "claim",
    citation: { revision: item.revisionN, productId: item.productId! },
  });
  expect(saved.mine).toBe(true);
});
it("claims only a selected published citation after an explicit ownership check", async () => {
  const client = createSampleReviewsAdminClient();
  const data = await productEvidence();
  const citation = {
    reviewId: "rev-d-201",
    revision: 2,
    signal: "narrow" as const,
    quote: "Runs narrow.",
    domain: "footwear" as const,
  };
  const current = {
    ...data.current,
    citations: [citation, { ...citation, signal: "wide" as const }],
  };
  vi.spyOn(client, "getFitEvidence").mockResolvedValue({ ...data, current });
  const base = {
    reviewId: citation.reviewId,
    version: 3,
    mine: false,
    canRelease: false,
    note: "internal note",
    tags: [],
    owner: null,
    escalated: false,
    history: [],
  };
  const get = vi.spyOn(client, "getReviewFollowUp").mockResolvedValue(base);
  const late = deferred<Awaited<ReturnType<typeof client.saveReviewFollowUp>>>();
  const save = vi.spyOn(client, "saveReviewFollowUp").mockReturnValueOnce(late.promise);
  const changed = vi.fn();
  const view = mount(<FitPanel client={client} productId="boots" onClaim={changed} />);
  try {
    const press = (s: string) => click(byText(view.container, "button", s));
    press("Check published reviews");
    await settle();
    press("View variant evidence");
    await settle();
    expect(get).not.toHaveBeenCalled();
    expect(
      [...view.container.querySelectorAll("button")].filter(
        (el) => el.textContent === "Check follow-up",
      ),
    ).toHaveLength(1);
    press("Check follow-up");
    await settle();
    expect(get).toHaveBeenCalledWith(citation.reviewId);
    expect(save).not.toHaveBeenCalled();
    expect(view.container.textContent).not.toContain(base.note);
    press("Assign to me");
    await settle();
    expect(save).toHaveBeenCalledExactlyOnceWith(citation.reviewId, {
      version: 3,
      assignment: "claim",
      citation: { revision: 2, productId: "boots", variantId },
    });
    press("All variants");
    await settle();
    late.resolve({ ...base, version: 4, mine: true, owner: "demo", canRelease: true });
    await settle();
    expect(changed).toHaveBeenCalledOnce();
    expect(view.container.textContent).not.toContain("Assigned to you");
    get.mockResolvedValueOnce({ ...base, owner: "other" });
    press("Check follow-up");
    await settle();
    expect(view.container.textContent).toContain("Already assigned to a teammate");
    expect(save).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});

it("loads the chosen variant afresh and ignores a late response after returning to all variants", async () => {
  const client = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const empty = await client.getFitEvidence("boots");
  const late = deferred<typeof empty>();
  const get = vi
    .spyOn(client, "getFitEvidence")
    .mockResolvedValueOnce(product)
    .mockImplementationOnce(() => late.promise)
    .mockResolvedValueOnce(empty);
  const view = mount(<FitPanel client={client} productId="boots" />);
  try {
    const press = (name: string) => click(byText(view.container, "button", name));
    press("Check published reviews");
    await settle();
    expect(view.container.textContent).toContain("Narrow fit came up in both periods.");
    expect(view.container.textContent).toContain("Reviewers describe different fits.");
    expect(view.container.textContent).toContain(variantId);
    press("View variant evidence");
    expect(get).toHaveBeenLastCalledWith("boots", variantId, "en");
    press("All variants");
    await settle();
    expect(get).toHaveBeenLastCalledWith("boots", undefined, "en");
    late.resolve(product);
    await settle();
    expect(view.container.textContent).toContain("Too few");
    expect(view.container.textContent).not.toContain(variantId);
  } finally {
    view.unmount();
  }
});

it("keeps the active store's results when another store's product request completes", async () => {
  const a = createSampleReviewsAdminClient();
  const b = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const late = deferred<typeof product>();
  vi.spyOn(a, "getFitEvidence").mockImplementation(() => late.promise);
  const view = mount(<FitPanel client={a} productId="boots" />);
  try {
    click(byText(view.container, "button", "Check published reviews"));
    view.rerender(<FitPanel client={b} productId="boots" />);
    click(byText(view.container, "button", "Check published reviews"));
    await settle();
    late.resolve(product);
    await settle();
    expect(view.container.textContent).toContain("Too few");
    expect(view.container.textContent).not.toContain(variantId);
  } finally {
    view.unmount();
  }
});

it("accepts the optional variant breakdown and rejects malformed or undersized reports", async () => {
  const product = await productEvidence();
  const fetchImpl = vi.fn(async () => Response.json(product));
  const client = createReviewsAdminClient({ baseUrl: "https://admin.example.com", fetchImpl });
  expect(await client.getFitEvidence("boots")).toEqual(product);
  for (const invalid of [
    { ...product, recurringVariants: [variant, variant] },
    { ...product, recurringNarrowFit: false },
    { ...product, previous: { ...product.previous, truncated: true } },
    { ...product, current: { ...product.current, sampled: 9 } },
    { ...product, recurringVariants: [{ ...variant, previous: { sampled: 10, narrow: 4 } }] },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json(invalid));
    await expect(client.getFitEvidence("boots")).rejects.toMatchObject({
      code: "invalid_response",
    });
  }
  for (const invalid of [
    { ...variant, variantId: "a buyer" },
    { ...variant, current: { sampled: 9, narrow: 4 } },
    { ...variant, previous: { sampled: 10, narrow: 2 } },
    { ...variant, previous: { sampled: 10, narrow: 11 } },
  ]) {
    fetchImpl.mockResolvedValueOnce(Response.json({ ...product, recurringVariants: [invalid] }));
    await expect(client.getFitEvidence("boots")).rejects.toMatchObject({
      code: "invalid_response",
    });
  }
});

it("rejects an unsupported comparison from an older server without dropping a supported zero", async () => {
  const report = await productEvidence();
  const read = vi.fn(async () => Response.json(report));
  const client = createReviewsAdminClient({
    baseUrl: "https://admin.example.com",
    fetchImpl: read,
  });
  const sparse = {
    ...report,
    previous: { ...report.previous, matched: 0, mentions: { narrow: 0, standard: 0, wide: 0 } },
    recurringNarrowFit: false,
    recurringVariants: [],
  };
  for (const invalid of [
    { ...sparse, narrowShareChangePoints: 30 },
    { ...sparse, current: sparse.previous, narrowShareChangePoints: 0 },
    { ...sparse, previous: { ...report.previous, truncated: true } },
    { ...sparse, previous: { ...report.previous, sampled: 9 } },
  ]) {
    read.mockResolvedValueOnce(Response.json(invalid));
    await expect(client.getFitEvidence("boots")).rejects.toMatchObject({
      code: "invalid_response",
    });
  }
  read.mockResolvedValueOnce(Response.json({ ...sparse, narrowShareChangePoints: null }));
  expect((await client.getFitEvidence("boots")).narrowShareChangePoints).toBeNull();
  expect((await client.getFitEvidence("boots")).narrowShareChangePoints).toBe(0);
});

it.each(["en", "es"] as const)(
  "rechecks the %s trend and recurrence against the returned counts",
  async (language) => {
    const report = await productEvidence();
    const noNarrow = { matched: 3, mentions: { narrow: 0, standard: 3, wide: 0 } };
    const stable = {
      ...report,
      language,
      current: { ...report.current, ...noNarrow },
      previous: { ...report.previous, ...noNarrow },
      status: "mentions",
      recurringVariants: [],
      recurringNarrowFit: false,
    };
    const read = vi.fn(async () => Response.json(stable));
    const client = createReviewsAdminClient({
      baseUrl: "https://admin.example.com",
      fetchImpl: read,
    });
    const get = () => client.getFitEvidence("boots", undefined, language);
    for (const invalid of [
      { ...stable, recurringNarrowFit: true },
      { ...stable, narrowShareChangePoints: 10 },
      { ...stable, current: { ...stable.current, matched: 4 } },
      { ...stable, previous: { ...stable.previous, matched: 2 } },
      { ...stable, status: "mixed" },
    ]) {
      read.mockResolvedValueOnce(Response.json(invalid));
      await expect(get()).rejects.toMatchObject({ code: "invalid_response" });
    }
    expect(await get()).toEqual(stable);
    read.mockResolvedValueOnce(
      Response.json({
        ...stable,
        current: { ...report.current, sampled: 11 },
        status: "mixed",
        narrowShareChangePoints: 27.3,
      }),
    );
    expect((await get()).narrowShareChangePoints).toBe(27.3);
  },
);

it("requires the requested language and preserves the encoded variant when reading Spanish", async () => {
  const product = await productEvidence();
  const spanish = { ...product, language: "es" as const };
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL) => Response.json(spanish));
  const client = createReviewsAdminClient({ baseUrl: "https://admin.example.com", fetchImpl });
  await expect(client.getFitEvidence("boots")).rejects.toMatchObject({ code: "invalid_response" });
  expect(fetchImpl.mock.calls[0]?.[0]).toBe(
    "https://admin.example.com/v1/admin/ai/products/boots/fit-evidence",
  );
  expect(await client.getFitEvidence("boots", variantId, "es")).toEqual(spanish);
  expect(fetchImpl.mock.calls[1]?.[0]).toBe(
    "https://admin.example.com/v1/admin/ai/products/boots/fit-evidence?variantId=gid%3A%2F%2Fshopify%2FProductVariant%2F123&language=es",
  );
  fetchImpl.mockResolvedValueOnce(Response.json(product));
  await expect(client.getFitEvidence("boots", undefined, "es")).rejects.toMatchObject({
    code: "invalid_response",
  });
});

it("waits for an explicit check after a language change and ignores late results in either language", async () => {
  const client = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const late = deferred<typeof product>();
  const get = vi.spyOn(client, "getFitEvidence").mockImplementationOnce(() => late.promise);
  const view = mount(<FitPanel client={client} productId="boots" />);
  try {
    const language = view.container.querySelector("select")!;
    const press = () => click(byText(view.container, "button", "Check published reviews"));
    expect(language.value).toBe("en");
    press();
    selectValue(language, "es");
    expect(get).toHaveBeenCalledTimes(1);
    press();
    await settle();
    expect(get).toHaveBeenLastCalledWith("boots", undefined, "es");
    expect(view.container.textContent).toContain("Spanish phrases");
    expect(view.container.textContent).toContain("Only reviews tagged Spanish");
    expect(view.container.textContent).not.toContain("percentage points");
    expect(view.container.textContent).toContain("10 reviews with 3 or more mentioning width");
    expect(view.container.textContent).toContain("Too few");
    late.resolve(product);
    await settle();
    expect(view.container.textContent).not.toContain(variantId);
    selectValue(language, "en");
    expect(view.container.textContent).not.toContain("Too few");
    expect(get).toHaveBeenCalledTimes(2);

    const delayed = deferred<typeof product>();
    get.mockImplementationOnce(() => delayed.promise);
    selectValue(language, "es");
    press();
    view.rerender(<FitPanel client={client} productId="socks" />);
    expect(language.value).toBe("en");
    press();
    await settle();
    delayed.resolve({ ...product, language: "es" });
    await settle();
    expect(view.container.textContent).toContain("English phrases");
    expect(view.container.textContent).not.toContain(variantId);
  } finally {
    view.unmount();
  }
});

it("keeps the variant selected when checking a different language", async () => {
  const client = createSampleReviewsAdminClient();
  const product = await productEvidence();
  const get = vi.spyOn(client, "getFitEvidence").mockResolvedValueOnce(product);
  const view = mount(<FitPanel client={client} productId="boots" />);
  try {
    const press = (name: string) => click(byText(view.container, "button", name));
    press("Check published reviews");
    await settle();
    press("View variant evidence");
    await settle();
    selectValue(view.container.querySelector("select")!, "es");
    expect(view.container.textContent).toContain(variantId);
    expect(get).toHaveBeenCalledTimes(2);
    press("Check published reviews");
    await settle();
    expect(get).toHaveBeenLastCalledWith("boots", variantId, "es");
    expect(view.container.textContent).toContain(
      "Spanish phrases in published reviews for this variant",
    );
    press("All variants");
    await settle();
    expect(get).toHaveBeenLastCalledWith("boots", undefined, "es");
  } finally {
    view.unmount();
  }
});
