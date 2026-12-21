import { Badge, Button, Switch } from "@archwayai/ui";
import { Camera, Lock, Maximize2, ShieldCheck } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import type { ProfileExport, WidgetsConfig } from "../../../../../src/domain/reviews-profile.ts";
import { validateExtensionBaseUrl } from "../../../../../extensions/shared/api-base-url.ts";
import { CHECKOUT_CANONICAL_API_ORIGIN, extensionApiBase } from "../session.ts";
import type { AdminSetupStatus } from "../../client.ts";
import { type Resource, useStudio } from "../runtime.tsx";
import { themeEditorLinks } from "../setup.ts";
import {
  CodeBlock,
  CopyField,
  Field,
  inputClass,
  Page,
  PageHeader,
  RatingStars,
  ResourceView,
  SectionCard,
  TechnicalDetails,
} from "../ui.tsx";
import { hasErrors, ProfileApplyFlow, useProfileExport, validateWidgets } from "./profile-edit.tsx";

export const CUSTOMER_ACCOUNT_EXTENSION = "archway-order-reviews";

export type PreviewDevice = "desktop" | "mobile" | "side_by_side";
export type PreviewSurface = "star_badge" | "reviews" | "order_status";

export const PREVIEW_DEVICES: readonly { readonly id: PreviewDevice; readonly label: string }[] = [
  { id: "desktop", label: "Desktop" },
  { id: "mobile", label: "Mobile" },
  { id: "side_by_side", label: "Side by side" },
];

export const PREVIEW_SURFACES: readonly { readonly id: PreviewSurface; readonly label: string }[] =
  [
    { id: "star_badge", label: "Star rating badge" },
    { id: "reviews", label: "Product reviews + AI + attributes" },
    { id: "order_status", label: "Order status prompt" },
  ];

export interface PreviewReview {
  readonly id: string;
  readonly author: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly date: string;
  readonly verified: boolean;
  readonly photo: boolean;
}

/** Clean-room decided, published reviews, newest first. Stars are allowed because they are decided. */
export const PREVIEW_REVIEWS: readonly PreviewReview[] = [
  {
    id: "pv-1",
    author: "Maren T.",
    rating: 5,
    title: "Pours exactly where I aim",
    body: "The gooseneck spout makes a slow, steady pour. Heats quickly and looks great on the counter.",
    date: "Dec 12, 2026",
    verified: true,
    photo: true,
  },
  {
    id: "pv-2",
    author: "Devon R.",
    rating: 4,
    title: "Solid kettle, handle runs warm",
    body: "Boils fast and feels well made. The handle gets warm after a long boil, so use the grip.",
    date: "Dec 9, 2026",
    verified: true,
    photo: false,
  },
  {
    id: "pv-3",
    author: "Priya S.",
    rating: 2,
    title: "Lid does not sit tight",
    body: "Brews fine, but the lid rattles and lets steam out. Support replaced it, which helped.",
    date: "Dec 4, 2026",
    verified: true,
    photo: false,
  },
  {
    id: "pv-4",
    author: "Cole W.",
    rating: 5,
    title: "Daily driver",
    body: "Three months in and it looks new. The temperature display is easy to read.",
    date: "Nov 28, 2026",
    verified: false,
    photo: true,
  },
  {
    id: "pv-5",
    author: "Ines B.",
    rating: 4,
    title: "Great for pour-over",
    body: "Good balance when full. A little heavy, but the pour control makes up for it.",
    date: "Nov 21, 2026",
    verified: true,
    photo: false,
  },
  {
    id: "pv-6",
    author: "Theo K.",
    rating: 5,
    title: "Gift that landed",
    body: "Bought it for my sister and she loves it. Packaging was careful and arrived on time.",
    date: "Nov 15, 2026",
    verified: true,
    photo: false,
  },
];

const PREVIEW_AI_SUMMARY = {
  positive: ["Steady, controlled pour", "Boils quickly", "Sturdy build"],
  critical: ["Handle gets warm", "Lid can fit loosely"],
};

const PREVIEW_ATTRIBUTES: readonly { readonly label: string; readonly value: string }[] = [
  { label: "Fit", value: "True to size" },
  { label: "Capacity", value: "As described" },
  { label: "Value", value: "Worth the price" },
];

const PREVIEW_PRODUCT = "Pour-over kettle";

function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(1, Math.trunc(value)));
}

export function previewSummary(): { readonly average: number; readonly count: number } {
  const total = PREVIEW_REVIEWS.reduce((sum, review) => sum + review.rating, 0);
  return { average: total / PREVIEW_REVIEWS.length, count: PREVIEW_REVIEWS.length };
}

function StarBadgePreview() {
  const { average, count } = previewSummary();
  return (
    <div data-preview-surface="star_badge" className="min-w-0 space-y-3 p-4">
      <p className="text-base font-semibold text-ds-foreground">{PREVIEW_PRODUCT}</p>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-ds-foreground">
        <RatingStars rating={average} />
        <span className="font-semibold tabular-nums">{average.toFixed(1)}</span>
        <span className="text-ds-muted tabular-nums">({count} reviews)</span>
      </div>
      <p className="text-xs text-ds-dim">Shown under the product title on product pages.</p>
    </div>
  );
}

function ReviewsPreview(props: { readonly widgets: WidgetsConfig }) {
  const { average, count } = previewSummary();
  const limit = clampPageSize(props.widgets.pageSize);
  const shown = PREVIEW_REVIEWS.slice(0, limit);
  return (
    <div data-preview-surface="reviews" className="min-w-0 space-y-4 p-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h4 className="text-base font-semibold text-ds-foreground">Customer reviews</h4>
        <RatingStars rating={average} />
        <span className="text-sm text-ds-muted tabular-nums">
          {average.toFixed(1)} from {count} reviews
        </span>
      </div>
      <div data-preview-ai="" className="min-w-0 space-y-2 rounded-ds-md bg-ds-subtle p-3 text-sm">
        <p className="font-medium text-ds-foreground">What reviewers say</p>
        <div className="flex min-w-0 flex-wrap gap-1.5">
          {PREVIEW_AI_SUMMARY.positive.map((theme) => (
            <Badge key={theme} tone="ok">
              {theme}
            </Badge>
          ))}
          {PREVIEW_AI_SUMMARY.critical.map((theme) => (
            <Badge key={theme} tone="warn">
              {theme}
            </Badge>
          ))}
        </div>
        <p className="text-xs text-ds-muted">
          Summary written from published reviews. It includes the critical themes too.
        </p>
      </div>
      <dl data-preview-attributes="" className="grid min-w-0 gap-2 text-sm sm:grid-cols-3">
        {PREVIEW_ATTRIBUTES.map((attribute) => (
          <div
            key={attribute.label}
            className="min-w-0 rounded-ds-sm border border-ds-line px-2.5 py-1.5"
          >
            <dt className="text-xs text-ds-muted">{attribute.label}</dt>
            <dd className="font-medium text-ds-foreground">{attribute.value}</dd>
          </div>
        ))}
      </dl>
      <ul className="min-w-0 space-y-3">
        {shown.map((review) => (
          <li
            key={review.id}
            data-preview-review=""
            className="min-w-0 space-y-1.5 border-t border-ds-line pt-3 text-sm"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <RatingStars rating={review.rating} />
              <span className="font-medium text-ds-foreground">{review.author}</span>
              {props.widgets.showVerifiedBadge && review.verified ? (
                <Badge tone="ok" data-preview-verified="">
                  Verified buyer
                </Badge>
              ) : null}
              <span className="text-xs text-ds-dim">{review.date}</span>
            </div>
            <p className="font-medium text-ds-foreground">{review.title}</p>
            <p className="text-ds-muted">{review.body}</p>
            {props.widgets.showPhotos && review.photo ? (
              <div
                data-preview-photo=""
                role="img"
                aria-label="Customer photo"
                className="flex size-16 items-center justify-center rounded-ds-sm bg-ds-subtle text-ds-dim"
              >
                <Camera aria-hidden="true" className="size-5" />
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="text-xs text-ds-muted tabular-nums" data-preview-count="">
        Showing {shown.length} of {count} reviews, most recent first
      </p>
    </div>
  );
}

function OrderStatusPreview() {
  return (
    <div data-preview-surface="order_status" className="min-w-0 space-y-3 p-4">
      <p className="text-base font-semibold text-ds-foreground">Order #1042 is on its way</p>
      <div className="min-w-0 space-y-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
        <p className="font-medium text-ds-foreground">
          How is your {PREVIEW_PRODUCT.toLowerCase()}?
        </p>
        <p className="text-ds-muted">
          Tell other shoppers what you think. It takes about a minute.
        </p>
        <span className="inline-flex rounded-ds-sm bg-ds-foreground px-3 py-1.5 text-xs font-medium text-ds-card">
          Write a review
        </span>
      </div>
    </div>
  );
}

function PreviewFrame(props: {
  readonly label: string;
  readonly mobile: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-preview-frame={props.mobile ? "mobile" : "desktop"}
      className={`min-w-0 overflow-hidden rounded-ds-md border border-ds-line bg-ds-card ${props.mobile ? "mx-auto w-full max-w-[375px]" : "w-full"}`}
    >
      <div className="border-b border-ds-line bg-ds-subtle px-3 py-1.5 text-xs text-ds-muted">
        {props.label}
      </div>
      <div className="min-w-0 overflow-hidden">{props.children}</div>
    </div>
  );
}

/** Storefront preview built only from the draft widget settings and clean-room sample reviews. */
export function WidgetPreview(props: {
  readonly widgets: WidgetsConfig;
  readonly device: PreviewDevice;
  readonly surface: PreviewSurface;
}) {
  const body =
    props.surface === "star_badge" ? (
      <StarBadgePreview />
    ) : props.surface === "reviews" ? (
      <ReviewsPreview widgets={props.widgets} />
    ) : (
      <OrderStatusPreview />
    );
  return (
    <div data-widget-preview="" data-device={props.device} className="min-w-0 overflow-hidden">
      {props.device === "side_by_side" ? (
        <div className="grid min-w-0 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,375px)]">
          <PreviewFrame label="Desktop" mobile={false}>
            {body}
          </PreviewFrame>
          <PreviewFrame label="Mobile" mobile>
            {body}
          </PreviewFrame>
        </div>
      ) : (
        <PreviewFrame
          label={props.device === "mobile" ? "Mobile" : "Desktop"}
          mobile={props.device === "mobile"}
        >
          {body}
        </PreviewFrame>
      )}
    </div>
  );
}

function Segmented<T extends string>(props: {
  readonly label: string;
  readonly options: readonly { readonly id: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={props.label} className="flex min-w-0 flex-wrap gap-1">
      {props.options.map((option) => (
        <Button
          key={option.id}
          size="sm"
          variant={props.value === option.id ? "ink" : "secondary"}
          aria-pressed={props.value === option.id}
          onClick={() => props.onChange(option.id)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}

function ToggleRow(props: {
  readonly label: string;
  readonly description: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium text-ds-foreground">
          {props.label}
        </label>
        <p className="text-xs text-ds-muted">{props.description}</p>
      </div>
      <Switch id={id} checked={props.checked} onCheckedChange={props.onChange} />
    </div>
  );
}

function ComplianceNote(props: { readonly children: ReactNode }) {
  return (
    <li
      data-compliance=""
      className="flex min-w-0 items-start gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-3 py-2 text-sm text-ds-foreground"
    >
      <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-ds-muted" />
      <span className="min-w-0">{props.children}</span>
    </li>
  );
}

export function ComplianceIndicators() {
  return (
    <ul aria-label="Locked by policy" className="min-w-0 space-y-2">
      <ComplianceNote>Sort order locked to most recent (FTC 16 CFR 465)</ComplianceNote>
      <ComplianceNote>Store review rich snippets off (Google policy)</ComplianceNote>
    </ul>
  );
}

export function WidgetSettingsEditor(props: {
  readonly draft: WidgetsConfig;
  readonly onChange: (next: WidgetsConfig) => void;
  readonly errors: ReturnType<typeof validateWidgets>;
}) {
  const { draft, onChange, errors } = props;
  return (
    <div className="min-w-0 space-y-4">
      <Field label="Reviews per page" hint="Between 1 and 50." error={errors.pageSize ?? null}>
        {(id) => (
          <input
            id={id}
            type="number"
            inputMode="numeric"
            min={1}
            max={50}
            className={`${inputClass} tabular-nums sm:max-w-32`}
            value={Number.isFinite(draft.pageSize) ? draft.pageSize : ""}
            onChange={(event) =>
              onChange({ ...draft, pageSize: event.currentTarget.valueAsNumber })
            }
          />
        )}
      </Field>
      <ToggleRow
        label="Verified buyer badge"
        description="Mark reviews from customers who bought the product."
        checked={draft.showVerifiedBadge}
        onChange={(showVerifiedBadge) => onChange({ ...draft, showVerifiedBadge })}
      />
      <ToggleRow
        label="Customer photos"
        description="Show photos that customers attached to their reviews."
        checked={draft.showPhotos}
        onChange={(showPhotos) => onChange({ ...draft, showPhotos })}
      />
      <ToggleRow
        label="Product rich snippets"
        description="Let Google show star ratings for products in search results."
        checked={draft.richSnippetsProductJsonLd}
        onChange={(richSnippetsProductJsonLd) => onChange({ ...draft, richSnippetsProductJsonLd })}
      />
      <ToggleRow
        label="Sync ratings to product metafields"
        description="Lets your theme and search apps read each product's rating."
        checked={draft.metafieldSyncEnabled}
        onChange={(metafieldSyncEnabled) => onChange({ ...draft, metafieldSyncEnabled })}
      />
      <ComplianceIndicators />
    </div>
  );
}

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }) {
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-sm font-medium text-ds-foreground hover:bg-ds-subtle"
    >
      {props.children}
    </a>
  );
}

export function ThemeEditorCard(props: {
  readonly status: AdminSetupStatus;
  readonly apiKey: string | null;
}) {
  const links = themeEditorLinks(
    props.status.host.shopDomain,
    props.status.shopifyExtensions,
    props.apiKey,
  );
  const items = [
    {
      label: "Turn on the app embed",
      href: links.appEmbed,
      hint: "Loads review widgets and rich snippets.",
    },
    {
      label: "Add the star rating",
      href: links.starRating,
      hint: "Shows the rating under the product title.",
    },
    {
      label: "Add the reviews section",
      href: links.reviews,
      hint: "Shows the review list on product pages.",
    },
  ];
  return (
    <SectionCard
      title="Shopify theme editor"
      description="Open your theme editor with each block ready to add."
    >
      {props.status.host.shopDomain ? (
        <ul className="min-w-0 space-y-3">
          {items.map((item) => (
            <li
              key={item.label}
              className="flex min-w-0 flex-wrap items-center justify-between gap-2"
            >
              <span className="min-w-0 text-sm text-ds-muted">{item.hint}</span>
              {item.href ? <ExternalLink href={item.href}>{item.label}</ExternalLink> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-ds-muted">
          Connect your Shopify store to get theme editor links.
        </p>
      )}
      <TechnicalDetails>
        <p className="text-xs text-ds-muted">Extension handles used by these links.</p>
        <ul className="font-mono text-xs break-all">
          <li>{props.status.shopifyExtensions.appEmbed}</li>
          <li>{props.status.shopifyExtensions.starRatingBlock}</li>
          <li>{props.status.shopifyExtensions.productReviewsBlock}</li>
        </ul>
      </TechnicalDetails>
    </SectionCard>
  );
}

export function CustomerAccountCard(props: {
  readonly publicApiUrl: string | null;
  readonly allowedOrigins?: readonly string[];
}) {
  const allowed = props.allowedOrigins ?? [CHECKOUT_CANONICAL_API_ORIGIN];
  const checked = props.publicApiUrl
    ? validateExtensionBaseUrl(props.publicApiUrl, { allowedOrigins: allowed })
    : null;
  const api = extensionApiBase(props.publicApiUrl, allowed, { fallback: false });
  return (
    <SectionCard
      title="Customer account order status"
      description="Ask for a review from the order status page customers already visit."
    >
      <ol className="min-w-0 list-decimal space-y-1.5 pl-5 text-sm text-ds-muted">
        <li>
          In Shopify, open Settings, then Checkout, then Customize and choose Customer accounts.
        </li>
        <li>
          Add the app block{" "}
          <span className="font-mono text-xs break-all">{CUSTOMER_ACCOUNT_EXTENSION}</span> to the
          order status page.
        </li>
        <li>
          Paste the API base URL below into the block's{" "}
          <span className="font-mono text-xs">api_base_url</span> setting. The block adds the rest
          of the path itself.
        </li>
        <li>Save, then place a test order to see the prompt.</li>
      </ol>
      {api.value ? (
        <CopyField label="API base URL for the block" value={api.value} />
      ) : checked && !checked.ok ? (
        <div
          role="alert"
          data-customer-account-url-warning=""
          className="min-w-0 rounded-ds-md border border-ds-warning bg-ds-card p-3 text-sm [overflow-wrap:anywhere]"
        >
          <p className="font-medium text-ds-foreground">
            Your API URL isn't one the order status block accepts
          </p>
          <p className="mt-0.5 text-xs text-ds-muted">
            Your public API URL <span className="font-mono">{props.publicApiUrl}</span> cannot be
            used. {checked.reason} The block only calls{" "}
            <span className="font-mono">{allowed.join(", ")}</span>, over HTTPS, with no username,
            query string or fragment; otherwise it stays empty.
          </p>
        </div>
      ) : (
        <div className="min-w-0 space-y-1">
          <p className="text-[0.8125rem] font-medium text-ds-foreground">
            API base URL for the block
          </p>
          <p className="text-sm text-ds-foreground">—</p>
          <p className="text-xs text-ds-muted">Set your public API URL to show this</p>
        </div>
      )}
    </SectionCard>
  );
}

export function buildEmbedSnippet(publicKey: string | null, pageSize: number): string {
  const config = JSON.stringify({
    publicKey: publicKey ?? "YOUR_PUBLIC_KEY",
    productId: "YOUR_PRODUCT_ID",
    limit: clampPageSize(pageSize),
  });
  return `<section class="archway-reviews-widget" data-archway-reviews-widget data-archway-reviews-config='${config}'></section>`;
}

export function HeadlessEmbedCard(props: {
  readonly publicKey: string | null;
  readonly pageSize: number;
}) {
  const snippet = buildEmbedSnippet(props.publicKey, props.pageSize);
  return (
    <SectionCard
      title="Headless and Archway Commerce"
      description="Not on a Shopify theme? Place the reviews section yourself."
    >
      <TechnicalDetails>
        <p className="text-xs text-ds-muted">
          Replace YOUR_PRODUCT_ID with the product's ID. The public key is safe to ship to browsers.
        </p>
        <CodeBlock label="Embed snippet">{snippet}</CodeBlock>
        <CopyField label="Copy the snippet" value={snippet} />
      </TechnicalDetails>
    </SectionCard>
  );
}

function SetupCards(props: {
  readonly setup: Resource<AdminSetupStatus> & { readonly reload: () => void };
  readonly pageSize: number;
}) {
  const { session } = useStudio();
  return (
    <>
      <ResourceView resource={props.setup} label="theme setup">
        {(status) => <ThemeEditorCard status={status} apiKey={session.shopifyApiKey} />}
      </ResourceView>
      <CustomerAccountCard
        publicApiUrl={session.publicApiUrl}
        allowedOrigins={session.customerAccountAllowedOrigins}
      />
      <HeadlessEmbedCard
        publicKey={props.setup.status === "ready" ? props.setup.data.publicKey : session.publicKey}
        pageSize={props.pageSize}
      />
    </>
  );
}

function WidgetsWorkspace(props: {
  readonly exported: ProfileExport;
  readonly device: PreviewDevice;
  readonly setup: Resource<AdminSetupStatus> & { readonly reload: () => void };
}) {
  const { location } = useStudio();
  const saved = props.exported.profile.widgets;
  const [draft, setDraft] = useState<WidgetsConfig>(saved);
  const [surface, setSurface] = useState<PreviewSurface>("reviews");
  const errors = validateWidgets(draft);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <div
      className={`grid min-w-0 gap-6 ${location.focus ? "lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]" : "lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"}`}
    >
      <div className="min-w-0 space-y-6">
        <SectionCard title="Widget settings" description="Changes show in the preview right away.">
          <WidgetSettingsEditor draft={draft} onChange={setDraft} errors={errors} />
          <ProfileApplyFlow
            exported={props.exported}
            section="widgets"
            draft={draft}
            invalid={hasErrors(errors)}
            dirty={dirty}
            subject="Widget settings"
          />
        </SectionCard>
        <SetupCards setup={props.setup} pageSize={draft.pageSize} />
      </div>
      <div className="min-w-0 space-y-3 lg:sticky lg:top-4 lg:self-start">
        <SectionCard
          title="Storefront preview"
          description="Sample reviews for the Fieldwork Goods Pour-over kettle."
          badge={
            <Badge tone="neutral">
              <ShieldCheck aria-hidden="true" className="mr-1 inline size-3" />
              Published reviews only
            </Badge>
          }
        >
          <Segmented
            label="Preview surface"
            options={PREVIEW_SURFACES}
            value={surface}
            onChange={setSurface}
          />
          <WidgetPreview widgets={draft} device={props.device} surface={surface} />
        </SectionCard>
      </div>
    </div>
  );
}

export function WidgetsView() {
  const { setup, location, setFocus } = useStudio();
  const [device, setDevice] = useState<PreviewDevice>("desktop");
  const exported = useProfileExport();
  return (
    <Page wide>
      <PageHeader
        title="Widgets"
        description="Choose what shoppers see on product pages, and preview it before you apply."
        actions={
          <>
            <Segmented
              label="Compare devices"
              options={PREVIEW_DEVICES}
              value={device}
              onChange={setDevice}
            />
            <Button
              size="sm"
              variant={location.focus ? "ink" : "secondary"}
              aria-pressed={location.focus}
              onClick={() => setFocus(!location.focus)}
            >
              <Maximize2 aria-hidden="true" className="mr-1.5 size-3.5" />
              Focus mode
            </Button>
          </>
        }
      />
      <ResourceView resource={exported} label="widget settings">
        {(data) => (
          <WidgetsWorkspace key={data.version} exported={data} device={device} setup={setup} />
        )}
      </ResourceView>
    </Page>
  );
}
