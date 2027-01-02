import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import * as checkoutBaseUrl from "../../extensions/checkout-ui-extension/src/api-base-url.ts";
import checkoutBlocks from "../../extensions/checkout-ui-extension/src/CheckoutBlocks.ts";
import { checkoutDecimals as extensionDecimals } from "../../extensions/checkout-ui-extension/src/checkout-currency.ts";
import type * as Contract from "../../extensions/checkout-ui-extension/src/render-contract.ts";
import * as accountBaseUrl from "../../extensions/customer-account-ui/src/api-base-url.ts";
import * as extDisclosure from "../../extensions/customer-account-ui/src/incentive-disclosure.ts";
import orderReviewsBlock, {
  buildOrderReviewsViewModel,
  fetchCustomerOrderReviewStatus,
} from "../../extensions/customer-account-ui/src/OrderReviewsBlock.ts";
import * as sharedBaseUrl from "../../extensions/shared/api-base-url.ts";
import type * as Server from "../../src/domain/checkout-cro.ts";
import { checkoutDecimals } from "../../src/domain/checkout-currency.ts";
import * as domainDisclosure from "../../src/domain/incentive-disclosure.ts";

const SELF_HOSTED = "https://reviews.acme.example/reviews";

afterEach(() => vi.unstubAllGlobals());

describe("extension copies of shared code stay in step", () => {
  const urls = [
    "https://reviews.your-store.com",
    "https://reviews.your-store.com/api//",
    SELF_HOSTED,
    `${SELF_HOSTED}/`,
    "https://reviews.acme.example:8443",
    " https://reviews.acme.example ",
    "",
    "   ",
    "not a url",
    "http://reviews.acme.example",
    "http://localhost:3000",
    "https://localhost",
    "https://api.localhost",
    "https://printer.local",
    "https://svc.internal",
    "https://router.home.arpa",
    "https://reviews",
    "https://127.0.0.1",
    "https://10.0.0.5",
    "https://0x7f.1",
    "https://[::1]",
    "https://[fd00::1]",
    "https://user:pw@reviews.acme.example",
    "https://reviews.acme.example/?a=1",
    "https://reviews.acme.example/#x",
  ];
  const optionSets = [
    undefined,
    { allowLocalhost: true },
    { allowAnyHttpsOrigin: true },
    { allowAnyHttpsOrigin: true, allowedOrigins: ["https://reviews.acme.example"] },
    { allowedOrigins: ["https://reviews.acme.example"] },
  ];
  const copies = [checkoutBaseUrl, accountBaseUrl];

  it("api-base-url.ts behaves the same in shared/ and in each extension", () => {
    for (const copy of copies) {
      expect(Object.keys(copy).toSorted()).toEqual(Object.keys(sharedBaseUrl).toSorted());
      for (const url of urls) {
        expect(copy.validateApiBaseUrlSetting(url)).toEqual(
          sharedBaseUrl.validateApiBaseUrlSetting(url),
        );
        expect(copy.apiBaseUrlSetupNotice(url)).toEqual(sharedBaseUrl.apiBaseUrlSetupNotice(url));
        for (const options of optionSets) {
          expect(copy.validateExtensionBaseUrl(url, options)).toEqual(
            sharedBaseUrl.validateExtensionBaseUrl(url, options),
          );
        }
      }
    }
  });

  it("checkout-currency.ts matches src/domain for every ISO 4217 code", () => {
    const codes = Intl.supportedValuesOf("currency");
    expect(codes.length).toBeGreaterThan(100);
    for (const code of [...codes, "", "usd"]) {
      expect(extensionDecimals(code), code).toBe(checkoutDecimals(code));
    }
  });

  it("customer-account-ui incentive-disclosure.ts stays in parity with src/domain/incentive-disclosure.ts", () => {
    expect(Object.keys(extDisclosure).toSorted()).toEqual(Object.keys(domainDisclosure).toSorted());
    const samples = [
      "We give 5s a generous, exclusive coupon.",
      "If your review is negative, we won't be giving you a coupon.",
      "Negative feedback should always be private.",
      "Free sample for giving us a big shoutout.",
      "Orders over $ 5 will earn loyalty points.",
      "Orders over SGD 5 will earn loyalty points.",
      "We send 5 lucky customers a coupon.",
      "Thank you for recommending improvements.",
      "Free sample. There is no reward for recommending us.",
      "Filter <5 µm / flow >10 L/min",
    ];
    for (const sample of samples) {
      expect(extDisclosure.isRatingGatedCopy(sample), sample).toBe(
        domainDisclosure.isRatingGatedCopy(sample),
      );
      expect(extDisclosure.disclosureProblem(sample), sample).toBe(
        domainDisclosure.disclosureProblem(sample),
      );
    }
    const vm = buildOrderReviewsViewModel({
      ok: true,
      incentiveOffered: false,
      items: [
        {
          productId: "p-filter",
          title: "Filter <5 µm / flow >10 L/min",
          status: "not_reviewed",
        },
        {
          productId: "p-quoted-html",
          title: '<span title="Flow >10 L/min">Filter <5 µm / flow >10 L/min</span>',
          status: "not_reviewed",
        },
      ],
    });
    const items = vm.filter((node) => node.type === "item");
    expect(items.map((node) => node.title)).toEqual([
      "Filter <5 µm / flow >10 L/min",
      "Filter <5 µm / flow >10 L/min",
    ]);
  });

  it("render-contract.ts stays compatible with the server's wire types", () => {
    expectTypeOf<Server.RenderedCheckoutBlock>().toExtend<Contract.RenderedCheckoutBlock>();
    expectTypeOf<Contract.CheckoutBlockRenderRequest>().toExtend<Server.CheckoutBlockRenderRequest>();
  });

  it.each(["checkout-ui-extension", "customer-account-ui"])(
    "%s typechecks on its own, importing nothing outside its directory",
    (dir) => {
      const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
      const project = fileURLToPath(
        new URL(`../../extensions/${dir}/tsconfig.json`, import.meta.url),
      );
      // rootDir: "src" makes tsc reject any import that resolves outside the extension.
      expect(() =>
        execFileSync(process.execPath, [tsc, "--noEmit", "-p", project], { stdio: "pipe" }),
      ).not.toThrow();
    },
    30_000,
  );
});

describe("validateExtensionBaseUrl for self-hosted installs", () => {
  const { validateExtensionBaseUrl, validateApiBaseUrlSetting } = sharedBaseUrl;

  it("accepts no origin by default: there is no hosted fallback", () => {
    for (const url of ["https://reviews.acme.example", "https://api.reviews.archwayai.com"]) {
      const result = validateExtensionBaseUrl(url);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("not one the extension accepts");
    }
  });

  it("accepts any public HTTPS host and keeps its mount path", () => {
    expect(validateExtensionBaseUrl(`${SELF_HOSTED}/`, { allowAnyHttpsOrigin: true })).toEqual({
      ok: true,
      baseUrl: SELF_HOSTED,
    });
    expect(validateApiBaseUrlSetting(` ${SELF_HOSTED} `)).toEqual({
      ok: true,
      baseUrl: SELF_HOSTED,
    });
  });

  it.each([
    ["http", "http://reviews.acme.example", "HTTPS"],
    ["localhost", "https://localhost:8443", "public domain"],
    ["a *.localhost name", "https://api.localhost", "public domain"],
    ["an mDNS name", "https://reviews.local", "public domain"],
    ["an internal name", "https://reviews.internal", "public domain"],
    ["a single-label name", "https://reviews", "public domain"],
    ["loopback IPv4", "https://127.0.0.1", "public domain"],
    ["private IPv4", "https://192.168.1.10", "public domain"],
    ["a hex IPv4", "https://0x7f.1", "public domain"],
    ["IPv6", "https://[::1]", "public domain"],
    ["userinfo", "https://user@reviews.acme.example", "username"],
    ["a query", "https://reviews.acme.example/?a=1", "query"],
    ["a fragment", "https://reviews.acme.example/#x", "fragment"],
    ["a blank setting", "  ", "empty"],
  ])("rejects %s", (_name, raw, reason) => {
    const result = validateApiBaseUrlSetting(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  });

  it("lets an explicit allowedOrigins list win over any-origin mode", () => {
    expect(
      validateApiBaseUrlSetting("https://reviews.acme.example", ["https://other.example"]).ok,
    ).toBe(false);
    expect(
      validateExtensionBaseUrl("https://reviews.acme.example", {
        allowAnyHttpsOrigin: true,
        allowedOrigins: ["https://other.example"],
      }).ok,
    ).toBe(false);
  });
});

interface FakeElement {
  readonly tag: string;
  readonly attributes: Record<string, string>;
  readonly children: FakeElement[];
  textContent: string;
}

function text(node: FakeElement): string {
  return [node.textContent, ...node.children.map(text)].filter(Boolean).join(" ");
}

function stubDocument() {
  const renders: FakeElement[][] = [];
  vi.stubGlobal("document", {
    body: { replaceChildren: (...children: FakeElement[]) => renders.push(children) },
    createElement: (tag: string): FakeElement => {
      const node: FakeElement = { tag, attributes: {}, children: [], textContent: "" };
      return Object.assign(node, {
        append: (...children: FakeElement[]) => node.children.push(...children),
        setAttribute: (key: string, value: string) => (node.attributes[key] = value),
      });
    },
  });
  return renders;
}

const signal = (value: unknown) => ({ value, subscribe: vi.fn() });

describe("checkout block entry", () => {
  function stubCheckout(apiBaseUrl: string | undefined, editor?: { type: string }) {
    const renders = stubDocument();
    const fetchImpl = vi.fn(async (_input: string) =>
      Response.json({
        blocks: [
          {
            id: "b",
            slot: "before_express_checkout",
            order: 0,
            type: "callout_banner",
            tone: "info",
            title: "Free returns",
            body: "30 days",
          },
        ],
        cartAttributes: {},
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    vi.stubGlobal("shopify", {
      settings: signal(apiBaseUrl === undefined ? {} : { api_base_url: apiBaseUrl }),
      checkoutToken: signal("co-1"),
      sessionToken: { get: async () => "session" },
      ...(editor ? { extension: { editor } } : {}),
    });
    return { renders, fetchImpl };
  }

  it("calls a merchant's self-hosted API under its mount path", async () => {
    const { renders, fetchImpl } = stubCheckout(`${SELF_HOSTED}/`);
    checkoutBlocks();
    await vi.waitFor(() => expect(renders.at(-1)).toHaveLength(1));
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${SELF_HOSTED}/v1/checkout-blocks/shopify-render`,
    ]);
  });

  it("never sends the session token to a private address", async () => {
    const { renders, fetchImpl } = stubCheckout("https://10.0.0.5");
    checkoutBlocks();
    await vi.waitFor(() => expect(renders).toEqual([[]]));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shows setup instructions in the checkout editor only", async () => {
    const buyer = stubCheckout(undefined);
    checkoutBlocks();
    await vi.waitFor(() => expect(buyer.renders).toEqual([[]]));

    const editor = stubCheckout(undefined, { type: "checkout" });
    checkoutBlocks();
    await vi.waitFor(() => expect(editor.renders).toHaveLength(1));
    const [banner] = editor.renders[0]!;
    expect(banner).toMatchObject({ tag: "s-banner", attributes: { tone: "warning" } });
    expect(text(banner!)).toContain("Connect Archway Reviews");
    expect(text(banner!)).toContain("setting is empty");
    expect(editor.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("customer account order reviews block", () => {
  function stubAccount(apiBaseUrl: string | undefined, editor?: { type: string }) {
    const renders = stubDocument();
    const fetchImpl = vi.fn(async (_input: string) =>
      Response.json({
        incentiveOffered: false,
        items: [
          {
            productId: "1",
            title: "Mug",
            status: "not_reviewed",
            reviewUrl: `${SELF_HOSTED}/v1/collect/tok-1`,
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    vi.stubGlobal("shopify", {
      settings: signal(apiBaseUrl === undefined ? {} : { api_base_url: apiBaseUrl }),
      order: signal({ id: "gid://shopify/Order/5" }),
      sessionToken: { get: async () => "session" },
      ...(editor ? { extension: { editor } } : {}),
    });
    return { renders, fetchImpl };
  }

  it("calls a self-hosted API and links to its mounted review form", async () => {
    const { renders, fetchImpl } = stubAccount(SELF_HOSTED);
    orderReviewsBlock();
    await vi.waitFor(() => expect(renders.at(-1)?.length).toBeGreaterThan(0));
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${SELF_HOSTED}/v1/customer-account/orders/5/reviews`,
    ]);
    const link = renders
      .at(-1)!
      .flatMap((node) => node.children)
      .find((n) => n.tag === "s-link");
    expect(link?.attributes.href).toBe(`${SELF_HOSTED}/v1/collect/tok-1`);
  });

  it("shows setup instructions in the editor for a rejected URL, nothing to buyers", async () => {
    const buyer = stubAccount("http://reviews.acme.example");
    orderReviewsBlock();
    await vi.waitFor(() => expect(buyer.renders).toEqual([[]]));

    const editor = stubAccount("http://reviews.acme.example", { type: "checkout" });
    orderReviewsBlock();
    await vi.waitFor(() => expect(editor.renders).toHaveLength(1));
    expect(text(editor.renders[0]![0]!)).toContain("must use HTTPS");
    expect(editor.fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps review links at the root or under the API's own mount path only", async () => {
    const origin = "https://reviews.acme.example";
    const kept = ["/v1/collect/tok", "/reviews/v1/collect/tok", "/reviews/v1/collect/tok/?p=1"];
    const dropped = [
      "/other/v1/collect/tok",
      "//v1/collect/tok",
      "/reviews/x/v1/collect/tok",
      "/reviewsx/v1/collect/tok",
      "/reviews/v1/collect/tok/submit",
    ];
    const result = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: SELF_HOSTED,
      allowAnyHttpsOrigin: true,
      sessionToken: "t",
      orderId: "1",
      fetchImpl: (async () =>
        Response.json({
          items: [...kept, ...dropped].map((path) => ({
            productId: path,
            title: "Mug",
            status: "not_reviewed",
            reviewUrl: origin + path,
          })),
        })) as typeof fetch,
    });
    expect(result.items.map((item) => [item.productId, item.reviewUrl])).toEqual([
      ...kept.map((path) => [path, origin + path]),
      ...dropped.map((path) => [path, undefined]),
    ]);
  });

  it("follows nextOffset across multiple pages for orders with more than 50 line items", async () => {
    const requestedUrls: string[] = [];
    const result = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: SELF_HOSTED,
      allowAnyHttpsOrigin: true,
      sessionToken: "t",
      orderId: "99",
      fetchImpl: (async (input: string | URL | Request) => {
        const href =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(href);
        const url = new URL(href);
        const offset = Number(url.searchParams.get("offset") ?? "0");
        if (offset === 0) {
          return Response.json({
            incentiveOffered: true,
            totalLineItems: 52,
            hasMore: true,
            nextOffset: 50,
            items: Array.from({ length: 50 }, (_, index) => ({
              productId: `p-${index + 1}`,
              title: `Item ${index + 1}`,
              status: "published",
            })),
          });
        }
        return Response.json({
          incentiveOffered: true,
          totalLineItems: 52,
          hasMore: false,
          nextOffset: null,
          items: [
            {
              productId: "p-51",
              title: "Item 51",
              status: "not_reviewed",
              reviewUrl: `${SELF_HOSTED}/v1/collect/tok-51`,
            },
            {
              productId: "p-52",
              title: "Item 52",
              status: "submitted",
            },
          ],
        });
      }) as typeof fetch,
    });
    expect(requestedUrls).toEqual([
      `${SELF_HOSTED}/v1/customer-account/orders/99/reviews`,
      `${SELF_HOSTED}/v1/customer-account/orders/99/reviews?offset=50&limit=50`,
    ]);
    expect(result.ok).toBe(true);
    expect(result.incentiveOffered).toBe(true);
    expect(result.totalLineItems).toBe(52);
    expect(result.hasMore).toBeUndefined();
    expect(result.items).toHaveLength(52);
    expect(result.items[50]).toEqual({
      productId: "p-51",
      title: "Item 51",
      status: "not_reviewed",
      reviewUrl: `${SELF_HOSTED}/v1/collect/tok-51`,
    });
  });

  it("discloses the page ceiling instead of silently truncating a 251-item order", async () => {
    const totalLineItems = 251;
    const result = await fetchCustomerOrderReviewStatus({
      apiBaseUrl: SELF_HOSTED,
      allowAnyHttpsOrigin: true,
      sessionToken: "t",
      orderId: "wholesale",
      fetchImpl: (async (input: string | URL | Request) => {
        const href =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const offset = Number(new URL(href).searchParams.get("offset") ?? "0");
        return Response.json({
          incentiveOffered: false,
          totalLineItems,
          hasMore: true,
          nextOffset: offset + 50,
          items: Array.from({ length: 50 }, (_, index) => ({
            productId: `p-${offset + index + 1}`,
            title: `Item ${offset + index + 1}`,
            status: "published",
          })),
        });
      }) as typeof fetch,
    });
    expect(result.items).toHaveLength(250);
    expect(result.hasMore).toBe(true);

    const disclosures = buildOrderReviewsViewModel(result).filter(
      (node) => node.type === "disclosure",
    );
    expect(disclosures).toEqual([
      { type: "disclosure", text: "Showing the first 250 of 251 items in this order." },
    ]);

    const withoutTotal = buildOrderReviewsViewModel({
      ok: true,
      items: result.items,
      incentiveOffered: false,
      hasMore: true,
    }).filter((node) => node.type === "disclosure");
    expect(withoutTotal).toEqual([
      { type: "disclosure", text: "Showing the first 250 items in this order." },
    ]);
  });

  it("adds no ceiling disclosure when the whole order fits", () => {
    const items = [
      { productId: "1", title: "Mug", status: "published" as const },
      { productId: "2", title: "Cup", status: "submitted" as const },
    ];
    for (const hasMore of [false, undefined]) {
      const nodes = buildOrderReviewsViewModel({
        ok: true,
        items,
        incentiveOffered: false,
        totalLineItems: 2,
        ...(hasMore === undefined ? {} : { hasMore }),
      });
      expect(nodes.map((node) => node.type)).toEqual(["heading", "item", "item"]);
    }
  });
});
