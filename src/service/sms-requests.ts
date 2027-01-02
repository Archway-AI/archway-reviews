import { requestItems } from "../domain/request-preview.ts";
/**
 * The `reviews.send_sms_request` workflow. `requests.ts` composes it: scheduling starts the first
 * text next to the first email, and everything is checked again at send time.
 *
 * TCPA: explicit SMS consent only (an email consent mode never applies), no text in the buyer's
 * quiet hours (the run sleeps and checks again; it defers, never drops), STOP and carrier opt-outs
 * suppress the keyed phone hash, and one idempotency row per text makes a send happen at most
 * once. FTC 16 CFR 465: the decision reads no rating, sentiment or review content.
 */
import type { PostgresWorkflowRunner } from "@archwayai/workflow-kit";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import { allowsCapability } from "../domain/billing.ts";
import { mintCollectionLinkToken } from "../domain/collection-link.ts";
import type { Clock } from "../domain/deadline.ts";
import { invitationOffer, isProgramOfferable } from "../domain/incentives.ts";
import { decryptTenantText, type Keyring } from "../domain/keyring.ts";
import { requestStepEnabled } from "../domain/request.ts";
import { DEFAULT_REQUEST_POLICY, type RequestPolicyConfig } from "../domain/reviews-profile.ts";
import {
  decideSmsEligibility,
  normalizePhoneE164,
  phoneHmac,
  quietHoursDecisionAcross,
  recipientTimeZones,
  type E164Phone,
  type SmsSkipReason,
} from "../domain/sms.ts";
import {
  renderSmsRequestText,
  resolveSmsSettings,
  type ResolvedSmsSettings,
} from "../domain/sms-settings.ts";
import { canonicalUuid } from "../domain/uuid.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { getProgram } from "../store/incentives.ts";
import { activeProfileRevision, activeRequestPolicy } from "../store/profiles.ts";
import {
  findRequestByOrderStep,
  hasExistingReviewForProducts,
  hasOrderReviewForInvitation,
  readRequestOrder,
  type RequestRow,
  type ReviewRequestOrderRow,
} from "../store/requests.ts";
import {
  claimSmsSend,
  clearOrderPhone,
  finishSmsSend,
  hasRecentSmsToPhone,
  isSmsSuppressed,
  lockSmsPhone,
  readSmsSend,
  readTenantSmsCredential,
  upsertSmsSuppression,
} from "../store/sms.ts";
import { lockTenantLifecycle } from "../store/tenants.ts";
import { invitationPlanReader, type InvitationBilling } from "./invitation-dispatch.ts";
import { createTwilioSmsProvider, type SmsProvider, type SmsSendResult } from "./sms-providers.ts";

export const WORKFLOW_SEND_SMS_REQUEST = "reviews.send_sms_request";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Quiet-hours passes before a run gives up. One pass always suffices: `resumeAt` is exact. */
const MAX_PASSES = 4;

type SmsStep = "first" | "reminder";

export function smsIdempotencyKey(orderId: string, step: SmsStep): string {
  return `sms:${orderId}:${step}`;
}

export type SmsExitReason =
  | SmsSkipReason
  | "no_order"
  | "no_request"
  | "opted_out"
  | "invalid_number"
  | "send_failed"
  | "send_failed_retryable"
  | "interrupted"
  | "quiet_hours"
  /** Twilio only: the policy's sender number is not bound to this tenant or on its own account. */
  | "sender_not_bound"
  /** The tenant's own Twilio account SID or token is malformed. */
  | "invalid_credential";

/** Step results are stored in `workflow_steps`, so none of them carries a phone or a body. */
type Verdict =
  | { readonly action: "exit"; readonly reason: SmsExitReason }
  | { readonly action: "defer"; readonly resumeAt: string }
  | { readonly action: "send" };
type Outcome =
  | { readonly action: "exit"; readonly reason: SmsExitReason }
  | { readonly action: "defer"; readonly resumeAt: string }
  | {
      readonly action: "sent";
      readonly providerMessageId: string | null;
      readonly reminderPlanned: boolean;
    };

interface Sendable {
  readonly action: "send";
  readonly phone: E164Phone;
  readonly hmac: string;
  readonly settings: ResolvedSmsSettings;
  /** The tenant's own Twilio account when it has one, else the runtime provider. */
  readonly transport: SmsProvider;
  readonly policy: RequestPolicyConfig;
  readonly firstRequestId: string;
  readonly orderCustomerId: string | null;
  readonly orderEmailHmac: string | null;
}

export interface SmsRequestWorkflowDeps {
  readonly billing: InvitationBilling;
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly runner: PostgresWorkflowRunner;
  readonly provider: SmsProvider;
  /** Shadow Mode and the shadow sink skip the tenant provider equality check. */
  readonly bypassProviderCheck: boolean;
  readonly senderHmacSecret: string;
  readonly appBaseUrl: string;
  /**
   * Canonical tenant UUID to the sender numbers it may use on the shared Twilio account. With the
   * twilio provider a tenant sends only from its own numbers; without bindings it sends nothing.
   */
  readonly twilioSenderBindings?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface SmsRequestWorkflow {
  /** Whether scheduling should start the SMS flow for this order under this policy. */
  wants(policy: RequestPolicyConfig, order: ReviewRequestOrderRow): boolean;
  startFirst(tenantId: string, orderId: string, runAt: Date): Promise<void>;
}

async function readPolicy(db: Pick<Db, "query">, tenantId: string): Promise<RequestPolicyConfig> {
  const active = await activeRequestPolicy(db, tenantId);
  if (active) return active.config;
  return (
    (await activeProfileRevision(db, tenantId))?.profile.requestPolicy ?? DEFAULT_REQUEST_POLICY
  );
}

/**
 * The first text waits `smsDelayHoursAfterEmail` after the order's first email: its send time, or
 * its due time while it is still scheduled. No email to send means no wait.
 */
function afterEmail(step: SmsStep, email: RequestRow, settings: ResolvedSmsSettings): Date | null {
  if (step !== "first" || settings.smsDelayHoursAfterEmail === 0) return null;
  const emailAt =
    email.sentAt ?? (email.state === "scheduled" && email.emailHmac ? email.scheduledAt : null);
  return emailAt && new Date(emailAt.getTime() + settings.smsDelayHoursAfterEmail * HOUR_MS);
}

/** Defers to the first instant at or after `notBefore` outside quiet hours in every zone. */
function sendWindow(
  now: Date,
  notBefore: Date | null,
  settings: ResolvedSmsSettings,
  phone: E164Phone,
): Exclude<Verdict, { action: "send" }> | null {
  const at = notBefore && notBefore > now ? notBefore : now;
  const [timeZone, ...others] = recipientTimeZones(phone, settings.timeZone);
  const quiet = quietHoursDecisionAcross(at, { ...settings, timeZone }, others);
  if (!quiet.allowed) {
    return quiet.resumeAt
      ? { action: "defer", resumeAt: quiet.resumeAt.toISOString() }
      : { action: "exit", reason: "quiet_hours" };
  }
  return at === now ? null : { action: "defer", resumeAt: at.toISOString() };
}

// Synchronous throws and early rejections both leave the durable claim in place.
async function startDelivery(
  transport: SmsProvider,
  input: Parameters<SmsProvider["send"]>[0],
): Promise<SmsSendResult> {
  try {
    return await transport.send(input);
  } catch {
    return { ok: false, reason: "failed", retryable: true };
  }
}

export function registerSmsRequestWorkflow(deps: SmsRequestWorkflowDeps): SmsRequestWorkflow {
  const { pool, clock, keyring, runner, provider, senderHmacSecret } = deps;
  const appBaseUrl = trimTrailingSlashes(deps.appBaseUrl);

  function senderBound(tenantId: string, senderNumber: string | null): boolean {
    if (senderNumber === null) return false;
    return deps.twilioSenderBindings?.get(canonicalUuid(tenantId))?.has(senderNumber) === true;
  }

  function decryptPhone(order: ReviewRequestOrderRow, tenantId: string): E164Phone | null {
    if (!order.recipientPhoneEnc || !order.recipientPhoneEncKeyId) return null;
    return normalizePhoneE164(
      decryptTenantText(
        keyring,
        tenantId,
        "order_pii",
        order.recipientPhoneEncKeyId,
        order.recipientPhoneEnc,
      ),
    );
  }

  /**
   * One tenant transaction: gathers the facts, decides, then applies quiet hours. Locks the tenant
   * lifecycle, then the order row, so an uninstall, a redaction or an SMS consent withdrawal
   * either commits first and is seen here, or waits for this transaction.
   */
  async function assess(
    db: Db,
    tenantId: string,
    orderId: string,
    step: SmsStep,
    now: Date,
    claimed?: Sendable,
  ): Promise<Exclude<Verdict, { action: "send" }> | Sendable> {
    const lifecycle = await lockTenantLifecycle(db, tenantId);
    const order = await readRequestOrder(db, tenantId, orderId, "share");
    if (!order) return { action: "exit", reason: "no_order" };
    // Before the phone is decrypted or its lock taken: an ended shop's buyer is never read.
    if (lifecycle !== "active") return { action: "exit", reason: "uninstalled" };
    const phone = decryptPhone(order, tenantId);
    const hmac = phone ? phoneHmac(senderHmacSecret, tenantId, phone) : null;
    if (hmac) await lockSmsPhone(db, tenantId, hmac);
    const policy = await readPolicy(db, tenantId);
    const settings = resolveSmsSettings(policy.sms);
    // Shadow Mode never reaches a real account, the tenant's own included.
    const own =
      settings.provider === "twilio" && provider.name !== "shadow_sink"
        ? await readTenantSmsCredential(db, keyring, tenantId)
        : undefined;
    let transport = provider;
    if (own) {
      try {
        transport = createTwilioSmsProvider(own);
      } catch {
        return { action: "exit", reason: "invalid_credential" };
      }
    }
    const productIds = requestItems(policy, order.items).map((item) => item.productId);
    const firstRequest = await findRequestByOrderStep(db, tenantId, orderId, "first");
    const reviewed =
      (await hasExistingReviewForProducts(
        db,
        tenantId,
        order.emailHmac,
        order.customerId,
        productIds,
      )) || (await hasOrderReviewForInvitation(db, tenantId, orderId, productIds));
    const decision = decideSmsEligibility({
      step,
      tenantInstalled: lifecycle === "active",
      testOrder: order.isTestOrder,
      orderClosed: order.cancelledAt !== null || order.revokedAt !== null,
      policyEnabled: requestStepEnabled(policy, step),
      smsEnabled: settings.enabled,
      providerMatches: deps.bypassProviderCheck || settings.provider === transport.name,
      hasPhone: phone !== null,
      hasSmsConsent: order.hasSmsConsent,
      eligibleItemCount: productIds.length,
      phoneSuppressed: hmac !== null && (await isSmsSuppressed(db, tenantId, hmac)),
      alreadyReviewed: reviewed,
      recentSmsToPhone:
        step === "first" &&
        hmac !== null &&
        (await hasRecentSmsToPhone(db, {
          tenantId,
          phoneHmac: hmac,
          since: new Date(now.getTime() - policy.dedupWindowDays * DAY_MS),
          ownKeyPrefix: `sms:${orderId}:`,
        })),
      firstSmsSent:
        step === "reminder" &&
        (await readSmsSend(db, tenantId, smsIdempotencyKey(orderId, "first")))?.state === "sent",
      firstRequestSubmitted: firstRequest?.state === "submitted",
    });
    if (!decision.send) return { action: "exit", reason: decision.reason };
    if (!phone || !hmac) return { action: "exit", reason: "no_phone" };
    if (!firstRequest) return { action: "exit", reason: "no_request" };
    const senderOk = own
      ? settings.senderNumber !== null && own.senderNumbers.includes(settings.senderNumber)
      : senderBound(tenantId, settings.senderNumber);
    if (transport.name === "twilio" && !senderOk) {
      return { action: "exit", reason: "sender_not_bound" };
    }
    if (claimed) {
      if (
        hmac !== claimed.hmac ||
        order.emailHmac !== claimed.orderEmailHmac ||
        order.customerId !== claimed.orderCustomerId ||
        firstRequest.id !== claimed.firstRequestId
      ) {
        return { action: "exit", reason: "interrupted" };
      }
      // The final quiet-hours check follows the claim row lock.
    } else {
      const blocked = sendWindow(
        clock.now(),
        afterEmail(step, firstRequest, settings),
        settings,
        phone,
      );
      if (blocked) return blocked;
    }
    return {
      action: "send",
      phone,
      hmac,
      settings,
      transport,
      policy,
      firstRequestId: firstRequest.id,
      orderCustomerId: order.customerId,
      orderEmailHmac: order.emailHmac,
    };
  }

  async function evaluate(tenantId: string, orderId: string, step: SmsStep): Promise<Verdict> {
    const verdict = await withTenantTransaction(pool, tenantId, (db) =>
      assess(db, tenantId, orderId, step, clock.now()),
    );
    return verdict.action === "send" ? { action: "send" } : verdict;
  }

  /**
   * The offer the coupon provider accepts for the program as it is now, asked before the send
   * transaction because the provider can need its own connection. Undefined with no provider
   * check; null when it refuses. A program changed after this offers nothing.
   */
  async function offerRefProviderAccepts(tenantId: string): Promise<string | null | undefined> {
    const check = deps.billing.canOfferProgram;
    if (!check) return undefined;
    const program = await withTenantTransaction(pool, tenantId, (db) => getProgram(db, tenantId));
    return program && (await check(tenantId, program)) ? invitationOffer(program).ref : null;
  }

  /** Claims the idempotency row before the provider call, so a crashed attempt never resends. */
  async function dispatch(tenantId: string, orderId: string, step: SmsStep): Promise<Outcome> {
    const now = clock.now();
    const key = smsIdempotencyKey(orderId, step);
    const readPlan = await invitationPlanReader(deps.billing, tenantId);
    const claimed = await withTenantTransaction(pool, tenantId, async (db) => {
      const checked = await assess(db, tenantId, orderId, step, now);
      if (checked.action !== "send") return checked;
      const fresh = await claimSmsSend(db, {
        tenantId,
        idempotencyKey: key,
        phoneHmac: checked.hmac,
        provider: checked.transport.name,
        at: now,
      });
      if (!fresh) {
        const prior = await readSmsSend(db, tenantId, key);
        return prior?.state === "sent"
          ? {
              action: "sent" as const,
              providerMessageId: prior.providerMessageId,
              reminderPlanned: false,
            }
          : { action: "exit" as const, reason: "interrupted" as const };
      }
      return checked;
    });
    if (claimed.action !== "send") return claimed;
    const providerOfferRef = await offerRefProviderAccepts(tenantId);

    // Commit the unique attempt before any external side effect. Reacquire consent
    // locks through provider invocation, then release them before awaiting the network.
    const started = await withTenantTransaction(pool, tenantId, async (db) => {
      const current = await assess(db, tenantId, orderId, step, clock.now(), claimed);
      const { rows } = await db.query<{ publicKey: string }>(
        `select t.public_key as "publicKey" from tenant t
         join sms_send_idempotency s on s.tenant_id=t.id
         where t.id=$1 and s.idempotency_key=$2 and s.phone_hmac=$3 and s.state='dispatching'
           and s.created_at=$4
         for update of s`,
        [tenantId, key, claimed.hmac, now],
      );
      const publicKey = rows[0]?.publicKey;
      if (!publicKey) return { action: "exit", reason: "interrupted" } as const;
      const plan = current.action === "send" ? await readPlan(db) : undefined;
      const at = clock.now();
      const blocked =
        current.action !== "send"
          ? current
          : plan && !plan.active
            ? { action: "exit" as const, reason: "paused" as const }
            : sendWindow(at, null, current.settings, current.phone);
      if (blocked?.action === "defer") {
        // Only this fresh, locked claim is known never to have reached the provider.
        // A replay finding an earlier dispatching row exits before entering this transaction.
        await db.query(
          `delete from sms_send_idempotency
           where tenant_id=$1 and idempotency_key=$2 and phone_hmac=$3
             and created_at=$4 and state='dispatching'`,
          [tenantId, key, claimed.hmac, now],
        );
        return blocked;
      }
      if (blocked || current.action !== "send") {
        await finishSmsSend(db, {
          tenantId,
          idempotencyKey: key,
          state: "failed",
          providerMessageId: null,
          at,
        });
        return blocked ?? ({ action: "exit", reason: "interrupted" } as const);
      }
      const program = await getProgram(db, tenantId);
      const offered =
        isProgramOfferable(program) &&
        allowsCapability(plan, "incentiveCoupons") &&
        (providerOfferRef === undefined || providerOfferRef === invitationOffer(program).ref)
          ? program
          : null;
      const token = mintCollectionLinkToken(
        keyring,
        {
          tenantId,
          requestId: current.firstRequestId,
          offer: offered ? invitationOffer(offered) : null,
          orderId,
          boundIdentity: {
            customerId: current.orderCustomerId,
            emailHmac: current.orderEmailHmac,
          },
          channel: "sms",
        },
        Math.floor(at.getTime() / 1000),
      );
      // With a reward, unvetted copy is replaced by the vetted preset in the store's language.
      const locale = offered
        ? ((await activeProfileRevision(db, tenantId))?.profile.widgets.defaultLocale ?? null)
        : null;
      const body = renderSmsRequestText({
        template: current.settings.messageTemplate,
        locale,
        storeName: current.policy.senderName ?? "Store Reviews",
        link: `${appBaseUrl}/v1/collect/${token}`,
        incentiveDisclosure: offered?.disclosureText ?? null,
        incentiveRewardType: offered?.rewardType ?? null,
        incentiveFacts: offered
          ? {
              rewardType: offered.rewardType,
              rewardValue: offered.rewardValue,
              currencyCode: offered.currencyCode,
              minOrderCents: offered.minOrderCents,
              requireMedia: offered.requireMedia,
            }
          : null,
      });
      const delivery = startDelivery(current.transport, {
        tenantId,
        idempotencyKey: key,
        to: current.phone,
        from: current.settings.senderNumber,
        body,
        ...(current.transport.name === "twilio" && publicKey
          ? {
              statusCallbackUrl: `${appBaseUrl}/v1/webhooks/sms/twilio?t=${encodeURIComponent(publicKey)}`,
            }
          : {}),
      });
      return {
        action: "started",
        delivery,
        reminderPlanned: step === "first" && requestStepEnabled(current.policy, "reminder"),
      } as const;
    });
    if (started.action !== "started") return started;
    const result = await started.delivery;

    await withTenantTransaction(pool, tenantId, async (db) => {
      const active = (await lockTenantLifecycle(db, tenantId)) === "active";
      const at = clock.now();
      if (active && !result.ok && result.reason !== "failed") {
        await upsertSmsSuppression(db, {
          tenantId,
          phoneHmac: claimed.hmac,
          reason: result.reason === "opted_out" ? "carrier_opt_out" : "invalid_number",
          source: claimed.transport.name,
          at,
        });
      }
      // Updates the row claimed above and never inserts, so it cannot bring back a redacted send.
      await finishSmsSend(db, {
        tenantId,
        idempotencyKey: key,
        state: result.ok ? "sent" : "failed",
        providerMessageId: result.ok ? result.providerMessageId : null,
        at,
      });
    });
    if (result.ok)
      return {
        action: "sent",
        providerMessageId: result.providerMessageId,
        reminderPlanned: started.reminderPlanned,
      };
    if (result.reason !== "failed") return { action: "exit", reason: result.reason };
    return {
      action: "exit",
      reason: result.retryable ? "send_failed_retryable" : "send_failed",
    };
  }

  runner.register<{ tenantId: string; orderId: string; step: SmsStep }>(
    WORKFLOW_SEND_SMS_REQUEST,
    async (input, ctx) => {
      const { tenantId, orderId, step } = input;
      const sleepUntil = (stepId: string, resumeAt: string) =>
        ctx.sleep(stepId, Math.max(0, Date.parse(resumeAt) - clock.now().getTime()));

      let outcome: Outcome = { action: "exit", reason: "quiet_hours" };
      for (let pass = 0; pass < MAX_PASSES; pass++) {
        const verdict = await ctx.step(`evaluate_${pass}`, () => evaluate(tenantId, orderId, step));
        if (verdict.action === "defer") {
          await sleepUntil(`quiet_${pass}`, verdict.resumeAt);
          continue;
        }
        if (verdict.action === "exit") {
          outcome = verdict;
          break;
        }
        const sent = await ctx.step(`dispatch_${pass}`, () => dispatch(tenantId, orderId, step), {
          sideEffect: true,
        });
        if (sent.action === "defer") {
          await sleepUntil(`quiet_dispatch_${pass}`, sent.resumeAt);
          continue;
        }
        outcome = sent;
        break;
      }

      const planned =
        step === "first" && outcome.action === "sent" && outcome.reminderPlanned === true;
      const reminderAt = await ctx.step("finish", () =>
        withTenantTransaction(pool, tenantId, async (db) => {
          const active = (await lockTenantLifecycle(db, tenantId)) === "active";
          // New settings may cancel a reminder, never add one to an accepted
          // send. Older dispatch receipts have no evidence of a planned reminder.
          if (active && planned) {
            const policy = await readPolicy(db, tenantId);
            if (requestStepEnabled(policy, "reminder") && resolveSmsSettings(policy.sms).enabled) {
              return new Date(
                clock.now().getTime() + policy.reminderDelayDays * DAY_MS,
              ).toISOString();
            }
          }
          await clearOrderPhone(db, tenantId, orderId);
          return null;
        }),
      );
      // A cached finish can predate the dispatch permission check. Preserve an
      // outstanding child, but never create one from the saved date alone.
      if (reminderAt && !planned) {
        await withTenantTransaction(pool, tenantId, async (db) => {
          await lockTenantLifecycle(db, tenantId);
          const child = await db.query(
            `select 1 from workflow_runs
             where workspace_id = $1 and workflow_name = $2 and idempotency_key = $3
               and status in ('queued','running','sleeping','waiting_signal')`,
            [tenantId, WORKFLOW_SEND_SMS_REQUEST, smsIdempotencyKey(orderId, "reminder")],
          );
          if (child.rows.length === 0) await clearOrderPhone(db, tenantId, orderId);
        });
      } else if (reminderAt) {
        await runner.start({
          workspaceId: tenantId,
          workflowName: WORKFLOW_SEND_SMS_REQUEST,
          idempotencyKey: smsIdempotencyKey(orderId, "reminder"),
          input: { tenantId, orderId, step: "reminder" },
          runAt: new Date(reminderAt),
        });
      }
      return outcome.action === "sent"
        ? { action: outcome.action, providerMessageId: outcome.providerMessageId }
        : outcome;
    },
  );

  return {
    wants(policy, order) {
      return (
        policy.enabled &&
        resolveSmsSettings(policy.sms).enabled &&
        order.hasSmsConsent &&
        order.recipientPhoneEnc !== null
      );
    },
    async startFirst(tenantId, orderId, runAt) {
      await runner.start({
        workspaceId: tenantId,
        workflowName: WORKFLOW_SEND_SMS_REQUEST,
        idempotencyKey: smsIdempotencyKey(orderId, "first"),
        input: { tenantId, orderId, step: "first" },
        runAt,
      });
    },
  };
}
