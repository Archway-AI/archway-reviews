import { trimTrailingSlashes } from "../../../../../src/domain/base-url.ts";
import type { Locale } from "../../../../../src/domain/locales.ts";
import type { WidgetThemeConfig } from "../../../../../src/domain/widget-theme.ts";
import { loopbackUrl, PLACEHOLDER_API_ORIGIN } from "../session.ts";
import { CopyableCodeBlock } from "../ui.tsx";

export type EmbedFramework = "html" | "react" | "next" | "liquid";

export const EMBED_FRAMEWORKS: readonly { readonly id: EmbedFramework; readonly label: string }[] =
  [
    { id: "html", label: "HTML" },
    { id: "react", label: "React & Hydrogen" },
    { id: "next", label: "Next.js" },
    { id: "liquid", label: "Shopify Liquid" },
  ];

export interface EmbedSnippetInput {
  readonly publicKey: string | null;
  /** The browser-reachable API address (`StudioSession.widgetApiUrl`). */
  readonly apiUrl: string | null;
  readonly pageSize: number;
  readonly theme: WidgetThemeConfig["colorScheme"];
  readonly locale: Locale;
}

export const PLACEHOLDER_PUBLIC_KEY = "YOUR_PUBLIC_KEY";
/** The quickstart API address (`compose.yaml` publishes the API on this port). */
export const LOCAL_API_URL = "http://localhost:3000";

export function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(1, Math.trunc(value)));
}

/** A JavaScript string literal that is also safe inside an inline `<script>`. */
function jsString(value: string): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/** Copy-ready storefront code for every framework, with this store's key and API address. */
export function buildEmbedSnippets(
  input: EmbedSnippetInput,
): Readonly<Record<EmbedFramework, string>> {
  const publicKey = input.publicKey ?? PLACEHOLDER_PUBLIC_KEY;
  const apiOrigin = trimTrailingSlashes(input.apiUrl ?? PLACEHOLDER_API_ORIGIN);
  const pageSize = clampPageSize(input.pageSize);
  const { theme, locale } = input;
  const defaults = [`publicKey: ${jsString(publicKey)},`, `apiOrigin: ${jsString(apiOrigin)},`];
  const component = [
    'import { useEffect } from "react";',
    'import type {} from "@archwayai/reviews-widgets/react";',
  ];
  const body = [
    "  useEffect(() => {",
    '    void import("@archwayai/reviews-widgets/elements").then(',
    "      ({ ArchwayElement, defineArchwayElements }) => {",
    "        ArchwayElement.defaults = {",
    ...defaults.map((line) => `          ${line}`),
    "        };",
    "        defineArchwayElements();",
    "      },",
    "    );",
    "  }, []);",
    "",
    "  return (",
    "    <>",
    '      <archway-star-badge product-id={productId} show-count="true" />',
    "      <archway-reviews",
    "        product-id={productId}",
    `        page-size="${pageSize}"`,
    `        theme="${theme}"`,
    `        locale="${locale}"`,
    "      />",
    "    </>",
    "  );",
    "}",
  ];
  return {
    html: [
      "<script>",
      "  window.ArchwayReviewsConfig = {",
      ...defaults.map((line) => `    ${line}`),
      "  };",
      "</script>",
      "<!-- Run pnpm build:widgets, then serve archway-reviews.js and archway-reviews-forms.js",
      "     from packages/reviews-widgets/dist on your own site. -->",
      '<script src="/assets/archway-reviews.js" defer></script>',
      "",
      '<archway-star-badge product-id="YOUR_PRODUCT_ID" show-count="true"></archway-star-badge>',
      "<archway-reviews",
      '  product-id="YOUR_PRODUCT_ID"',
      `  page-size="${pageSize}"`,
      `  theme="${theme}"`,
      `  locale="${locale}"`,
      "></archway-reviews>",
    ].join("\n"),
    react: [
      ...component,
      "",
      "export function ProductReviews({ productId }: { productId: string }) {",
      ...body,
    ].join("\n"),
    next: [
      '"use client";',
      "",
      "// components/product-reviews.tsx: render <ProductReviews productId={product.id} /> from any",
      "// server component. The server sends empty tags and the browser upgrades them.",
      ...component,
      "",
      "export interface ProductReviewsProps {",
      "  readonly productId: string;",
      "}",
      "",
      "export default function ProductReviews({ productId }: ProductReviewsProps) {",
      ...body,
    ].join("\n"),
    liquid: [
      "{% comment %}",
      "  Turn on the Archway Reviews Core app embed (Online Store, Themes, Customize, App embeds).",
      "  It loads the widget script for the whole theme. If it asks, give it these settings:",
      `    Public key: ${publicKey}`,
      `    API origin: ${apiOrigin}`,
      "  The Archway Product Reviews and Archway Star Rating blocks add the same elements with no code.",
      "{% endcomment %}",
      '<archway-star-badge product-id="{{ product.id }}" show-count="true"></archway-star-badge>',
      "<archway-reviews",
      '  product-id="{{ product.id }}"',
      '  product-name="{{ product.title | escape }}"',
      `  page-size="${pageSize}"`,
      `  theme="${theme}"`,
      '  locale="{{ request.locale.iso_code }}"',
      "></archway-reviews>",
    ].join("\n"),
  };
}

/** The playground opened on this store's API and key, as `examples/playground` reads them. */
export function playgroundHref(
  base: string,
  apiUrl: string | null,
  publicKey: string | null,
): string {
  const url = new URL(base);
  if (apiUrl) url.searchParams.set("api", trimTrailingSlashes(apiUrl));
  if (publicKey) url.searchParams.set("pk", publicKey);
  return url.href;
}

export function PlaygroundLink(props: {
  readonly playgroundUrl: string | null;
  readonly apiUrl: string | null;
  readonly publicKey: string | null;
}) {
  if (!props.playgroundUrl) return null;
  const local = loopbackUrl(props.playgroundUrl) !== null;
  const command = [
    "pnpm build:widgets",
    `pnpm demo:playground --api ${trimTrailingSlashes(props.apiUrl ?? LOCAL_API_URL)} --public-key ${props.publicKey ?? PLACEHOLDER_PUBLIC_KEY}`,
  ].join("\n");
  return (
    <div data-playground="" className="min-w-0 space-y-2">
      <a
        href={playgroundHref(props.playgroundUrl, props.apiUrl, props.publicKey)}
        target="_blank"
        rel="noreferrer"
        className="inline-flex rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-[13px] leading-[18px] font-medium text-ds-foreground hover:bg-ds-subtle"
      >
        Open interactive playground
      </a>
      {local ? (
        <CopyableCodeBlock
          label="Start the playground from the repository first"
          code={command}
          wrap={false}
        />
      ) : null}
    </div>
  );
}

/** Copy-ready settings for whatever the snippets still need, or nothing when they are complete. */
export function EnvironmentHint(props: {
  readonly apiUrl: string | null;
  readonly publicKey: string | null;
}) {
  const lines = [
    ...(props.apiUrl ? [] : [`REVIEWS_PUBLIC_API_URL=${LOCAL_API_URL}`]),
    ...(props.publicKey ? [] : ["REVIEWS_PUBLIC_KEY=<public key from pnpm tenant:create>"]),
  ];
  if (lines.length === 0) return null;
  return (
    <div
      data-environment-hint=""
      className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3"
    >
      <p className="text-sm font-medium text-ds-foreground">Finish the code with your settings</p>
      <p className="text-xs text-ds-muted">
        Add {lines.length === 1 ? "this line" : "these lines"} to{" "}
        <span className="font-mono">apps/admin/.env</span>, then run{" "}
        <span className="font-mono">docker compose up -d</span> again. On a server, use the public
        HTTPS address shoppers reach. Studio never shows a private address such as{" "}
        <span className="font-mono">http://api:3000</span>.
      </p>
      <CopyableCodeBlock label="apps/admin/.env" code={lines.join("\n")} wrap={false} />
    </div>
  );
}
