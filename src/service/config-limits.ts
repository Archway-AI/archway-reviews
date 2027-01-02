import {
  DEFAULT_INCENTIVE_PROGRAM_V1,
  assertConfigDocumentWithinLimits,
  buildReviewsConfigDocument,
  deriveWebhookConfigKey,
  hostConfigFromProfile,
  incentiveProgramFromDomain,
  requestPolicyFromProfile,
  stripUrlQueryAndFragment,
  widgetsFromProfile,
  type EcosystemIntegrationConfigV1,
  type OutboundWebhookConfigV1,
  type ProductReviewGroupConfigV1,
  type RetailSyndicationTargetConfigV1,
  type ReviewsConfigDocumentV1,
} from "../domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  assembledEmailCopyIsRatingGated,
} from "../domain/email-template.ts";
import { integrationSettingsToV1, type IntegrationKind } from "../domain/ecosystem-integrations.ts";
import { ReviewError } from "../domain/errors.ts";
import type { IncentiveProgram } from "../domain/incentives.ts";
import { canonicalIncentiveDisclosureFallback } from "../domain/incentive-disclosure.ts";
import { presentationDisclosureFacts } from "../domain/incentive-program.ts";
import { DEFAULT_PUBLISH_POLICY, type PublishPolicyConfig } from "../domain/policy.ts";
import {
  DEFAULT_REQUEST_POLICY,
  DEFAULT_REVIEWS_PROFILE,
  type ReviewsProfileV1,
} from "../domain/reviews-profile.ts";
import { DEFAULT_SMS_SETTINGS, assembledSmsCopyIsRatingGated } from "../domain/sms-settings.ts";
import * as configStore from "../store/config-v1.ts";
import type { Db } from "../store/db.ts";
import * as integrationStore from "../store/ecosystem-integrations.ts";
import * as incentiveStore from "../store/incentives.ts";
import { activeRequestPolicy } from "../store/profiles.ts";
import { activePolicy } from "../store/tenants.ts";

export function mapStoredWebhooksWithEffectiveKeys(
  rows: readonly configStore.StoredOutboundWebhookRow[],
): Array<{
  readonly row: configStore.StoredOutboundWebhookRow;
  readonly effectiveKey: string;
  readonly config: OutboundWebhookConfigV1;
}> {
  const usedKeys = new Set<string>();
  for (const row of rows) {
    if (row.configKey) usedKeys.add(row.configKey);
  }
  return rows.map((row) => {
    const cleanUrl = stripUrlQueryAndFragment(row.url);
    const effectiveKey = row.configKey ?? deriveWebhookConfigKey(cleanUrl, usedKeys);
    const signingSecretRef = row.signingSecretRef ?? `custody:outbound_webhook/${effectiveKey}`;
    return {
      row,
      effectiveKey,
      config: {
        key: effectiveKey,
        url: cleanUrl,
        topics: row.topics,
        enabled: row.enabled,
        signing_secret_ref: { $secretRef: signingSecretRef },
      },
    };
  });
}

/** The pointer exported for a credential that was set in Studio rather than from a `$secretRef`. */
export function integrationCustodySecretRef(kind: IntegrationKind): string {
  return `custody:integrations/${kind}`;
}

function integrationConfigFromStored(
  c: integrationStore.StoredIntegrationConnector,
): EcosystemIntegrationConfigV1 {
  const ref =
    c.credentialSecretRef ?? (c.hasCredential ? integrationCustodySecretRef(c.kind) : null);
  return {
    kind: c.kind,
    enabled: c.enabled,
    settings: integrationSettingsToV1(c.kind, c.settings),
    credential_ref: ref ? { $secretRef: ref } : null,
  };
}

async function readPublishPolicyOptional(db: Db, tenantId: string): Promise<PublishPolicyConfig> {
  const { rows } = await db.query<{ config: PublishPolicyConfig }>(
    `select config from publish_policy where tenant_id = $1 order by version desc limit 1`,
    [tenantId],
  );
  return rows[0]?.config ?? DEFAULT_PUBLISH_POLICY;
}

export async function readCurrentConfigInTx(
  db: Db,
  tenantId: string,
  tenantHost: "shopify" | "commerce",
  options: {
    readonly profileOverride?: ReviewsProfileV1;
    readonly fallbackMissingPolicy?: boolean;
  } = {},
): Promise<{
  readonly doc: ReviewsConfigDocumentV1;
  readonly hasProfileRevision: boolean;
  readonly requestPolicyRepaired: boolean;
  readonly incentiveProgramRepaired: boolean;
  /** The incentive program row as stored, before any cap or disclosure repair. */
  readonly storedIncentiveProgram: IncentiveProgram | null;
  readonly storedWebhooks: ReturnType<typeof mapStoredWebhooksWithEffectiveKeys>;
  readonly storedSyndicationTargets: readonly configStore.StoredRetailSyndicationTargetRow[];
  readonly storedIntegrationConnectors: readonly integrationStore.StoredIntegrationConnector[];
}> {
  const profileRev = await configStore.activeProfileRevisionWithRefs(db, tenantId);
  const profile = options.profileOverride ??
    profileRev?.profile ?? {
      ...DEFAULT_REVIEWS_PROFILE,
      host: { ...DEFAULT_REVIEWS_PROFILE.host, kind: tenantHost },
      publishPolicy: options.fallbackMissingPolicy
        ? await readPublishPolicyOptional(db, tenantId)
        : (await activePolicy(db, tenantId)).config,
      requestPolicy: (await activeRequestPolicy(db, tenantId))?.config ?? DEFAULT_REQUEST_POLICY,
    };

  const incentiveFound = await incentiveStore.getProgramWithRepairStatus(db, tenantId);
  const incentiveRow = incentiveFound?.program ?? null;
  let incentiveProgramRepaired = Boolean(incentiveFound?.disclosureRepaired);
  let requestPolicyRepaired = Boolean(
    !options.profileOverride && profileRev?.requestPolicyRepaired,
  );
  let incentiveConfig = incentiveRow
    ? incentiveProgramFromDomain(incentiveRow)
    : DEFAULT_INCENTIVE_PROGRAM_V1;

  // Normalize historical cross-resource combinations (e.g. individually valid SMS/email +
  // incentive disclosure that concatenate into prohibited solicitation copy) so exported configs
  // always pass combined validation and self-diff cleanly. Track both repair flags so live Config
  // v1 apply persists coupled repairs atomically instead of letting historical fragments resurface.
  let exportedRequestPolicy = profile.requestPolicy;
  if (incentiveConfig.enabled) {
    // The stored text counts too: a legacy disclosure replaced on read must not leave behind the
    // merchant fragment it combined with.
    const disclosures = [
      ...new Set([incentiveConfig.disclosure_text, incentiveFound?.stored.disclosureText ?? ""]),
    ].filter(Boolean);
    const emailTpl = exportedRequestPolicy.emailTemplate ?? DEFAULT_EMAIL_TEMPLATE;
    const smsSettings = exportedRequestPolicy.sms;
    const emailCollides = disclosures.some((disclosure) =>
      assembledEmailCopyIsRatingGated(
        emailTpl,
        exportedRequestPolicy.senderName,
        null,
        disclosure,
        exportedRequestPolicy.postalAddress,
      ),
    );
    const smsCollides = Boolean(
      smsSettings &&
      disclosures.some((disclosure) =>
        assembledSmsCopyIsRatingGated(
          smsSettings.messageTemplate,
          exportedRequestPolicy.senderName,
          disclosure,
        ),
      ),
    );
    if (emailCollides) {
      exportedRequestPolicy = {
        ...exportedRequestPolicy,
        emailTemplate: DEFAULT_EMAIL_TEMPLATE,
      };
      requestPolicyRepaired = true;
    }
    if (smsCollides && smsSettings) {
      exportedRequestPolicy = {
        ...exportedRequestPolicy,
        sms: { ...smsSettings, messageTemplate: DEFAULT_SMS_SETTINGS.messageTemplate },
      };
      requestPolicyRepaired = true;
    }
    if (emailCollides || smsCollides) {
      const safeDisclosure = canonicalIncentiveDisclosureFallback(
        presentationDisclosureFacts({
          rewardType: incentiveConfig.reward_type,
          rewardValue: incentiveConfig.reward_value,
          currencyCode: incentiveConfig.currency_code,
          minOrderCents: incentiveConfig.min_order_cents,
          requireMedia: incentiveConfig.require_media,
          ...(incentiveConfig.amount_unit_scale
            ? { amountUnitScale: incentiveConfig.amount_unit_scale }
            : {}),
        }),
      );
      incentiveProgramRepaired = true;
      if (safeDisclosure !== incentiveConfig.disclosure_text) {
        incentiveConfig = { ...incentiveConfig, disclosure_text: safeDisclosure };
      }
    }
  }

  const storedGroups = await configStore.listProductGroupsWithMembers(db, tenantId);
  const productGroups: ProductReviewGroupConfigV1[] = storedGroups.map((g) => ({
    group_key: g.groupKey,
    scope: g.scope,
    title: g.title,
    members: g.members,
  }));

  const rawWebhooks = await configStore.listOutboundWebhooksForConfig(db, tenantId);
  const storedWebhooks = mapStoredWebhooksWithEffectiveKeys(rawWebhooks);

  // `sftp_direct` targets are admin-API-only: config export omits them and prune never sees them.
  const storedTargets = (
    await configStore.listRetailSyndicationTargetsForConfig(db, tenantId)
  ).filter((t) => t.transport !== "sftp_direct");
  const retailTargets: RetailSyndicationTargetConfigV1[] = storedTargets.map((t) => {
    const refStr =
      t.credentialSecretRef ?? (t.hasCredential ? `custody:retail_syndication/${t.partner}` : null);
    return {
      partner: t.partner,
      channel: t.channel,
      transport: t.transport,
      // Always strip query strings on export so presigned S3/GCS tokens never leak.
      endpoint_url: stripUrlQueryAndFragment(t.endpointUrl),
      partner_account_id: t.partnerAccountId,
      auth_header_name: t.authHeaderName,
      auth_secret_ref: refStr ? { $secretRef: refStr } : null,
      enabled: t.enabled,
    };
  });

  const storedIntegrationConnectors = await integrationStore.listConnectors(db, tenantId);

  // `insertProfileRevision` stores `host_secret_refs = null`, so a profile override must be
  // projected with `null` rather than inheriting the previous revision's secret refs.
  const hostSecretRefs = options.profileOverride ? null : profileRev?.hostSecretRefs;
  const doc = buildReviewsConfigDocument({
    host: hostConfigFromProfile(profile.host, hostSecretRefs),
    publish_policy: profile.publishPolicy,
    request_policy: requestPolicyFromProfile(exportedRequestPolicy),
    widgets: widgetsFromProfile(profile.widgets),
    checkout_cro: profile.checkoutCro,
    incentive_program: incentiveConfig,
    product_review_groups: productGroups,
    outbound_webhooks: storedWebhooks.map((w) => w.config),
    retail_syndication_targets: retailTargets,
    ecosystem_integrations: storedIntegrationConnectors.map(integrationConfigFromStored),
  });

  return {
    doc,
    hasProfileRevision: Boolean(profileRev),
    requestPolicyRepaired,
    incentiveProgramRepaired,
    storedIncentiveProgram: incentiveFound?.stored ?? null,
    storedWebhooks,
    storedSyndicationTargets: storedTargets,
    storedIntegrationConnectors,
  };
}

/**
 * Verifies inside the active tenant transaction that the tenant's full declarative configuration
 * remains within canonical node and serialized byte bounds so future exports and rollback
 * snapshots stay valid and transportable. Throws `ReviewError` to roll back over-limit writes.
 */
export async function assertTenantConfigWithinLimitsInTx(
  db: Db,
  tenantId: string,
  options: {
    readonly profileOverride?: ReviewsProfileV1;
    readonly errorCode?:
      "profile_invalid" | "policy_invalid" | "invalid_command" | "invalid_content";
  } = {},
): Promise<void> {
  const tenantHost = await configStore.readTenantHost(db, tenantId);
  if (!tenantHost) return;
  const { doc } = await readCurrentConfigInTx(db, tenantId, tenantHost, {
    ...(options.profileOverride ? { profileOverride: options.profileOverride } : {}),
    fallbackMissingPolicy: true,
  });
  const safe = assertConfigDocumentWithinLimits(doc);
  if (!safe.ok) {
    throw new ReviewError(options.errorCode ?? "invalid_content", {
      reason: "config_structure_limit_exceeded",
      issues: [safe.issue.message],
    });
  }
}
