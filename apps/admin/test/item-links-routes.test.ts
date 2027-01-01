import { describe, expect, it } from "vitest";
import { resolveStudioLocation, studioHref, studioItemHref } from "../src/studio/routes.ts";

describe("studioItemHref", () => {
  it("links a review on the All reviews tab", () => {
    expect(studioItemHref({ kind: "review", id: "rev-1" })).toBe(
      "/reviews?tab=published&review=rev-1",
    );
  });

  it("links a question on the Questions tab", () => {
    expect(studioItemHref({ kind: "question", id: "q-9" })).toBe("/reviews?tab=qa&question=q-9");
  });

  it("keeps shop, host, store_id and embedded from the current page", () => {
    const href = studioItemHref(
      { kind: "review", id: "rev-1" },
      {
        search:
          "?tab=integrations&shop=acme.myshopify.com&host=YWRtaW4&store_id=st_1&embedded=1&q=ignored",
      },
    );
    const url = new URL(href, "https://studio.test");
    expect(url.pathname).toBe("/reviews");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tab: "published",
      shop: "acme.myshopify.com",
      host: "YWRtaW4",
      store_id: "st_1",
      embedded: "1",
      review: "rev-1",
    });
  });

  it("sits under the mount prefix and escapes the id", () => {
    const href = studioItemHref(
      { kind: "question", id: "a b&c" },
      { basePath: "/modules/reviews/" },
    );
    expect(href.startsWith("/modules/reviews/reviews?")).toBe(true);
    expect(new URL(href, "https://studio.test").searchParams.get("question")).toBe("a b&c");
  });

  it("resolves back to the item it names", () => {
    for (const item of [
      { kind: "review", id: "7b7a3a3e-92f7-4d43-9a5f-3bd5a7f0f2f1" },
      { kind: "question", id: "q-9" },
    ] as const) {
      const url = new URL(
        studioItemHref(item, { basePath: "/m", search: "?shop=acme.myshopify.com" }),
        "https://studio.test",
      );
      const location = resolveStudioLocation(url.pathname, url.search, "", "/m");
      expect(location.route).toBe("reviews");
      expect(location.target).toEqual(item.kind === "review" ? { ...item, query: "" } : item);
    }
  });
});

describe("resolveStudioLocation item params", () => {
  it("opens a review on the default tab", () => {
    expect(resolveStudioLocation("/reviews", "?review=rev-1").target).toEqual({
      kind: "review",
      id: "rev-1",
      query: "",
    });
  });

  it("ignores a review param on the other tabs and other routes", () => {
    expect(resolveStudioLocation("/reviews", "?tab=queue&review=rev-1").target).toBeUndefined();
    expect(resolveStudioLocation("/reviews", "?tab=qa&review=rev-1").target).toBeUndefined();
    expect(resolveStudioLocation("/settings", "?review=rev-1").target).toBeUndefined();
    expect(resolveStudioLocation("/reviews", "?tab=published&question=q-1").target).toBeUndefined();
  });

  it("rejects ids that are empty, long or not plain", () => {
    for (const id of ["", "x".repeat(129), "a/b", "<script>", "a b"]) {
      const search = "?tab=published&review=" + encodeURIComponent(id);
      expect(resolveStudioLocation("/reviews", search).target).toBeUndefined();
    }
  });

  it("leaves every other location unchanged", () => {
    expect(resolveStudioLocation("/reviews", "?tab=qa")).toEqual({
      route: "reviews",
      tab: "qa",
      focus: false,
      embedded: false,
    });
    expect(studioHref("reviews", { tab: "qa" })).toBe("/reviews?tab=qa");
  });
});
