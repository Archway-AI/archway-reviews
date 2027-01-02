import type {
  HostSecretsConfigV1,
  ProductReviewGroupConfigV1,
  ProductReviewGroupMemberConfigV1,
} from "../domain/config-v1.ts";
import type { OutboundWebhookTopic } from "../domain/outbound-webhooks.ts";
import type { ProductGroupMemberRole, ProductGroupScope } from "../domain/product-groups.ts";
import type {
  RetailSyndicationPartner,
  SyndicationTransport,
} from "../domain/retail-syndication-delivery.ts";
import {
  normalizeStoredProfile,
  profileSha256,
  storedRequestPolicyWasRepaired,
  type ReviewsProfileV1,
} from "../domain/reviews-profile.ts";
import type { SyndicationChannel } from "../domain/syndication-feed.ts";
import type { Db } from "./db.ts";

export interface StoredProfileRevisionWithRefs {
  readonly version: number;
  readonly profile: ReviewsProfileV1;
  readonly profileSha256: string;
  readonly hostSecretRefs: Partial<Record<keyof HostSecretsConfigV1, string | null>> | null;
  readonly requestPolicyRepaired?: boolean;
}

export interface StoredProductGroupWithMembers {
  readonly id: string;
  readonly groupKey: string;
  readonly scope: ProductGroupScope;
  readonly title: string;
  readonly members: readonly ProductReviewGroupMemberConfigV1[];
}

export interface StoredOutboundWebhookRow {
  readonly id: string;
  readonly configKey: string | null;
  readonly url: string;
  readonly topics: readonly OutboundWebhookTopic[];
  readonly enabled: boolean;
  readonly signingSecretRef: string | null;
}

export interface StoredRetailSyndicationTargetRow {
  readonly id: string;
  readonly partner: RetailSyndicationPartner;
  readonly channel: SyndicationChannel;
  readonly transport: SyndicationTransport;
  readonly endpointUrl: string;
  readonly partnerAccountId: string | null;
  readonly authHeaderName: string;
  readonly hasCredential: boolean;
  readonly credentialSecretRef: string | null;
  readonly enabled: boolean;
}

export interface StoredConfigApplyReceipt {
  readonly requestFingerprintSha256: string;
  readonly planHash: string;
  readonly beforeRevision: string;
  readonly afterRevision: string;
  readonly afterContentSha256: string;
  readonly receiptJson: Record<string, unknown>;
  readonly createdAt: Date;
}

export async function lockTenantConfig(
  db: Db,
  tenantId: string,
): Promise<"shopify" | "commerce" | null> {
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reviews_config_v1:' || $1::uuid::text, 0))",
    [tenantId],
  );
  const { rows } = await db.query<{ host: "shopify" | "commerce" }>(
    "select host from tenant where id = $1 for update",
    [tenantId],
  );
  return rows[0]?.host ?? null;
}

export async function readTenantHost(
  db: Db,
  tenantId: string,
): Promise<"shopify" | "commerce" | null> {
  const { rows } = await db.query<{ host: "shopify" | "commerce" }>(
    "select host from tenant where id = $1",
    [tenantId],
  );
  return rows[0]?.host ?? null;
}

export async function activeProfileRevisionWithRefs(
  db: Db,
  tenantId: string,
): Promise<StoredProfileRevisionWithRefs | undefined> {
  const { rows } = await db.query<StoredProfileRevisionWithRefs>(
    `select version, profile, profile_sha256 as "profileSha256",
       host_secret_refs as "hostSecretRefs"
     from tenant_profile_revision
     where tenant_id = $1
     order by version desc
     limit 1`,
    [tenantId],
  );
  const row = rows[0];
  if (!row) return undefined;
  const rawProfile = row.profile as unknown;
  const requestPolicyRepaired =
    typeof rawProfile === "object" &&
    rawProfile !== null &&
    "requestPolicy" in rawProfile &&
    storedRequestPolicyWasRepaired((rawProfile as { requestPolicy?: unknown }).requestPolicy);
  return {
    ...row,
    profile: normalizeStoredProfile(row.profile),
    requestPolicyRepaired,
  };
}

export async function insertProfileRevisionWithRefs(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly profile: ReviewsProfileV1;
    readonly hostSecretRefs: Record<keyof HostSecretsConfigV1, string | null>;
    readonly approvedById: string;
    readonly approvedByRole: string;
    readonly now: Date;
  },
): Promise<number> {
  const sha = profileSha256(input.profile);
  const { rows } = await db.query<{ version: number }>(
    `insert into tenant_profile_revision
       (tenant_id, version, profile, profile_sha256, host_secret_refs,
        approved_by_id, approved_by_role, created_at)
     select $1, coalesce(max(version), 0) + 1, $2, $3, $4::jsonb, $5, $6, $7
     from tenant_profile_revision where tenant_id = $1
     returning version`,
    [
      input.tenantId,
      JSON.stringify(input.profile),
      sha,
      JSON.stringify(input.hostSecretRefs),
      input.approvedById,
      input.approvedByRole,
      input.now,
    ],
  );
  return (rows[0] as { version: number }).version;
}

export async function listProductGroupsWithMembers(
  db: Db,
  tenantId: string,
): Promise<StoredProductGroupWithMembers[]> {
  const { rows: groups } = await db.query<{
    id: string;
    groupKey: string;
    scope: ProductGroupScope;
    title: string;
  }>(
    `select id, group_key as "groupKey", scope, title
     from product_review_group
     where tenant_id = $1
     order by group_key`,
    [tenantId],
  );
  if (groups.length === 0) return [];
  const { rows: members } = await db.query<{
    groupId: string;
    productId: string;
    role: ProductGroupMemberRole;
  }>(
    `select group_id as "groupId", product_id as "productId", role
     from product_review_group_member
     where tenant_id = $1
     order by product_id`,
    [tenantId],
  );
  const byGroup = new Map<string, ProductReviewGroupMemberConfigV1[]>();
  for (const m of members) {
    const list = byGroup.get(m.groupId) ?? [];
    list.push({ product_id: m.productId, role: m.role });
    byGroup.set(m.groupId, list);
  }
  return groups.map((g) => ({
    ...g,
    members: byGroup.get(g.id) ?? [],
  }));
}

export async function syncProductGroupConfig(
  db: Db,
  tenantId: string,
  group: ProductReviewGroupConfigV1,
  now: Date,
): Promise<void> {
  const { rows } = await db.query<{ id: string }>(
    `insert into product_review_group (tenant_id, group_key, scope, title, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $5)
     on conflict (tenant_id, group_key) do update set
       scope = excluded.scope, title = excluded.title, updated_at = excluded.updated_at
     returning id`,
    [tenantId, group.group_key, group.scope, group.title, now],
  );
  const groupId = rows[0]!.id;
  if (group.members.length === 0) {
    await db.query(
      `delete from product_review_group_member where tenant_id = $1 and group_id = $2`,
      [tenantId, groupId],
    );
    return;
  }
  const productIds = group.members.map((m) => m.product_id);
  const roles = group.members.map((m) => m.role);
  await db.query(
    `delete from product_review_group_member
     where tenant_id = $1 and group_id = $2 and not (product_id = any($3::text[]))`,
    [tenantId, groupId, productIds],
  );
  await db.query(
    `insert into product_review_group_member (tenant_id, group_id, product_id, role, created_at)
     select $1, $2, m.product_id, m.role, $5
     from unnest($3::text[], $4::text[]) as m (product_id, role)
     on conflict (tenant_id, group_id, product_id) do update set role = excluded.role`,
    [tenantId, groupId, productIds, roles, now],
  );
}

export async function deleteProductGroupByKey(
  db: Db,
  tenantId: string,
  groupKey: string,
): Promise<void> {
  await db.query(`delete from product_review_group where tenant_id = $1 and group_key = $2`, [
    tenantId,
    groupKey,
  ]);
}

export async function listOutboundWebhooksForConfig(
  db: Db,
  tenantId: string,
): Promise<StoredOutboundWebhookRow[]> {
  const { rows } = await db.query<StoredOutboundWebhookRow>(
    `select id, config_key as "configKey", url, topics, enabled,
       signing_secret_ref as "signingSecretRef"
     from outbound_webhook_endpoint
     where tenant_id = $1
     order by coalesce(config_key, ''), created_at, id`,
    [tenantId],
  );
  return rows;
}

export async function insertOutboundWebhookForConfig(
  db: Db,
  tenantId: string,
  input: {
    readonly configKey: string;
    readonly url: string;
    readonly topics: readonly OutboundWebhookTopic[];
    readonly enabled: boolean;
    readonly signingSecretRef: string;
    readonly secretCiphertext: string;
    readonly secretKeyId: string;
  },
  now: Date,
): Promise<void> {
  await db.query(
    `insert into outbound_webhook_endpoint
       (tenant_id, config_key, url, topics, signing_secret_enc, signing_secret_key_id,
        signing_secret_ref, enabled, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
    [
      tenantId,
      input.configKey,
      input.url,
      input.topics,
      input.secretCiphertext,
      input.secretKeyId,
      input.signingSecretRef,
      input.enabled,
      now,
    ],
  );
}

export async function updateOutboundWebhookForConfig(
  db: Db,
  tenantId: string,
  id: string,
  input: {
    readonly configKey: string;
    readonly url: string;
    readonly topics: readonly OutboundWebhookTopic[];
    readonly enabled: boolean;
    readonly signingSecretRef: string;
    readonly secretReplacement?: { readonly ciphertext: string; readonly keyId: string };
  },
  now: Date,
): Promise<boolean> {
  if (input.secretReplacement) {
    const result = await db.query(
      `update outbound_webhook_endpoint
       set config_key = $3, url = $4, topics = $5, enabled = $6, signing_secret_ref = $7,
           signing_secret_enc = $8, signing_secret_key_id = $9, updated_at = $10
       where tenant_id = $1 and id = $2`,
      [
        tenantId,
        id,
        input.configKey,
        input.url,
        input.topics,
        input.enabled,
        input.signingSecretRef,
        input.secretReplacement.ciphertext,
        input.secretReplacement.keyId,
        now,
      ],
    );
    return result.rowCount === 1;
  } else {
    const result = await db.query(
      `update outbound_webhook_endpoint
       set config_key = $3, url = $4, topics = $5, enabled = $6, signing_secret_ref = $7,
           updated_at = $8
       where tenant_id = $1 and id = $2`,
      [
        tenantId,
        id,
        input.configKey,
        input.url,
        input.topics,
        input.enabled,
        input.signingSecretRef,
        now,
      ],
    );
    return result.rowCount === 1;
  }
}

export async function listRetailSyndicationTargetsForConfig(
  db: Db,
  tenantId: string,
): Promise<StoredRetailSyndicationTargetRow[]> {
  const { rows } = await db.query<StoredRetailSyndicationTargetRow>(
    `select id, partner, channel, transport, endpoint_url as "endpointUrl",
       partner_account_id as "partnerAccountId", auth_header_name as "authHeaderName",
       credential_ciphertext is not null as "hasCredential",
       credential_secret_ref as "credentialSecretRef", enabled
     from retail_syndication_target
     where tenant_id = $1
     order by partner`,
    [tenantId],
  );
  return rows;
}

export async function upsertRetailSyndicationTargetForConfig(
  db: Db,
  tenantId: string,
  input: {
    readonly id: string;
    readonly partner: RetailSyndicationPartner;
    readonly channel: SyndicationChannel;
    readonly transport: SyndicationTransport;
    readonly endpointUrl: string;
    readonly partnerAccountId: string | null;
    readonly authHeaderName: string;
    readonly credentialSecretRef: string | null;
    readonly enabled: boolean;
    readonly credentialAction:
      | { readonly kind: "keep" }
      | { readonly kind: "clear" }
      | {
          readonly kind: "replace";
          readonly keyId: string;
          readonly ciphertext: Buffer;
          readonly iv: Buffer;
          readonly tag: Buffer;
        };
  },
  now: Date,
): Promise<boolean> {
  const keep = input.credentialAction.kind === "keep";
  const sealed = input.credentialAction.kind === "replace" ? input.credentialAction : null;
  const result = await db.query(
    `insert into retail_syndication_target
       (id, tenant_id, partner, channel, transport, endpoint_url, partner_account_id,
        auth_header_name, key_id, credential_ciphertext, credential_iv, credential_tag,
        credential_secret_ref, enabled, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)
     on conflict (tenant_id, partner) do update set
       channel = excluded.channel,
       transport = excluded.transport,
       endpoint_url = excluded.endpoint_url,
       partner_account_id = excluded.partner_account_id,
       auth_header_name = excluded.auth_header_name,
       key_id = case when $16 then retail_syndication_target.key_id else excluded.key_id end,
       credential_ciphertext = case when $16
         then retail_syndication_target.credential_ciphertext else excluded.credential_ciphertext end,
       credential_iv = case when $16
         then retail_syndication_target.credential_iv else excluded.credential_iv end,
       credential_tag = case when $16
         then retail_syndication_target.credential_tag else excluded.credential_tag end,
       credential_secret_ref = excluded.credential_secret_ref,
       enabled = excluded.enabled,
       updated_at = greatest(excluded.updated_at,
         retail_syndication_target.updated_at + interval '1 millisecond')
     where retail_syndication_target.transport <> 'sftp_direct'`,
    [
      input.id,
      tenantId,
      input.partner,
      input.channel,
      input.transport,
      input.endpointUrl,
      input.partnerAccountId,
      input.authHeaderName,
      sealed?.keyId ?? null,
      sealed?.ciphertext ?? null,
      sealed?.iv ?? null,
      sealed?.tag ?? null,
      input.credentialSecretRef,
      input.enabled,
      now,
      keep,
    ],
  );
  // False when the partner already has an `sftp_direct` target: config never overwrites one.
  return result.rowCount === 1;
}

export async function countOpenRemovalDeliveriesForPartner(
  db: Db,
  tenantId: string,
  partner: RetailSyndicationPartner,
): Promise<number> {
  const { rows } = await db.query<{ open: number }>(
    `select count(*)::int as open
     from retail_syndication_delivery d
     join retail_syndication_target t
       on t.tenant_id = d.tenant_id and t.id = d.target_id
     where d.tenant_id = $1
       and t.partner = $2
       and d.delivery_kind = 'removal'
       and d.status <> 'delivered'`,
    [tenantId, partner],
  );
  return rows[0]?.open ?? 0;
}

export async function deleteRetailSyndicationTargetByPartner(
  db: Db,
  tenantId: string,
  partner: RetailSyndicationPartner,
): Promise<void> {
  await db.query(`delete from retail_syndication_target where tenant_id = $1 and partner = $2`, [
    tenantId,
    partner,
  ]);
}

export async function findConfigApplyReceipt(
  db: Db,
  tenantId: string,
  idempotencyKeySha256: string,
): Promise<StoredConfigApplyReceipt | null> {
  const { rows } = await db.query<StoredConfigApplyReceipt>(
    `select request_fingerprint_sha256 as "requestFingerprintSha256",
       plan_hash as "planHash",
       before_revision as "beforeRevision",
       after_revision as "afterRevision",
       after_content_sha256 as "afterContentSha256",
       receipt_json as "receiptJson",
       created_at as "createdAt"
     from config_apply_receipt
     where tenant_id = $1 and idempotency_key_sha256 = $2`,
    [tenantId, idempotencyKeySha256],
  );
  return rows[0] ?? null;
}

export async function insertConfigApplyReceipt(
  db: Db,
  input: {
    readonly tenantId: string;
    readonly idempotencyKeySha256: string;
    readonly requestFingerprintSha256: string;
    readonly planHash: string;
    readonly beforeRevision: string;
    readonly afterRevision: string;
    readonly afterContentSha256: string;
    readonly actorId: string;
    readonly actorRole: string;
    readonly receiptJson: Record<string, unknown>;
    readonly now: Date;
  },
): Promise<void> {
  await db.query(
    `insert into config_apply_receipt
       (tenant_id, idempotency_key_sha256, request_fingerprint_sha256, plan_hash,
        before_revision, after_revision, after_content_sha256, actor_id, actor_role,
        receipt_json, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
    [
      input.tenantId,
      input.idempotencyKeySha256,
      input.requestFingerprintSha256,
      input.planHash,
      input.beforeRevision,
      input.afterRevision,
      input.afterContentSha256,
      input.actorId,
      input.actorRole,
      JSON.stringify(input.receiptJson),
      input.now,
    ],
  );
}
