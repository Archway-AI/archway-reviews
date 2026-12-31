import { describe, expect, it, vi } from "vitest";
import {
  buildStudioSession,
  createReviewsStudioHandler,
  parseShadowMode,
  renderStudioHtml,
} from "../src/studio/server.ts";

const ORIGIN = "https://studio.example.test";
const ISSUER = "https://console.example.test";

function encodeSegment(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function fakeJwt(payload: Record<string, unknown>): string {
  return `${encodeSegment({ alg: "RS256", typ: "JWT" })}.${encodeSegment(payload)}.sig`;
}

describe("Wave 15 Studio BFF server helpers", () => {
  it("extracts operatorName from id_token during /api/auth/token exchange when access_token has no name", async () => {
    const idToken = fakeJwt({ sub: "usr_1", name: "Alex Rivera" });
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        access_token: "opaque-at",
        token_type: "Bearer",
        expires_in: 600,
        id_token: idToken,
      }),
    );
    const handler = createReviewsStudioHandler({
      env: {
        REVIEWS_API_URL: "https://api.example.test",
        CONSOLE_OIDC_ISSUER: ISSUER,
        CONSOLE_OIDC_CLIENT_ID: "reviews-studio",
      },
      clientDir: "/nonexistent",
      fetchImpl,
    });
    const res = await handler(
      new Request(`${ORIGIN}/api/auth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          code: "code-1",
          codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
          redirectUri: `${ORIGIN}/auth/callback`,
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accessToken: "opaque-at",
      expiresIn: 600,
      operatorName: "Alex Rivera",
    });
  });

  it("parses REVIEWS_SHADOW_MODE and SHADOW_MODE flags and renders crisp <title>Archway Reviews</title>", () => {
    expect(parseShadowMode({})).toBe(false);
    expect(parseShadowMode({ REVIEWS_SHADOW_MODE: "0" })).toBe(false);
    expect(parseShadowMode({ REVIEWS_SHADOW_MODE: "1" })).toBe(true);
    expect(parseShadowMode({ REVIEWS_SHADOW_MODE: "true" })).toBe(true);
    expect(parseShadowMode({ SHADOW_MODE: "1" })).toBe(true);
    expect(parseShadowMode({ SHADOW_MODE: "true" })).toBe(true);

    const liveShadow = buildStudioSession(new URL(`${ORIGIN}/`), {
      REVIEWS_API_URL: "https://api.example.test",
      REVIEWS_SHADOW_MODE: "1",
    });
    expect(liveShadow.shadowMode).toBe(true);
    expect(liveShadow.operator.initials).not.toBe("SO");

    const html = renderStudioHtml(liveShadow, {
      scripts: ["/assets/app.js"],
      styles: [],
      preloads: [],
    });
    expect(html).toContain("<title>Archway Reviews</title>");
    expect(html).not.toContain("Reviews · Connected store");
    expect(html).toMatch(/<p role="status"[^>]*>Opening Reviews…<\/p>/);
  });
});
