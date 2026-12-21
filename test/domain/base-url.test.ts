import { describe, expect, it } from "vitest";
import { parseApiBaseUrl, pathSegment } from "../../src/domain/base-url.ts";

describe("parseApiBaseUrl", () => {
  it("accepts https and loopback http, trimming trailing slashes", () => {
    expect(parseApiBaseUrl("https://bff.example.com/reviews/")).toBe(
      "https://bff.example.com/reviews",
    );
    expect(parseApiBaseUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(parseApiBaseUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    expect(parseApiBaseUrl("http://127.5.6.7")).toBe("http://127.5.6.7");
    expect(parseApiBaseUrl("http://[::1]:3000")).toBe("http://[::1]:3000");
  });

  it.each([
    "",
    "/relative",
    "ftp://example.com",
    "javascript:void(0)",
    "http://example.com",
    "http://localhost.example.com",
    "http://127.0.0.1.example.com",
    "http://localhost@example.com",
    "https://user:pass@example.com",
    "https://example.com?x=1",
    "https://example.com/?",
    "https://example.com#frag",
    "https://example.com/#",
  ])("rejects %j", (raw) => {
    expect(() => parseApiBaseUrl(raw)).toThrow();
  });
});

describe("pathSegment", () => {
  it("encodes ordinary values", () => {
    expect(pathSegment("a/b c")).toBe("a%2Fb%20c");
  });

  it.each(["", ".", "..", "a\u0000b", "a\nb", "\u007f"])("rejects %j", (value) => {
    expect(() => pathSegment(value)).toThrow();
  });
});
