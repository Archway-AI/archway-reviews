import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildStudioSession } from "../src/studio/server.ts";
import {
  CHECKOUT_CANONICAL_API_ORIGIN as CANON,
  extensionApiBase,
  parseStudioSession,
} from "../src/studio/session.ts";
import { CheckoutEditorGuide } from "../src/studio/views/CroView.tsx";
import { CustomerAccountCard } from "../src/studio/views/WidgetsView.tsx";

const SITE = new URL("https://studio.test/");
const CUSTOM = "https://reviews.acme.example";
const hasCopyField = (html: string) =>
  html.includes(">API base URL</label>") || html.includes(">Reviews address</label>");

describe("customer account origins are configured separately", () => {
  it("defaults to the canonical origin", () => {
    expect(buildStudioSession(SITE, {}).customerAccountAllowedOrigins).toEqual([CANON]);
  });

  it("reads STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS and keeps only safe origins", () => {
    const session = buildStudioSession(SITE, {
      STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS: `${CUSTOM}, http://evil.example`,
    });
    expect(session.customerAccountAllowedOrigins).toEqual([CUSTOM]);
    expect(session.checkoutAllowedOrigins).toEqual([CANON]);
  });

  it("never inherits the checkout origins", () => {
    const session = buildStudioSession(SITE, {
      REVIEWS_CHECKOUT_ALLOWED_ORIGINS: CUSTOM,
      STUDIO_CHECKOUT_API_ALLOWED_ORIGINS: CUSTOM,
    });
    expect(session.checkoutAllowedOrigins).toEqual([CUSTOM]);
    expect(session.customerAccountAllowedOrigins).toEqual([CANON]);
  });

  it("survives the session JSON round trip", () => {
    const session = buildStudioSession(SITE, {
      STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS: CUSTOM,
    });
    expect(
      parseStudioSession(JSON.parse(JSON.stringify(session))).customerAccountAllowedOrigins,
    ).toEqual([CUSTOM]);
  });
});

describe("Customer Account guide", () => {
  it("does not recommend a custom checkout origin the stock extension rejects", () => {
    const session = buildStudioSession(SITE, {
      REVIEWS_CHECKOUT_ALLOWED_ORIGINS: CUSTOM,
      REVIEWS_PUBLIC_API_URL: CUSTOM,
    });
    const html = renderToStaticMarkup(
      <CustomerAccountCard
        publicApiUrl={session.publicApiUrl}
        allowedOrigins={session.customerAccountAllowedOrigins}
      />,
    );
    expect(html).toContain("data-customer-account-url-warning");
    expect(html).not.toContain("API base URL for the block</");
    expect(html).not.toContain(`value="${CUSTOM}"`);
  });

  it("recommends a custom origin only when the customer account list names it", () => {
    const session = buildStudioSession(SITE, {
      STUDIO_CUSTOMER_ACCOUNT_API_ALLOWED_ORIGINS: CUSTOM,
      REVIEWS_PUBLIC_API_URL: CUSTOM,
    });
    const html = renderToStaticMarkup(
      <CustomerAccountCard
        publicApiUrl={session.publicApiUrl}
        allowedOrigins={session.customerAccountAllowedOrigins}
      />,
    );
    expect(html).not.toContain("data-customer-account-url-warning");
    expect(html).toContain(CUSTOM);
  });

  it.each(["http://localhost:3000", "http://api.reviews.archwayai.com", "https://localhost"])(
    "rejects %s and renders no copyable URL",
    (url) => {
      const html = renderToStaticMarkup(
        <CustomerAccountCard publicApiUrl={url} allowedOrigins={[CANON]} />,
      );
      expect(html).toContain("data-customer-account-url-warning");
      expect(html).not.toContain("API base URL for the block</");
      expect(html).not.toContain(`value="${url}"`);
    },
  );
});

describe("Checkout guide fallback", () => {
  it.each(["http://localhost:3000", "http://api.reviews.archwayai.com"])(
    "does not render a %s fallback as a copyable URL",
    (origin) => {
      const html = renderToStaticMarkup(
        <CheckoutEditorGuide publicApiUrl={null} allowedOrigins={[origin]} />,
      );
      expect(html).toContain("data-checkout-origin-warning");
      expect(html).not.toContain(`value="${origin}"`);
      expect(hasCopyField(html)).toBe(false);
    },
  );

  it("skips an unusable first fallback for the first valid one", () => {
    expect(extensionApiBase(null, ["http://localhost:3000", CUSTOM])).toEqual({
      value: CUSTOM,
      unsupportedOrigin: null,
    });
  });

  it("warns without a copy field when the public URL and every fallback fail", () => {
    const html = renderToStaticMarkup(
      <CheckoutEditorGuide
        publicApiUrl="http://localhost:3000"
        allowedOrigins={["http://localhost:3000"]}
      />,
    );
    expect(html).toContain("data-checkout-origin-warning");
    expect(html).not.toContain('value="http://localhost:3000"');
    expect(hasCopyField(html)).toBe(false);
  });

  it("still falls back to a valid allowed origin when the public URL is unsupported", () => {
    expect(extensionApiBase(`${CUSTOM}/x`, [CANON])).toEqual({
      value: CANON,
      unsupportedOrigin: CUSTOM,
    });
    const html = renderToStaticMarkup(
      <CheckoutEditorGuide publicApiUrl={`${CUSTOM}/x`} allowedOrigins={[CANON]} />,
    );
    expect(html).toContain("data-checkout-origin-warning");
    expect(hasCopyField(html)).toBe(true);
    expect(html).toContain(CANON);
    expect(html).toContain("allowedOrigins");
    expect(html).not.toMatch(/<details[^>]*>[\s\S]*allowedOrigins/);
  });

  it("shows the canonical origin with no warning when nothing is configured", () => {
    const html = renderToStaticMarkup(<CheckoutEditorGuide publicApiUrl={null} />);
    expect(html).not.toContain("data-checkout-origin-warning");
    expect(hasCopyField(html)).toBe(true);
    expect(html).toContain(CANON);
  });
});
