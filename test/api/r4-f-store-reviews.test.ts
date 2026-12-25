import { describe, expect, it, vi } from "vitest";
import { createStoreReviewsHandler } from "../../src/api/store-reviews.ts";
import { ReviewError } from "../../src/domain/errors.ts";
import type { StoreReviewsService } from "../../src/service/store-reviews.ts";

const ENDPOINT = "https://reviews.example.org/v1/pk_abcdefghijkl/store-reviews";

function handlerWith(submit: StoreReviewsService["submit"]) {
  return createStoreReviewsHandler({
    reads: { tenantForKey: async () => "tenant-1" },
    storeReviews: { page: vi.fn(), submit },
  });
}

const post = (body: string | ReadableStream<Uint8Array>) =>
  new Request(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" },
    body,
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);

describe("store reviews POST failure mapping", () => {
  it("lets an oversized-payload error out of the handler so the server answers 413, not 400", async () => {
    const submit = vi.fn();
    const tooLarge = Object.assign(new Error("payload_too_large"), {
      name: "PayloadTooLargeError",
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(tooLarge);
      },
    });
    await expect(handlerWith(submit)(post(body))).rejects.toMatchObject({
      name: "PayloadTooLargeError",
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it("still answers 400 invalid_content for a body that is not JSON", async () => {
    const res = await handlerWith(vi.fn())(post("not json"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_content" });
  });

  it("answers 404 not_found when the shop went inactive after its key was cached", async () => {
    const res = await handlerWith(async () => {
      throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
    })(post(JSON.stringify({ rating: 5, body: "Lovely shop." })));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("keeps every other illegal transition a 400 with its own code", async () => {
    const res = await handlerWith(async () => {
      throw new ReviewError("illegal_transition", { reason: "something_else" });
    })(post(JSON.stringify({ rating: 5, body: "Lovely shop." })));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "illegal_transition" });
  });
});
