import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CANONICAL_API_ORIGIN,
  validateExtensionBaseUrl,
} from "../../../extensions/shared/api-base-url.ts";
import { CHECKOUT_CANONICAL_API_ORIGIN } from "../src/studio/session.ts";
import { CheckoutEditorGuide } from "../src/studio/views/CroView.tsx";
import { CustomerAccountCard } from "../src/studio/views/WidgetsView.tsx";

const CANON = "https://api.reviews.archwayai.com";

describe("validateExtensionBaseUrl", () => {
  it("accepts the canonical origin and keeps Studio in step with it", () => {
    expect(CANONICAL_API_ORIGIN).toBe(CHECKOUT_CANONICAL_API_ORIGIN);
    expect(validateExtensionBaseUrl(CANON)).toEqual({ ok: true, baseUrl: CANON });
  });
  it("drops trailing slashes", () => {
    expect(validateExtensionBaseUrl(`${CANON}/`)).toEqual({ ok: true, baseUrl: CANON });
    expect(validateExtensionBaseUrl(`${CANON}/api//`)).toEqual({
      ok: true,
      baseUrl: `${CANON}/api`,
    });
  });
  it.each([
    ["query string", `${CANON}/?a=1`, "query"],
    ["fragment", `${CANON}/#x`, "fragment"],
    ["userinfo", "https://user:pw@api.reviews.archwayai.com", "username"],
    ["http", "http://api.reviews.archwayai.com", "HTTPS"],
    ["unsupported origin", "https://evil.example.com", "not one the extension accepts"],
    ["garbage", "not a url", "valid"],
  ])("rejects %s", (_name, raw, text) => {
    const result = validateExtensionBaseUrl(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(text);
  });
  it("honours configured origins and localhost only when allowed", () => {
    expect(
      validateExtensionBaseUrl("https://reviews.acme.example", {
        allowedOrigins: ["https://reviews.acme.example"],
      }).ok,
    ).toBe(true);
    expect(validateExtensionBaseUrl("http://localhost:3000").ok).toBe(false);
    expect(validateExtensionBaseUrl("http://localhost:3000", { allowLocalhost: true }).ok).toBe(
      true,
    );
  });
});

const BAD = [
  `${CANON}/?a=1`,
  `${CANON}/#x`,
  "https://user:pw@api.reviews.archwayai.com",
  "http://api.reviews.archwayai.com",
  "https://reviews.other.example",
];

describe("Checkout guide", () => {
  it("shows a valid URL without a warning", () => {
    const html = renderToStaticMarkup(
      <CheckoutEditorGuide publicApiUrl={`${CANON}/`} allowedOrigins={[CANON]} />,
    );
    expect(html).toContain(CANON);
    expect(html).not.toContain("data-checkout-origin-warning");
  });
  it.each(BAD)("warns for %s", (url) => {
    const html = renderToStaticMarkup(
      <CheckoutEditorGuide publicApiUrl={url} allowedOrigins={[CANON]} />,
    );
    expect(html).toContain("data-checkout-origin-warning");
  });
});

describe("Customer account guide", () => {
  it("shows a valid URL without a warning", () => {
    const html = renderToStaticMarkup(<CustomerAccountCard publicApiUrl={`${CANON}/`} />);
    expect(html).toContain(CANON);
    expect(html).not.toContain("data-customer-account-url-warning");
  });
  it.each(BAD)("warns for %s and offers no copy field", (url) => {
    const html = renderToStaticMarkup(<CustomerAccountCard publicApiUrl={url} />);
    expect(html).toContain("data-customer-account-url-warning");
    expect(html).not.toContain("API base URL for the block</");
  });
});
