import { expect, it } from "vitest";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createPublicSamplingHandler } from "../../src/api/sampling.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import type { CollectionService } from "../../src/service/collection.ts";
const expired = async () => {
  throw new ReviewError("stale_revision");
};
const collection = createCollectionHandler({
  collection: { loadFormByToken: expired } as unknown as CollectionService,
  requests: { handleOneClickUnsubscribe: async () => ({ ok: false, error: "x" }) },
});
const sample = createPublicSamplingHandler({
  sampling: { loadSampleForm: expired, submitSample: expired },
});
it.each([
  ["collect", collection, "newest review request email"],
  ["sample", sample, "The campaign no longer accepts reviews from this link."],
] as const)(
  "shows an expired %s link without leaking a token or changing JSON",
  async (path, handler, hint) => {
    const read = (accept: string) =>
      handler(
        new Request("https://reviews.test/v1/" + path + "/never-reflect-this", {
          headers: { accept },
        }),
      );
    const html = await read("text/html");
    expect(html.status).toBe(410);
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(html.headers.get("content-security-policy")).toContain("default-src 'none'");
    const text = await html.text();
    expect(text).toContain(hint);
    expect(text).not.toContain("never-reflect-this");
    expect(await (await read("application/json")).json()).toEqual({ error: "expired_token" });
  },
);
