import { randomUUID } from "node:crypto";
import type { UnifiedSenderService } from "@archwayai/sender-port";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { allowsCapability, type GetEntitlements } from "../domain/billing.ts";
import { isSingleEmailAddress } from "../domain/email.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
  previewCollectPath,
  SAMPLE_EMAIL_ITEMS,
  parseEmailTemplate,
  previewEmailStep,
  renderReviewRequestEmail,
  safeHttpsUrl,
  type EmailItem,
  type EmailTemplateConfig,
  type RenderedEmail,
} from "../domain/email-template.ts";
import { ReviewError, isTenantInactiveError } from "../domain/errors.ts";
import type { IncentiveDisclosureFacts } from "../domain/incentive-disclosure.ts";
import { isProgramOfferable, type CanOfferProgram } from "../domain/incentives.ts";
import type { RequestStep } from "../domain/request.ts";
import { SUPPORTED_LOCALES, isLocale } from "../domain/locales.ts";
import { isRecord } from "../domain/policy.ts";
import {
  archwayContextHeaders,
  CampaignsMailSuppressedError,
  CampaignsWorkspaceNotMappedError,
  sendSupportEmail,
} from "../service/mail-providers.ts";
import type { ReviewCore } from "../service/review-core.ts";
import { withTenantTransaction } from "../store/db.ts";
import { getProgram } from "../store/incentives.ts";
import { assertTenantActive } from "../store/tenants.ts";
import { jsonResponse, readJsonBody, reviewErrorResponse } from "./admin-moderation.ts";
import type { AdminAuthContext } from "./admin-profile.ts";
import { keyedRateLimiter, rateLimitedResponse, type SharedRateLimit } from "./rate-limit.ts";
import { UNCONFIGURED_SENDER_DOMAIN } from "../service/requests.ts";

const MAX_ITEMS = 7;
const TEST_SENDS_PER_MINUTE = 5;
const CONTROL = /\p{Cc}/u;

export interface EmailTemplatesHandlerDeps {
  readonly pool: pg.Pool;
  readonly core: Pick<ReviewCore, "exportProfile">;
  /** The request sender; its `defaultSenderDomain` is `DEFAULT_SENDER_DOMAIN`. */
  readonly sender: Pick<UnifiedSenderService, "send"> & { readonly defaultSenderDomain?: string };
  readonly authenticate: (request: Request) => Promise<AdminAuthContext | null>;
  readonly getEntitlements?: GetEntitlements;
  /** Whether the coupon provider can create the offered coupon; a preview shows no other offer. */
  readonly canOfferProgram?: CanOfferProgram;
  readonly sharedRateLimit?: SharedRateLimit;
  readonly publicBaseUrl?: string;
  /**
   * Holds a test send to the tenant's `senderAdapter`, as real requests are held. Absent means
   * every test send goes to `sender`.
   */
  readonly checkSenderAdapter?: (tenantId: string) => Promise<SenderAdapterCheck>;
}

/**
 * Klaviyo and Campaigns share the Resend transport name. Keep the actual adapter for the
 * receipt and include context headers only when dispatching a Klaviyo event.
 * `capture`: the tenant captures mail, so the test send stays local.
 * `mismatch`: the tenant names another adapter than the configured provider, so it is refused.
 */
export type SenderAdapterCheck =
  | { readonly kind: "send"; readonly provider?: "campaigns" | "klaviyo_event" }
  | { readonly kind: "capture" }
  | { readonly kind: "mismatch"; readonly provider: string };

interface Rendered {
  readonly email: RenderedEmail;
  readonly fromName: string;
  readonly fromDomain: string;
  readonly collectUrl: string;
  readonly step: RequestStep;
}

function invalidContent(issues: string[]): Response {
  return jsonResponse(400, { error: "invalid_content", detail: { issues } });
}

function parseItems(raw: unknown, issues: string[]): readonly EmailItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) {
    issues.push(`items must be a list of at most ${MAX_ITEMS} products`);
    return undefined;
  }
  const items: EmailItem[] = [];
  raw.forEach((entry: unknown, index) => {
    const label = `items[${index}]`;
    if (!isRecord(entry)) {
      issues.push(`${label} must be an object`);
      return;
    }
    const { productId, title, imageUrl } = entry;
    if (
      typeof productId !== "string" ||
      productId.length < 1 ||
      productId.length > 128 ||
      CONTROL.test(productId)
    ) {
      issues.push(`${label}.productId must be 1 to 128 characters without control characters`);
      return;
    }
    if (
      typeof title !== "string" ||
      title.trim().length < 1 ||
      title.length > 200 ||
      CONTROL.test(title)
    ) {
      issues.push(`${label}.title must be 1 to 200 characters of plain text`);
      return;
    }
    let image: string | null = null;
    if (imageUrl !== undefined && imageUrl !== null) {
      image = safeHttpsUrl(imageUrl);
      if (image === null) {
        issues.push(`${label}.imageUrl must be null or an https URL`);
        return;
      }
    }
    items.push({ productId, title, imageUrl: image });
  });
  return items;
}

/**
 * A provider that throws: Campaigns refusals are answers, anything else is an upstream failure.
 * A shop that shop/redact reached after the active check is refused by the send store; that
 * refusal goes to `reviewErrorResponse` as the 409 the active check gives.
 */
function deliveryErrorResponse(error: unknown, subject: string): Response {
  if (isTenantInactiveError(error)) throw error;
  if (error instanceof CampaignsMailSuppressedError) {
    return jsonResponse(200, {
      sent: false,
      status: "suppressed",
      provider: "campaigns",
      subject,
      ...(error.reason ? { suppressReason: error.reason } : {}),
    });
  }
  if (error instanceof CampaignsWorkspaceNotMappedError) {
    return jsonResponse(422, {
      sent: false,
      status: "rejected",
      provider: "campaigns",
      subject,
      suppressReason: "workspace_not_mapped",
    });
  }
  console.error("Test send delivery failed");
  return jsonResponse(502, { error: "mail_delivery_failed" });
}

export function createAdminEmailTemplatesHandler(deps: EmailTemplatesHandlerDeps) {
  const limiter = keyedRateLimiter("email-test-send", TEST_SENDS_PER_MINUTE, deps.sharedRateLimit);

  /** Parses the shared body fields and renders the email. Returns a Response for bad input. */
  async function render(
    tenantId: string,
    request: Request,
    body: Record<string, unknown>,
    useItems: boolean,
  ): Promise<Rendered | Response> {
    const issues: string[] = [];
    const { requestPolicy: policy, widgets } = (await deps.core.exportProfile(tenantId)).profile;
    const saved: EmailTemplateConfig | undefined = policy.emailTemplate;
    const template = parseEmailTemplate(body.emailTemplate, saved, "emailTemplate", issues);
    const step = previewEmailStep(body.step, issues);
    // An explicit `locale` previews that language; otherwise the tenant's default locale applies.
    if (body.locale !== undefined && !isLocale(body.locale)) {
      issues.push(`locale must be one of ${SUPPORTED_LOCALES.join(", ")}`);
    }
    const locale = isLocale(body.locale) ? body.locale : widgets.defaultLocale;
    const items = useItems ? parseItems(body.items, issues) : undefined;

    let incentiveDisclosure: string | null = null;
    let incentiveRewardType: string | null = null;
    let incentiveFacts: IncentiveDisclosureFacts | null = null;
    if (allowsCapability(await deps.getEntitlements?.(tenantId), "incentiveCoupons")) {
      const program = await withTenantTransaction(deps.pool, tenantId, (db) =>
        getProgram(db, tenantId),
      );
      if (
        isProgramOfferable(program) &&
        (!deps.canOfferProgram || (await deps.canOfferProgram(tenantId, program)))
      ) {
        incentiveDisclosure = program.disclosureText;
        incentiveRewardType = program.rewardType;
        incentiveFacts = {
          rewardType: program.rewardType,
          rewardValue: program.rewardValue,
          currencyCode: program.currencyCode,
          minOrderCents: program.minOrderCents,
          requireMedia: program.requireMedia,
        };
      }
    }
    if (
      assembledEmailCopyIsRatingGated(
        template ?? DEFAULT_EMAIL_TEMPLATE,
        policy.senderName,
        items?.[0]?.title ?? null,
        incentiveDisclosure,
        policy.postalAddress,
        items?.map((item) => item.title),
      )
    ) {
      issues.push(
        "emailTemplate combines with senderName or across fields to ask for or reward a particular rating",
      );
    }
    if (issues.length > 0) return invalidContent(issues);
    const base = trimTrailingSlashes(deps.publicBaseUrl ?? new URL(request.url).origin);
    const collectUrl = `${base}${previewCollectPath(locale)}`;
    const email = renderReviewRequestEmail({
      template,
      step,
      storeName: policy.senderName ?? "Your store",
      collectUrl,
      items: items ?? SAMPLE_EMAIL_ITEMS,
      incentiveDisclosure,
      incentiveRewardType,
      incentiveFacts,
      postalAddress: policy.postalAddress,
      unsubscribeUrl: null,
      ...(locale ? { locale } : {}),
    });
    return {
      email,
      fromName: policy.senderName ?? "Store Reviews",
      fromDomain:
        policy.senderDomain ?? deps.sender.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN,
      collectUrl,
      step,
    };
  }

  return async (request: Request): Promise<Response> => {
    try {
      const auth = await deps.authenticate(request);
      if (!auth) return jsonResponse(401, { error: "unauthorized" });
      const { tenantId, actor } = auth;
      const { pathname } = new URL(request.url);
      const isPreview = pathname === "/v1/admin/requests/email-preview";
      const isTestSend = pathname === "/v1/admin/requests/test-send";
      if (!isPreview && !isTestSend) return jsonResponse(404, { error: "not_found" });
      if (request.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });

      if (
        isTestSend &&
        !(actor.kind === "person" && (actor.role === "lead" || actor.role === "moderator"))
      ) {
        throw new ReviewError("actor_not_allowed");
      }
      const body = await readJsonBody(request);
      if (!body) throw new ReviewError("invalid_command");

      if (isPreview) {
        const result = await render(tenantId, request, body, true);
        return result instanceof Response ? result : jsonResponse(200, result.email);
      }

      const to = body.to;
      if (typeof to !== "string" || !isSingleEmailAddress(to)) {
        return invalidContent(["to must be one email address"]);
      }
      // An uninstalled or redacting shop sends no mail, test mail included.
      await withTenantTransaction(deps.pool, tenantId, (db) => assertTenantActive(db, tenantId));
      const limit = await limiter?.(tenantId);
      if (limit && !limit.allowed) return rateLimitedResponse(limit.retryAfterSec);

      const result = await render(tenantId, request, body, false);
      if (result instanceof Response) return result;
      const { email, fromName, fromDomain, collectUrl, step } = result;
      const subject = `[Test] ${email.subject}`;
      const adapter = (await deps.checkSenderAdapter?.(tenantId)) ?? { kind: "send" };
      if (adapter.kind === "capture") {
        return jsonResponse(200, { sent: true, status: "sent", provider: "capture", subject });
      }
      if (adapter.kind === "mismatch") {
        return jsonResponse(200, {
          sent: false,
          status: "rejected",
          provider: adapter.provider,
          subject,
          suppressReason: "sender_adapter_mismatch",
        });
      }
      let sent: Awaited<ReturnType<typeof deps.sender.send>>;
      try {
        sent = await sendSupportEmail(deps.sender, {
          idempotencyKey: `reviews-test:${tenantId}:${randomUUID()}`,
          workspaceId: tenantId,
          tenantKey: tenantId,
          stream: "transactional",
          toEmail: to,
          fromName,
          fromEmail: `reviews@${fromDomain}`,
          subject,
          html: email.html,
          text: email.text,
          ...(adapter.provider === "klaviyo_event"
            ? {
                headers: archwayContextHeaders("review_requested", {
                  collect_url: collectUrl,
                  order_id: "test",
                  step,
                  test: "true",
                }),
              }
            : {}),
          metadata: { sourceApp: "reviews" },
        });
      } catch (error) {
        return deliveryErrorResponse(error, subject);
      }
      return jsonResponse(200, {
        sent: sent.ok && (sent.status === "sent" || sent.status === "queued"),
        status: sent.status,
        provider: sent.provider === "resend" ? (adapter.provider ?? sent.provider) : sent.provider,
        subject,
        ...(sent.suppressReason ? { suppressReason: sent.suppressReason } : {}),
      });
    } catch (error) {
      return reviewErrorResponse(error);
    }
  };
}
