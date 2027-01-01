import { randomUUID } from "node:crypto";
import {
  deriveWorkspaceEmailHmac,
  deriveWorkspaceHmacKey,
  mintUnsubscribeToken,
  type UnifiedSenderService,
} from "@archwayai/sender-port";
import type pg from "pg";
import { trimTrailingSlashes } from "../domain/base-url.ts";
import type { Clock } from "../domain/deadline.ts";
import { emailHmac, emailHmacsForAllKeys, isSingleEmailAddress } from "../domain/email.ts";
import { ReviewError } from "../domain/errors.ts";
import { FREE_PRODUCT_DISCLOSURE_TEXT, isRatingGatedCopy } from "../domain/incentive-disclosure.ts";
import { decryptTenantText, encryptTenantText, type Keyring } from "../domain/keyring.ts";
import {
  SAMPLING_EMAIL_RETENTION_DAYS,
  SAMPLING_INVITE_MAX_ATTEMPTS,
  SAMPLING_ROW_RETENTION_DAYS,
  campaignAcceptsRecipients,
  campaignAcceptsSubmissions,
  campaignMetrics,
  campaignTransition,
  canRecipientTransition,
  isCampaignAction,
  safeSamplingCampaignName,
  safeSamplingProductLabel,
  samplingDisclosureProblem,
  validateCampaignInput,
  validateCampaignPatch,
  validateRecipientBatch,
  MAX_RECIPIENTS_PER_BATCH,
  MAX_REFERENCE_CHARS,
  type CampaignAction,
  type CampaignMetrics,
  type RecipientStatus,
  type SamplingValidation,
} from "../domain/sampling.ts";
import { isSafeKey } from "../domain/safe-key.ts";
import { mintSamplingToken, verifySamplingToken } from "../domain/sampling-link.ts";
import { isUuid } from "../domain/uuid.ts";
import { isPgError, withTenantTransaction, type Db } from "../store/db.ts";
import { findReviewByOrderAndProduct, isSuppressedInDb } from "../store/requests.ts";
import { UNCONFIGURED_SENDER_DOMAIN } from "./requests.ts";
import * as store from "../store/sampling.ts";
import {
  bumpMatchingOpenRedactionJobsBatchInTx,
  lockTenantRedactionGateExclusive,
  lockTenantRedactionGateShared,
  lockTenantState,
} from "../store/tenants.ts";
import { archwayContextHeaders } from "./mail-providers.ts";
import type { ReviewCore } from "./review-core.ts";
import type { SamplingDispatchFence } from "./sampling-dispatch.ts";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** A claimed invite stays reserved this long. A crashed send is retried after it. */
const INVITE_LEASE_MS = 15 * MINUTE_MS;
/** The wait before retry 1, 2, 3 and 4. The fifth failure stops the invite. */
const INVITE_RETRY_DELAYS_MS: readonly number[] = [
  15 * MINUTE_MS,
  60 * MINUTE_MS,
  6 * 60 * MINUTE_MS,
  24 * 60 * MINUTE_MS,
];
const DEFAULT_INVITES_PER_TICK = 50;
const SIGNED_LINK_UNIQUE_INDEX = "review_signed_link_order_product_uniq";
const MAX_PAGE = 200;

export type SamplingSenderPort = Pick<UnifiedSenderService, "send"> & {
  readonly forSamplingDispatch?: (
    fence: SamplingDispatchFence,
  ) => Pick<UnifiedSenderService, "send">;
};

export interface SamplingServiceDeps {
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly keyring: Keyring;
  readonly sender: SamplingSenderPort;
  readonly appBaseUrl: string;
  readonly senderHmacSecret: string;
  /** `DEFAULT_SENDER_DOMAIN`. Defaults to `UNCONFIGURED_SENDER_DOMAIN`. */
  readonly defaultSenderDomain?: string;
  readonly core: Pick<ReviewCore, "submitReview" | "submitRevision" | "exportProfile">;
  /** True when the provider starts a flow from Archway context headers (Klaviyo). */
  readonly contextHeaders?: boolean;
  /**
   * Async prerequisite resolved BEFORE the dispatch authorization boundary (e.g. verifying the
   * tenant's configured `senderAdapter` matches this deployment's mail provider). Returning `false`
   * defers the batch without decrypting buyer PII.
   */
  readonly checkSenderAdapter?: (tenantId: string) => Promise<boolean>;
  /**
   * Expected `senderAdapter` value re-checked atomically inside the pre-transport `samplingDispatch`
   * lock fence so a mid-dispatch adapter change cannot leak to a live mail provider.
   */
  readonly expectedSenderAdapter?: string;
}

export interface CampaignView extends store.CampaignRow {
  readonly metrics: CampaignMetrics;
}

export interface SampleFormView {
  readonly productId: string;
  readonly disclosureText: string;
  readonly campaignName: string;
}

export interface SampleSubmitInput {
  readonly rating: number;
  readonly title?: string | null;
  readonly body: string;
  readonly authorDisplayName?: string;
}

export interface InviteDispatchSummary {
  readonly claimed: number;
  readonly invited: number;
  readonly failed: number;
  readonly suppressed: number;
}

export interface SamplingDiscoveredIdentities {
  readonly emails: readonly string[];
  readonly emailHmacs: readonly { readonly hmac: string; readonly keyId: string | null }[];
  readonly reviewIds?: readonly string[];
  readonly orderIds?: readonly string[];
}

export interface SamplingEraseOptions {
  /**
   * Invoked inside the `eraseForEmails` transaction (at Level 4-5 terminal leaf, right before
   * `COMMIT`) whenever deleted/matched encrypted recipients yield plaintext emails or rotated-key
   * HMACs so callers can durably persist them into `customer_redaction_job` atomically with row
   * deletion.
   */
  readonly onDiscoveredInTx?: (db: Db, discovered: SamplingDiscoveredIdentities) => Promise<void>;
  /** Invoked after `eraseForEmails` commits with any discovered plaintext emails / keyed HMACs. */
  readonly onDiscovered?: (discovered: SamplingDiscoveredIdentities) => void;
}

export interface SamplingService {
  createCampaign(tenantId: string, raw: unknown): Promise<CampaignView>;
  updateCampaign(tenantId: string, campaignId: string, raw: unknown): Promise<CampaignView>;
  listCampaigns(
    tenantId: string,
    page?: { readonly limit?: number; readonly offset?: number },
  ): Promise<CampaignView[]>;
  getCampaign(tenantId: string, campaignId: string): Promise<CampaignView>;
  transition(tenantId: string, campaignId: string, action: CampaignAction): Promise<CampaignView>;
  /** Up to 500 recipients per call. Addresses already on the roster are counted, not added. */
  enrollRecipients(
    tenantId: string,
    campaignId: string,
    raw: unknown,
  ): Promise<{
    readonly enrolled: number;
    readonly duplicates: number;
    readonly duplicatesInBatch: number;
  }>;
  /** Never returns an address or its ciphertext. */
  listRecipients(
    tenantId: string,
    campaignId: string,
    options?: {
      readonly status?: RecipientStatus;
      readonly limit?: number;
      readonly offset?: number;
    },
  ): Promise<store.RecipientView[]>;
  markShipped(
    tenantId: string,
    campaignId: string,
    recipientIds: unknown,
    shipmentReference?: unknown,
  ): Promise<{ readonly shipped: number; readonly skipped: number }>;
  optOut(tenantId: string, campaignId: string, recipientId: string): Promise<void>;
  dispatchDueInvites(tenantId: string, limit?: number): Promise<InviteDispatchSummary>;
  loadSampleForm(token: string): Promise<SampleFormView>;
  submitSample(
    token: string,
    input: SampleSubmitInput,
  ): Promise<{ readonly reviewId: string; readonly created: boolean }>;
  scrubExpiredRecipients(
    tenantId: string,
  ): Promise<{ readonly scrubbed: number; readonly deleted: number }>;
  /** `customers/redact`: deletes the roster rows held under these addresses or recovered HMACs. */
  eraseForEmails(
    tenantId: string,
    emails: readonly string[],
    extraEmailHmacs?: readonly string[],
    options?: SamplingEraseOptions,
  ): Promise<number>;
}

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );

export function sampleInvitationEmail(disclosure: string, url: string, postal: string) {
  const safeDisclosure =
    samplingDisclosureProblem(disclosure) === null ? disclosure : FREE_PRODUCT_DISCLOSURE_TEXT;
  const safePostal = postal && !isRatingGatedCopy(postal) ? postal : "";
  const neutral = "Share what you honestly think. Any rating is welcome.";
  return {
    html: `<p>${escapeHtml(safeDisclosure)}</p><p>${neutral}</p><p><a href="${escapeHtml(url)}">Write your review</a></p><p>${escapeHtml(safePostal)}</p>`,
    text: `${safeDisclosure}\n\n${neutral}\n\nWrite your review\n${url}\n\n${safePostal}`,
  };
}

function unwrap<T>(result: SamplingValidation<T>): T {
  if (result.ok) return result.value;
  const { code, ...detail } = result.error;
  throw new ReviewError(code, detail);
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !isUuid(value)) {
    throw new ReviewError("invalid_command", { field });
  }
  return value;
}

function checkedPage(page: { limit?: number; offset?: number } | undefined, fallback: number) {
  const limit = page?.limit ?? fallback;
  const offset = page?.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 100_000
  ) {
    throw new ReviewError("invalid_command", { reason: "invalid_pagination" });
  }
  return { limit, offset };
}

/** The key of the one review a recipient may own. The unique index on it makes a race converge. */
const samplingOrderKey = (recipientId: string): string => `sampling:${recipientId}`;

export function createSamplingService(deps: SamplingServiceDeps): SamplingService {
  const {
    pool,
    clock,
    keyring,
    sender,
    senderHmacSecret,
    core,
    contextHeaders,
    checkSenderAdapter,
    expectedSenderAdapter,
  } = deps;
  const baseUrl = trimTrailingSlashes(deps.appBaseUrl);

  async function assertActive(db: Parameters<typeof lockTenantState>[0], tenantId: string) {
    const state = await lockTenantState(db, tenantId);
    if (!state) throw new ReviewError("not_found");
    if (state !== "active")
      throw new ReviewError("illegal_transition", { reason: "tenant_inactive" });
  }

  async function viewsFor(
    db: Parameters<typeof store.readCampaignMetricInputs>[0],
    tenantId: string,
    campaigns: readonly store.CampaignRow[],
  ): Promise<CampaignView[]> {
    const inputs = await store.readCampaignMetricInputs(
      db,
      tenantId,
      campaigns.map((c) => c.id),
    );
    return campaigns.map((campaign) => {
      const m = inputs.get(campaign.id);
      return {
        ...campaign,
        metrics: campaignMetrics(
          m?.counts ?? { enrolled: 0, shipped: 0, invited: 0, submitted: 0, optedOut: 0 },
          m?.ratingSum ?? 0,
          m?.ratingCount ?? 0,
        ),
      };
    });
  }

  function verifyToken(token: string) {
    const res = verifySamplingToken(keyring, token, Math.floor(clock.now().getTime() / 1000));
    if (!res.ok) {
      throw new ReviewError(
        res.error === "expired_token" ? "stale_revision" : "actor_not_allowed",
        {
          reason: res.error,
        },
      );
    }
    return res;
  }

  /** A link works only for an invited or submitted recipient of a running or finished campaign with a submittable product id. */
  function assertLinkUsable(context: store.SubmitContext | null, productId: string) {
    if (!context || context.productId !== productId) throw new ReviewError("not_found");
    if (!isSafeKey(context.productId)) {
      throw new ReviewError("illegal_transition", { reason: "invalid_product_id" });
    }
    if (context.status !== "invited" && context.status !== "submitted") {
      throw new ReviewError("illegal_transition", { reason: "recipient_not_invited" });
    }
    if (!campaignAcceptsSubmissions(context.campaignStatus)) {
      throw new ReviewError("illegal_transition", { reason: "campaign_closed" });
    }
    return context;
  }

  async function sendInvite(
    tenantId: string,
    claimed: store.ClaimedRecipient,
    policy: {
      senderName: string | null;
      senderDomain: string | null;
      postalAddress: string | null;
    },
  ): Promise<"invited" | "failed" | "suppressed" | "stale" | "tenant_inactive" | "deferred"> {
    const now = clock.now();

    // Resolve asynchronous prerequisites (such as tenant sender-adapter lookup) BEFORE entering
    // the recipient authorization and decryption boundary, so an opt-out, cancellation, or erasure
    // committed during that async wait is always observed before decryption or dispatch.
    if (checkSenderAdapter && !(await checkSenderAdapter(tenantId))) {
      return "deferred";
    }

    // Atomically re-validate tenant state, campaign status, recipient status, lease ownership,
    // and suppression immediately before dispatch, reading contact ciphertext ONLY from this
    // re-validated row so an opt-out, cancellation, or erasure committed after claim never sends.
    const gate = await withTenantTransaction(pool, tenantId, async (db) => {
      if ((await lockTenantState(db, tenantId)) !== "active") return "tenant_inactive" as const;
      const recipient = await store.revalidateClaimedRecipient(
        db,
        tenantId,
        claimed.id,
        claimed.claimToken,
      );
      if (!recipient) return "stale" as const;
      if (!isSafeKey(recipient.productId)) {
        await store.markInviteFailed(
          db,
          tenantId,
          recipient.id,
          "invalid_product_id",
          null,
          now,
          claimed.claimToken,
        );
        return "failed" as const;
      }
      let email: string;
      try {
        email = decryptTenantText(
          keyring,
          tenantId,
          "sampling_pii",
          recipient.emailEncKeyId,
          recipient.emailEnc,
        );
      } catch {
        await store.markInviteFailed(
          db,
          tenantId,
          recipient.id,
          "decrypt_failed",
          null,
          now,
          claimed.claimToken,
        );
        return "failed" as const;
      }
      if (!isSingleEmailAddress(email)) {
        await store.markInviteFailed(
          db,
          tenantId,
          recipient.id,
          "invalid_email",
          null,
          now,
          claimed.claimToken,
        );
        return "failed" as const;
      }
      const hash = deriveWorkspaceEmailHmac(senderHmacSecret, tenantId, email);
      // Check suppression across ALL retained keyring versions so a pre-rotation `k1`
      // `erasure_locked` suppression always blocks a `k2` sampling invitation (FINAL10-P1-02).
      const emailHmacs = [
        ...new Set([
          ...(recipient.emailHmac ? [recipient.emailHmac] : []),
          ...emailHmacsForAllKeys(keyring, tenantId, email).map((entry) => entry.hmac),
        ]),
      ];
      if (await isSuppressedInDb(db, tenantId, emailHmacs, null, hash)) {
        await store.optOutRecipient(db, tenantId, recipient.campaignId, recipient.id, now);
        return "suppressed" as const;
      }
      return { recipient, toEmail: email, senderHash: hash, emailHmacs };
    });
    if (typeof gate === "string") return gate;
    const { recipient, toEmail, senderHash, emailHmacs } = gate;

    const fail = async (code: string, stop = false) => {
      const attempt = recipient.inviteAttempts + 1;
      const retryAt =
        stop || attempt >= SAMPLING_INVITE_MAX_ATTEMPTS
          ? null
          : new Date(now.getTime() + (INVITE_RETRY_DELAYS_MS[attempt - 1] ?? DAY_MS));
      await withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await store.markInviteFailed(
          db,
          tenantId,
          recipient.id,
          code,
          retryAt,
          now,
          claimed.claimToken,
        );
      });
      return "failed" as const;
    };
    const stopSuppressed = async () => {
      await withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await store.optOutRecipient(db, tenantId, recipient.campaignId, recipient.id, now);
      });
      return "suppressed" as const;
    };

    const nowSec = Math.floor(now.getTime() / 1000);
    const token = mintSamplingToken(
      keyring,
      {
        tenantId,
        campaignId: recipient.campaignId,
        recipientId: recipient.id,
        productId: recipient.productId,
      },
      nowSec,
    );
    const sampleUrl = `${baseUrl}/v1/sample/${token}`;
    const unsubscribeToken = mintUnsubscribeToken(
      { workspaceId: tenantId, emailHmac: senderHash, nowSec },
      deriveWorkspaceHmacKey(senderHmacSecret, tenantId),
    );
    const rawFromName = policy.senderName ?? "Store Reviews";
    const fromName = isRatingGatedCopy(rawFromName) ? "Store Reviews" : rawFromName;
    const safeDisclosure =
      samplingDisclosureProblem(recipient.disclosureText) === null
        ? recipient.disclosureText
        : FREE_PRODUCT_DISCLOSURE_TEXT;
    const fromDomain =
      policy.senderDomain ?? deps.defaultSenderDomain ?? UNCONFIGURED_SENDER_DOMAIN;
    const postal = policy.postalAddress ?? "";
    try {
      // When backed by `RequestSender`, wrap the underlying transport with `samplingDispatch` so
      // tenant, campaign, recipient (`claim_token`), adapter, and suppression checks are re-verified
      // under `tenant -> sampling_campaign -> sampling_recipient` locks right as `sendRaw` starts.
      const dispatchSender = sender.forSamplingDispatch
        ? sender.forSamplingDispatch({
            tenantId,
            campaignId: recipient.campaignId,
            recipientId: recipient.id,
            claimToken: claimed.claimToken,
            emailHmac: emailHmacs,
            senderHash,
            now,
            ...(expectedSenderAdapter !== undefined ? { expectedSenderAdapter } : {}),
          })
        : sender;
      const result = await dispatchSender.send({
        idempotencyKey: `reviews:sampling:${recipient.id}`,
        workspaceId: tenantId,
        tenantKey: tenantId,
        stream: "transactional",
        toEmail,
        fromName,
        fromEmail: `reviews@${fromDomain}`,
        subject: `Your honest review of the product from ${fromName}`,
        ...sampleInvitationEmail(safeDisclosure, sampleUrl, postal),
        ...(contextHeaders
          ? {
              headers: archwayContextHeaders("sampling_invited", {
                sample_url: sampleUrl,
                campaign_id: recipient.campaignId,
                recipient_id: recipient.id,
                product_id: safeSamplingProductLabel(recipient.productId),
                disclosure_text: safeDisclosure,
              }),
            }
          : {}),
        unsubscribeToken,
        unsubscribeBaseUrl: `${baseUrl}/v1/unsubscribe`,
        metadata: { sourceApp: "reviews" },
      });
      // The tenant's senderAdapter is not this deployment's ("capture" on Resend): nothing went
      // out. No attempt is spent; the claim's lease runs out and the invite is due again.
      if (result.deliveryId === "capture_blocked") return "deferred";
      // Withheld at the pre-transport dispatch fence due to opt-out, campaign cancellation,
      // erasure, or tenant deactivation committed after the pre-decryption gate.
      if (result.deliveryId === "sampling_stale") return "stale";
      if (result.deliveryId === "tenant_inactive") return "tenant_inactive";
      if (result.ok && (result.status === "sent" || result.status === "queued")) {
        // Recorded even if the tenant went inactive during the send: the mail did go out.
        await withTenantTransaction(pool, tenantId, async (db) => {
          await lockTenantState(db, tenantId);
          await store.markInvited(db, tenantId, recipient.id, now, claimed.claimToken);
        });
        return "invited";
      }
      const reason = result.suppressReason;
      if (
        reason === "unsubscribe" ||
        reason === "hard_bounce" ||
        reason === "spam_complaint" ||
        reason === "erased_tombstone" ||
        reason === "invalid_email" ||
        reason === "manual_suppressed"
      ) {
        return stopSuppressed();
      }
      return fail(result.status === "paused_deliverability" ? "paused" : "send_failed");
    } catch {
      return fail("send_error");
    }
  }

  return {
    async createCampaign(tenantId, raw) {
      const input = unwrap(validateCampaignInput(raw));
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const row = await store.insertCampaign(db, tenantId, {
          id: randomUUID(),
          ...input,
          now: clock.now(),
        });
        return (await viewsFor(db, tenantId, [row]))[0]!;
      });
    },

    async updateCampaign(tenantId, campaignId, raw) {
      requireUuid(campaignId, "campaignId");
      const patch = unwrap(validateCampaignPatch(raw));
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const current = await store.getCampaign(db, tenantId, campaignId, true);
        if (!current) throw new ReviewError("not_found");
        if (current.status !== "draft" && current.status !== "active") {
          throw new ReviewError("illegal_transition", { reason: "campaign_closed" });
        }
        if (patch.productIds && current.status !== "draft") {
          throw new ReviewError("illegal_transition", { reason: "products_locked" });
        }
        const row = await store.updateCampaign(db, tenantId, campaignId, patch, clock.now());
        if (!row) throw new ReviewError("not_found");
        return (await viewsFor(db, tenantId, [row]))[0]!;
      });
    },

    async listCampaigns(tenantId, page) {
      const { limit, offset } = checkedPage(page, 50);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        return viewsFor(db, tenantId, await store.listCampaigns(db, tenantId, limit, offset));
      });
    },

    async getCampaign(tenantId, campaignId) {
      requireUuid(campaignId, "campaignId");
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const row = await store.getCampaign(db, tenantId, campaignId);
        if (!row) throw new ReviewError("not_found");
        return (await viewsFor(db, tenantId, [row]))[0]!;
      });
    },

    async transition(tenantId, campaignId, action) {
      requireUuid(campaignId, "campaignId");
      if (!isCampaignAction(action)) throw new ReviewError("unknown_action", { field: "action" });
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const current = await store.getCampaign(db, tenantId, campaignId, true);
        if (!current) throw new ReviewError("not_found");
        const to = campaignTransition(current.status, action);
        if (!to || to === "draft") {
          throw new ReviewError("illegal_transition", { from: current.status, action });
        }
        const row = await store.setCampaignStatus(db, tenantId, campaignId, to, clock.now());
        if (!row) throw new ReviewError("not_found");
        return (await viewsFor(db, tenantId, [row]))[0]!;
      });
    },

    async enrollRecipients(tenantId, campaignId, raw) {
      requireUuid(campaignId, "campaignId");
      if (Array.isArray(raw) && raw.length > MAX_RECIPIENTS_PER_BATCH) {
        throw new ReviewError("invalid_command", { field: "recipients", reason: "too_many" });
      }
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        const campaign = await store.getCampaign(db, tenantId, campaignId, true);
        if (!campaign) throw new ReviewError("not_found");
        if (!campaignAcceptsRecipients(campaign.status)) {
          throw new ReviewError("illegal_transition", { reason: "campaign_closed" });
        }
        const { rows, duplicatesInBatch } = unwrap(
          validateRecipientBatch(raw, campaign.productIds),
        );
        const prepared = rows.map((row) => {
          const enc = encryptTenantText(keyring, tenantId, "sampling_pii", row.email);
          const hashed = emailHmac(keyring, tenantId, row.email);
          const retainedEmailHmacs = [
            ...new Set([
              hashed.hmac,
              ...emailHmacsForAllKeys(keyring, tenantId, row.email).map((entry) => entry.hmac),
            ]),
          ];
          const insert: store.RecipientInsert = {
            id: randomUUID(),
            productId: row.productId,
            emailEnc: enc.ciphertext,
            emailEncKeyId: enc.keyId,
            emailHmac: hashed.hmac,
            emailHmacKeyId: hashed.keyId,
            retainedEmailHmacs,
            orderReference: row.orderReference,
            shipmentReference: row.shipmentReference,
          };
          return { email: row.email, insert };
        });
        const candidateHmacs = prepared.flatMap(
          (item) => item.insert.retainedEmailHmacs ?? [item.insert.emailHmac],
        );
        // FINAL13-P1-01: resolve existing campaign recipients via primary OR retained HMAC overlap
        // under the campaign `FOR UPDATE` lock BEFORE inserting, so rotated-key re-enrollment
        // (k1 -> k2, k2 -> k1, or pre-0046 scrubbed rows) never creates duplicate recipients.
        const existingMatches = await store.findExistingCampaignRecipientMatches(
          db,
          tenantId,
          campaignId,
          candidateHmacs,
        );
        const existingHmacSet = new Set<string>();
        for (const match of existingMatches) {
          if (match.emailHmac) existingHmacSet.add(match.emailHmac);
          for (const h of match.retainedEmailHmacs) {
            if (h) existingHmacSet.add(h);
          }
        }
        const existingDuplicates: typeof prepared = [];
        const toInsert: typeof prepared = [];
        for (const item of prepared) {
          const itemHmacs = item.insert.retainedEmailHmacs ?? [item.insert.emailHmac];
          if (itemHmacs.some((h) => existingHmacSet.has(h))) {
            existingDuplicates.push(item);
          } else {
            toInsert.push(item);
          }
        }

        const now = clock.now();
        const inserted =
          toInsert.length > 0
            ? await store.insertRecipients(
                db,
                tenantId,
                campaignId,
                toInsert.map((item) => item.insert),
                now,
              )
            : [];
        const insertedIds = new Set(inserted);
        const allDuplicates = [
          ...existingDuplicates,
          ...toInsert.filter((item) => !insertedIds.has(item.insert.id)),
        ];
        // FINAL12-P1-02 / FINAL13-P1-01: backfill/union `retained_email_hmacs` on existing
        // duplicate or rotated-key recipients in this campaign without altering duplicate return
        // counts, recipient status, schedule, or existing ciphertext retention state.
        const backfilledIds =
          allDuplicates.length > 0
            ? await store.backfillRetainedEmailHmacsForCampaign(
                db,
                tenantId,
                campaignId,
                allDuplicates.map(
                  (item) => item.insert.retainedEmailHmacs ?? [item.insert.emailHmac],
                ),
              )
            : [];
        const newlyInserted = toInsert.filter((item) => insertedIds.has(item.insert.id));
        const toCoordinate =
          backfilledIds.length > 0 ? [...newlyInserted, ...allDuplicates] : newlyInserted;
        if (toCoordinate.length > 0) {
          // Match each recipient independently (with rotated-key derivation while plaintext is in
          // hand) so an unrelated batch recipient's hash is never merged into another customer's
          // open redaction job (FINAL9-P1-01 / FINAL9-P1-02).
          await bumpMatchingOpenRedactionJobsBatchInTx(
            db,
            tenantId,
            toCoordinate.map((item) => ({
              emailHmacs: [{ hmac: item.insert.emailHmac, keyId: item.insert.emailHmacKeyId }],
              hmacForKeyId: (keyId: string) => emailHmac(keyring, tenantId, item.email, keyId).hmac,
              fallbackKeyIds: keyring.keyIds(),
            })),
            now,
          );
        }
        return {
          enrolled: inserted.length,
          duplicates: prepared.length - inserted.length,
          duplicatesInBatch,
        };
      });
    },

    async listRecipients(tenantId, campaignId, options = {}) {
      requireUuid(campaignId, "campaignId");
      const { limit, offset } = checkedPage(options, 100);
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        if (!(await store.getCampaign(db, tenantId, campaignId))) {
          throw new ReviewError("not_found");
        }
        return store.listRecipients(db, tenantId, campaignId, {
          ...(options.status ? { status: options.status } : {}),
          limit,
          offset,
        });
      });
    },

    async markShipped(tenantId, campaignId, recipientIds, shipmentReference) {
      requireUuid(campaignId, "campaignId");
      if (
        !Array.isArray(recipientIds) ||
        recipientIds.length < 1 ||
        recipientIds.length > MAX_RECIPIENTS_PER_BATCH
      ) {
        throw new ReviewError("invalid_command", { field: "recipientIds" });
      }
      const ids = [...new Set(recipientIds.map((id) => requireUuid(id, "recipientIds")))];
      if (
        shipmentReference !== undefined &&
        shipmentReference !== null &&
        (typeof shipmentReference !== "string" ||
          shipmentReference.trim() === "" ||
          shipmentReference.length > MAX_REFERENCE_CHARS ||
          /\p{Cc}/u.test(shipmentReference))
      ) {
        throw new ReviewError("invalid_command", { field: "shipmentReference" });
      }
      const reference = typeof shipmentReference === "string" ? shipmentReference.trim() : null;
      return withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const campaign = await store.getCampaign(db, tenantId, campaignId, true);
        if (!campaign) throw new ReviewError("not_found");
        if (campaign.status !== "active") {
          throw new ReviewError("illegal_transition", { reason: "campaign_not_active" });
        }
        const now = clock.now();
        const shipped = await store.shipRecipients(db, tenantId, campaignId, ids, {
          shipmentReference: reference,
          inviteDueAt: new Date(now.getTime() + campaign.inviteDelayDays * DAY_MS),
          now,
        });
        return { shipped: shipped.length, skipped: ids.length - shipped.length };
      });
    },

    async optOut(tenantId, campaignId, recipientId) {
      requireUuid(campaignId, "campaignId");
      requireUuid(recipientId, "recipientId");
      await withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const recipient = await store.getRecipientView(db, tenantId, campaignId, recipientId);
        if (!recipient) throw new ReviewError("not_found");
        if (!canRecipientTransition(recipient.status, "opted_out")) {
          throw new ReviewError("illegal_transition", { from: recipient.status });
        }
        await store.optOutRecipient(db, tenantId, campaignId, recipientId, clock.now());
      });
    },

    async dispatchDueInvites(tenantId, limit = DEFAULT_INVITES_PER_TICK) {
      const now = clock.now();
      const claimed = await withTenantTransaction(pool, tenantId, async (db) => {
        if ((await lockTenantState(db, tenantId)) !== "active") return [];
        return store.claimDueRecipients(
          db,
          tenantId,
          now,
          new Date(now.getTime() + INVITE_LEASE_MS),
          limit,
        );
      });
      const summary = { claimed: claimed.length, invited: 0, failed: 0, suppressed: 0 };
      if (claimed.length === 0) return summary;
      const { profile } = await core.exportProfile(tenantId);
      for (const recipient of claimed) {
        const outcome = await sendInvite(tenantId, recipient, profile.requestPolicy);
        // Uninstalled or redacting mid-batch, or a sender that captures: send nothing more. The
        // leases run out unused.
        if (outcome === "tenant_inactive" || outcome === "deferred") break;
        // Opted out, erased, or campaign cancelled after claim: skip this recipient only.
        if (outcome === "stale") continue;
        summary[outcome]++;
      }
      return summary;
    },

    async loadSampleForm(token) {
      const claims = verifyToken(token);
      return withTenantTransaction(pool, claims.tenantId, async (db) => {
        await assertActive(db, claims.tenantId);
        const context = assertLinkUsable(
          await store.getSubmitContext(db, claims.tenantId, claims.campaignId, claims.recipientId),
          claims.productId,
        );
        return {
          productId: safeSamplingProductLabel(context.productId),
          disclosureText:
            samplingDisclosureProblem(context.disclosureText) === null
              ? context.disclosureText
              : FREE_PRODUCT_DISCLOSURE_TEXT,
          campaignName: safeSamplingCampaignName(context.campaignName),
        };
      });
    },

    async submitSample(token, input) {
      const claims = verifyToken(token);
      const { tenantId } = claims;
      const now = clock.now();
      const orderKey = samplingOrderKey(claims.recipientId);

      const context = await withTenantTransaction(pool, tenantId, async (db) => {
        await assertActive(db, tenantId);
        const found = assertLinkUsable(
          await store.getSubmitContext(db, tenantId, claims.campaignId, claims.recipientId),
          claims.productId,
        );
        const existing = await findReviewByOrderAndProduct(db, tenantId, orderKey, found.productId);
        const email =
          found.emailEnc && found.emailEncKeyId
            ? decryptTenantText(
                keyring,
                tenantId,
                "sampling_pii",
                found.emailEncKeyId,
                found.emailEnc,
              )
            : undefined;
        return { found, existing, email };
      });

      // A recipient who opts out or a campaign that is cancelled before the write must not collect.
      const assertInTx = async (db: Parameters<typeof store.getSubmitContext>[0]) => {
        assertLinkUsable(
          await store.getSubmitContext(db, tenantId, claims.campaignId, claims.recipientId, true),
          claims.productId,
        );
      };
      const content = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        body: input.body,
        rating: input.rating,
      };
      const reviseExisting = async (reviewId: string) => {
        await core.submitRevision(tenantId, reviewId, content, { assertInTx });
        return { reviewId, created: false };
      };

      let result: { reviewId: string; created: boolean };
      if (context.existing) {
        result = await reviseExisting(context.existing.id);
      } else {
        try {
          // Any rating from 1 to 5 is stored and goes through the normal publish policy. Nothing
          // here reads the rating. 16 CFR 465.5 requires the free product to be disclosed.
          const created = await core.submitReview(
            tenantId,
            {
              subject: { kind: "product", productId: context.found.productId },
              content,
              author: {
                ...(input.authorDisplayName !== undefined
                  ? { displayName: input.authorDisplayName }
                  : {}),
                ...(context.email ? { email: context.email } : {}),
              },
              order: { orderId: orderKey },
              source: "sampling",
              collectionMethod: "post_fulfillment",
              verification: { status: "verified_reviewer", method: "signed_link", verifiedAt: now },
              incentive: { kind: "free_product", disclosed: true },
            },
            { assertInTx },
          );
          result = { reviewId: created.reviewId, created: true };
        } catch (error) {
          if (
            !isPgError(error, "23505") ||
            (error as { constraint?: unknown }).constraint !== SIGNED_LINK_UNIQUE_INDEX
          ) {
            throw error;
          }
          const winner = await withTenantTransaction(pool, tenantId, (db) =>
            findReviewByOrderAndProduct(db, tenantId, orderKey, context.found.productId),
          );
          if (!winner) throw error;
          result = await reviseExisting(winner.id);
        }
      }

      // Not asserted active: the review is already written, so the recipient must show it.
      await withTenantTransaction(pool, tenantId, async (db) => {
        await lockTenantState(db, tenantId);
        await store.markSubmitted(db, tenantId, claims.recipientId, result.reviewId, clock.now());
      });
      return result;
    },

    async scrubExpiredRecipients(tenantId) {
      const now = clock.now();
      return withTenantTransaction(pool, tenantId, async (db) => {
        // The tenant row first, as shop/redact does, so the two never deadlock.
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateShared(db, tenantId);
        const heldKeyIds = [...new Set([keyring.currentKeyId(tenantId), ...keyring.keyIds()])];
        const deriveRetainedHmacs =
          heldKeyIds.length > 1
            ? (row: { readonly emailEnc: string; readonly emailEncKeyId: string }) => {
                try {
                  const plain = decryptTenantText(
                    keyring,
                    tenantId,
                    "sampling_pii",
                    row.emailEncKeyId,
                    row.emailEnc,
                  )
                    .trim()
                    .toLowerCase();
                  return plain
                    ? emailHmacsForAllKeys(keyring, tenantId, plain).map((entry) => entry.hmac)
                    : [];
                } catch {
                  return [];
                }
              }
            : undefined;
        return store.scrubExpired(
          db,
          tenantId,
          now,
          new Date(now.getTime() - SAMPLING_EMAIL_RETENTION_DAYS * DAY_MS),
          new Date(now.getTime() - SAMPLING_ROW_RETENTION_DAYS * DAY_MS),
          deriveRetainedHmacs,
        );
      });
    },

    async eraseForEmails(tenantId, emails, extraEmailHmacs = [], options) {
      if (!isUuid(tenantId)) return 0;
      const addresses = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
      const rawHmacs = extraEmailHmacs.map((h) => h.trim()).filter(Boolean);
      if (addresses.length === 0 && rawHmacs.length === 0) return 0;

      const {
        deleted,
        discoveredEmails,
        discoveredEmailHmacs,
        discoveredReviewIds,
        discoveredOrderIds,
      } = await withTenantTransaction(pool, tenantId, async (db) => {
        // The tenant row first, as shop/redact does. Not asserted active: an uninstalled shop's
        // customers/redact must still erase.
        await lockTenantState(db, tenantId);
        await lockTenantRedactionGateExclusive(db, tenantId);
        const hashes = new Set<string>(rawHmacs);
        const derivedFromAddresses = new Set<string>();
        const heldKeyIds = [...new Set([keyring.currentKeyId(tenantId), ...keyring.keyIds()])];
        if (addresses.length > 0) {
          const keyIds = new Set([
            ...heldKeyIds,
            ...(await store.distinctEmailHmacKeyIds(db, tenantId)),
          ]);
          for (const address of addresses) {
            for (const keyId of keyIds) {
              try {
                const h = emailHmac(keyring, tenantId, address, keyId).hmac;
                hashes.add(h);
                derivedFromAddresses.add(h);
              } catch {
                // Defensive: skip a retired key no longer held by the keyring.
              }
            }
          }
        }

        // Cross-key encrypted reconciliation is ONLY needed when key rotation is active
        // (`heldKeyIds.length > 1`) AND at least one incoming HMAC does not already correspond
        // to a known plaintext address (i.e. omitted-email / post-retention redaction). When
        // every hash comes from `addresses` (or only 1 key exists), every held key version is
        // already in `hashes`, so zero `sampling_pii` decryption is performed.
        const needCrossKeyReconciliation =
          heldKeyIds.length > 1 && rawHmacs.some((h) => !derivedFromAddresses.has(h));

        const discoveredEmailSet = new Set<string>();
        const discoveredHmacMap = new Map<string, string | null>();
        const discoveredReviewIdSet = new Set<string>();
        const discoveredOrderIdSet = new Set<string>();
        const newlyDerivedHmacs = new Set<string>();
        const recordHmac = (
          hmac: string | null | undefined,
          keyId: string | null | undefined,
          trackNew = false,
        ) => {
          const clean = hmac?.trim();
          if (!clean) return;
          const normalizedKey = keyId ?? null;
          const existing = discoveredHmacMap.get(clean);
          if (existing === undefined || (existing === null && normalizedKey !== null)) {
            discoveredHmacMap.set(clean, normalizedKey);
          }
          if (trackNew && !hashes.has(clean)) {
            hashes.add(clean);
            newlyDerivedHmacs.add(clean);
          }
        };
        const recordDeletedRow = (
          row: store.DeletedRecipientIdentity,
          decryptIfNeeded: boolean,
        ) => {
          // Always collect non-PII cross-key HMAC linkage + linked sampling review IDs directly
          // from deleted rows so post-90-day retention redactions still propagate rotated-key
          // HMACs and sampling-token review erasures even when `email_enc` is NULL or `k1` was
          // already retired from the keyring (FINAL11-P1-02).
          recordHmac(row.emailHmac, row.emailHmacKeyId, true);
          for (const retained of row.retainedEmailHmacs ?? []) {
            recordHmac(retained, null, true);
          }
          if (row.reviewId) {
            discoveredReviewIdSet.add(row.reviewId);
            discoveredOrderIdSet.add(samplingOrderKey(row.id));
          }
          if (decryptIfNeeded && row.emailEnc && row.emailEncKeyId) {
            try {
              const decrypted = decryptTenantText(
                keyring,
                tenantId,
                "sampling_pii",
                row.emailEncKeyId,
                row.emailEnc,
              )
                .trim()
                .toLowerCase();
              if (decrypted) {
                discoveredEmailSet.add(decrypted);
                for (const derived of emailHmacsForAllKeys(keyring, tenantId, decrypted)) {
                  recordHmac(derived.hmac, derived.keyId, true);
                }
              }
            } catch {
              // Ciphertext unreadable under current keyring: stored/retained HMACs still recorded.
            }
          }
        };

        // Step 1: Delete every recipient matching `hashes` via `email_hmac` OR cross-key
        // `retained_email_hmacs` (post-90-day scrubbed rows included!).
        const directDeleted = await store.deleteRecipientsByEmailHmacReturning(db, tenantId, [
          ...hashes,
        ]);
        let totalDeleted = directDeleted.length;
        for (const row of directDeleted) {
          recordDeletedRow(row, needCrossKeyReconciliation);
        }

        // Step 2: When cross-key reconciliation is active, also scan any remaining encrypted
        // `sampling_recipient` rows (e.g. pre-0046 rows whose `retained_email_hmacs` was empty)
        // across all held key versions.
        const crossKeyMatchedIds: string[] = [];
        if (needCrossKeyReconciliation && hashes.size > 0) {
          let cursor: string | null = null;
          for (;;) {
            const page = await store.listEncryptedRecipientsPage(db, tenantId, cursor, 500);
            if (page.length === 0) break;
            cursor = page[page.length - 1]!.id;
            for (const row of page) {
              let decrypted: string;
              try {
                decrypted = decryptTenantText(
                  keyring,
                  tenantId,
                  "sampling_pii",
                  row.emailEncKeyId,
                  row.emailEnc,
                )
                  .trim()
                  .toLowerCase();
              } catch {
                continue;
              }
              if (!decrypted) continue;
              const derivedAll = emailHmacsForAllKeys(keyring, tenantId, decrypted);
              if (derivedAll.some((entry) => hashes.has(entry.hmac))) {
                crossKeyMatchedIds.push(row.id);
                discoveredEmailSet.add(decrypted);
                recordHmac(row.emailHmac, row.emailHmacKeyId, true);
                for (const derived of derivedAll) {
                  recordHmac(derived.hmac, derived.keyId, true);
                }
              }
            }
            if (page.length < 500) break;
          }
        }

        if (crossKeyMatchedIds.length > 0 || newlyDerivedHmacs.size > 0) {
          const followUpDeleted = await store.deleteRecipientsByIdsOrEmailHmacReturning(
            db,
            tenantId,
            crossKeyMatchedIds,
            [...newlyDerivedHmacs],
          );
          totalDeleted += followUpDeleted.length;
          for (const row of followUpDeleted) {
            recordDeletedRow(row, false);
          }
        }

        const foundEmails = [...discoveredEmailSet];
        const foundHmacs = [...discoveredHmacMap.entries()].map(([hmac, keyId]) => ({
          hmac,
          keyId,
        }));
        const foundReviewIds = [...discoveredReviewIdSet];
        const foundOrderIds = [...discoveredOrderIdSet];
        if (
          foundEmails.length > 0 ||
          foundHmacs.length > 0 ||
          foundReviewIds.length > 0 ||
          foundOrderIds.length > 0
        ) {
          // Terminal leaf (Level 4-5): persist newly discovered sampling identities into the
          // open `customer_redaction_job` inside this same transaction before COMMIT so a crash
          // right after deleting the recipient row can never lose its rotated-key identity.
          await options?.onDiscoveredInTx?.(db, {
            emails: foundEmails,
            emailHmacs: foundHmacs,
            reviewIds: foundReviewIds,
            orderIds: foundOrderIds,
          });
        }

        return {
          deleted: totalDeleted,
          discoveredEmails: foundEmails,
          discoveredEmailHmacs: foundHmacs,
          discoveredReviewIds: foundReviewIds,
          discoveredOrderIds: foundOrderIds,
        };
      });

      if (
        discoveredEmails.length > 0 ||
        discoveredEmailHmacs.length > 0 ||
        discoveredReviewIds.length > 0 ||
        discoveredOrderIds.length > 0
      ) {
        options?.onDiscovered?.({
          emails: discoveredEmails,
          emailHmacs: discoveredEmailHmacs,
          reviewIds: discoveredReviewIds,
          orderIds: discoveredOrderIds,
        });
      }
      return deleted;
    },
  };
}
