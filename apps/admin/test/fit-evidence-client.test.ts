import { describe, expect, it } from "vitest";
import { compareFit, FIT_PERIOD, fitWindow } from "../../../src/domain/fit-evidence.ts";
import { createReviewsAdminClient } from "../src/client.ts";

const END = Date.parse("2026-03-01T00:00:00.000Z");
const REVIEWS = [
  { id: "r-1", revision: 1, body: "These boots run narrow across the toe box." },
  { id: "r-2", revision: 1, body: "The shoes run narrow, size up." },
];

/** The evidence exactly as the API serializes it, after the server built it. */
function served(): Record<string, unknown> {
  const evidence = compareFit(fitWindow(REVIEWS, END), fitWindow([], END - FIT_PERIOD));
  return JSON.parse(JSON.stringify(evidence)) as Record<string, unknown>;
}

function clientServing(body: unknown) {
  return createReviewsAdminClient({
    baseUrl: "https://reviews.example.test",
    fetchImpl: async () =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
  });
}

describe("fit evidence in the admin client", () => {
  it("accepts footwear evidence and citations as the server sends them", async () => {
    const body = served();
    expect(body.domain).toBe("footwear");
    const evidence = await clientServing(body).getFitEvidence("boots");
    expect(evidence.domain).toBe("footwear");
    expect(evidence.current.citations.map((citation) => citation.domain)).toEqual([
      "footwear",
      "footwear",
    ]);
  });

  it("refuses evidence for any other domain", async () => {
    await expect(
      clientServing({ ...served(), domain: "apparel" }).getFitEvidence("boots"),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });
});
