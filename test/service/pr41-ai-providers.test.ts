import { describe, expect, it } from "vitest";
import {
  AiProviderError,
  createOpenAiAiProviders,
  createPinnedAiFetch,
  MAX_SUMMARY_PROMPT_CHARS,
  summaryUserMessage,
} from "../../src/service/ai-providers.ts";

const API_KEY = "sk-test-0123456789";

describe("AI provider limits", () => {
  it("keeps the summary prompt under budget and every review in it", () => {
    const reviews = Array.from({ length: 200 }, (_, i) => ({
      id: `r${i}`,
      revision: 1,
      rating: (i % 5) + 1,
      title: "t".repeat(2000),
      body: "b".repeat(2000),
    }));
    const message = summaryUserMessage(reviews);
    expect(message.length).toBeLessThanOrEqual(MAX_SUMMARY_PROMPT_CHARS);
    const parsed = JSON.parse(message) as { reviews: { rating: number; body: string }[] };
    expect(parsed.reviews.map((r) => r.rating)).toEqual(reviews.map((r) => r.rating));
    expect(new Set(parsed.reviews.map((r) => r.body.length)).size).toBe(1);
    expect(summaryUserMessage(reviews.slice(0, 3))).toContain("b".repeat(2000));
  });

  it("pins temperature 0 on OpenAI requests", async () => {
    let sent: Record<string, unknown> = {};
    const providers = createOpenAiAiProviders({
      apiKey: API_KEY,
      model: "gpt-test",
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init.body)) as Record<string, unknown>;
        return Response.json({
          choices: [{ message: { content: JSON.stringify({ draftBody: "Thanks." }) } }],
        });
      },
    });
    await providers.draftProvider({ id: "r", revision: 1, rating: 2, title: null, body: "Bad" });
    expect(sent.temperature).toBe(0);
  });

  it.each([
    { maxOutputTokens: 4097 },
    { maxResponseBytes: 1_048_577 },
    { timeoutMs: 120_001 },
    { baseUrl: "https://10.0.0.1" },
    { baseUrl: "https://169.254.169.254/latest" },
    { baseUrl: "https://metadata.google.internal" },
  ])("rejects out-of-range or private configuration %o", (extra) => {
    expect(() => createOpenAiAiProviders({ apiKey: API_KEY, model: "m", ...extra })).toThrow(
      AiProviderError,
    );
  });

  it("refuses to send to a host that resolves to a private address", async () => {
    const pinned = createPinnedAiFetch(async () => ["10.0.0.5"]);
    await expect(
      pinned("https://ai.example.org/v1/chat/completions", { method: "POST", body: "{}" }),
    ).rejects.toMatchObject({ code: "transport_failed" });
  });
});
