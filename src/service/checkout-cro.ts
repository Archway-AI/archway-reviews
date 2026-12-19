import type pg from "pg";
import { allowsCapability, type TenantEntitlements } from "../domain/billing.ts";
import {
  assignExperimentVariant,
  buildCheckoutBlockViewedEvent,
  buildCheckoutExperimentConvertedEvent,
  parseCheckoutBlockRenderRequest,
  renderCheckoutBlockSpec,
  type CanonicalCroEvent,
  type CheckoutBlockExperimentMeta,
  type CheckoutBlockRenderRequest,
  type QuoteCandidate,
  type RenderedCheckoutBlock,
  type StoreSummarySnapshot,
} from "../domain/checkout-cro.ts";
import type { ExperimentLiftReport } from "../domain/cro-stats.ts";
import type { Clock } from "../domain/deadline.ts";
import { ReviewError } from "../domain/errors.ts";
import {
  defaultTsExperimentKernel,
  type CheckoutExperimentKernel,
} from "../domain/experiment-kernel.ts";
import type {
  CheckoutCroExperimentConfig,
  CheckoutCroBlockSpec,
} from "../domain/reviews-profile.ts";
import { isUuid } from "../domain/uuid.ts";
import {
  assignCheckoutVariant,
  findTopPublishedQuote,
  quoteKey,
  readCheckoutAssignment,
  readCheckoutCroBundle,
  readExperimentAggregates,
  readShopifyCheckoutCroBundle,
  recordCheckoutOrderAttribution,
  refreshDailyRollupsSql,
  refreshStoreRatingSummary,
  resolveInstalledShopifyTenant,
  type CheckoutCroBundle,
} from "../store/checkout-cro.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import type { ReviewCore } from "./review-core.ts";

export interface OrderAttributionInput {
  readonly orderId: string;
  readonly cartToken?: string | null;
  readonly alternateCartTokens?: readonly (string | null | undefined)[];
  readonly totalCents: number;
  readonly currencyCode: string;
  readonly checkoutExperiments: Readonly<Record<string, string>>;
}

export interface RenderBlocksResponse {
  readonly blocks: readonly RenderedCheckoutBlock[];
  readonly meta: {
    readonly slot: CheckoutBlockRenderRequest["slot"];
    readonly renderMs: number;
    readonly experiment?: CheckoutBlockExperimentMeta;
  };
}

export interface CheckoutCroServiceDeps {
  /**
   * The deterministic bucketing kernel. A render calls it only for a cart with no valid stored
   * variant, and before `assign_checkout_cro_variant` takes the cart's lock. Concurrent cold first
   * renders of one cart may therefore each call it. The stored variant and the exposure event
   * are still written once. A warm render never calls it.
   */
  readonly kernel?: CheckoutExperimentKernel;
  readonly pool: pg.Pool;
  readonly clock: Clock;
  readonly core: Pick<ReviewCore, "exportProfile">;
  /** Resolves the per-tenant secret used for sticky HMAC bucketing. */
  readonly tenantSecret: (tenantId: string) => string;
  /** Optional sink forwarding canonical `archway.event.v1` events to `archway-pixel` / `archway-attribution`. */
  readonly onEvent?: (event: CanonicalCroEvent) => void | Promise<void>;
  /** Optional pre-transaction entitlements lookup for callers managing their own connection. */
  readonly getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  /**
   * Optional transaction-scoped entitlements lookup. With it every render opens a transaction,
   * runs the lookup first, and reads the profile and the cart in that transaction. A lookup that
   * waits on a lock therefore renders from what was committed while it waited.
   */
  readonly getEntitlementsInTx?: (db: Db, tenantId: string) => Promise<TenantEntitlements>;
  /**
   * Optional plan check on the subscription row that the render's own read returns, so a warm
   * render stays one statement. Null is a tenant with no subscription row.
   */
  readonly entitlementsForSubscription?: (
    subscription: CheckoutCroBundle["subscription"],
  ) => TenantEntitlements;
}

export interface CheckoutCroService {
  renderBlocks(tenantId: string, rawRequest: unknown): Promise<RenderBlocksResponse>;
  /**
   * Renders for a Shopify shop domain. The installed-tenant lookup shares the render's one read,
   * or runs first when `getEntitlementsInTx` is set. Null when the shop is not installed, also
   * when it stopped being installed while the render waited.
   */
  renderShopifyBlocks(
    shopDomain: string,
    request: CheckoutBlockRenderRequest,
  ): Promise<RenderBlocksResponse | null>;
  recordOrderAttribution(
    tenantId: string,
    input: OrderAttributionInput,
  ): Promise<{ recorded: number }>;
  refreshDailyRollups(
    tenantId: string,
    options?: { fullBackfill?: boolean },
  ): Promise<{ upsertedRows: number }>;
  experimentLiftReport(tenantId: string, experimentId: string): Promise<ExperimentLiftReport>;
  listExperiments(tenantId: string): Promise<readonly CheckoutCroExperimentConfig[]>;
  refreshStoreSummary(tenantId: string): Promise<void>;
}

function cartProductIdsOf(req: CheckoutBlockRenderRequest): string[] {
  return [
    ...new Set(
      req.cartLines.flatMap((line) => {
        const numericId = /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(line.productId)?.[1];
        return numericId === undefined ? [line.productId] : [line.productId, numericId];
      }),
    ),
  ];
}

function noBlocks(req: CheckoutBlockRenderRequest): RenderBlocksResponse {
  return { blocks: [], meta: { slot: req.slot, renderMs: 0 } };
}

export function createCheckoutCroService(deps: CheckoutCroServiceDeps): CheckoutCroService {
  const {
    pool,
    clock,
    tenantSecret,
    onEvent,
    getEntitlements,
    getEntitlementsInTx,
    entitlementsForSubscription,
    kernel = defaultTsExperimentKernel,
  } = deps;
  if (
    [getEntitlements, getEntitlementsInTx, entitlementsForSubscription].filter(Boolean).length > 1
  ) {
    throw new Error("checkout_cro_entitlements_hook_conflict");
  }

  type RenderOutcome = {
    readonly blocks: RenderedCheckoutBlock[];
    readonly activeExperimentMeta: CheckoutBlockExperimentMeta | undefined;
    readonly newExposure: boolean;
  };
  /** `installation_inactive`: the tenant was uninstalled, redacted or reinstalled after the read. */
  type Composed = RenderOutcome | "installation_inactive";

  /**
   * Builds the blocks for one render from `bundle`. `shopDomain` is the Shopify shop the render
   * is for, or null for a render by tenant id. With `db` null it opens no transaction, and
   * resolves to undefined when the render needs one: a store summary not computed yet, or a
   * quote the bundle does not hold.
   */
  function compose(
    tenantId: string,
    shopDomain: string | null,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
    db: Db,
  ): Promise<Composed>;
  function compose(
    tenantId: string,
    shopDomain: string | null,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
    db: null,
  ): Promise<Composed | undefined>;
  async function compose(
    tenantId: string,
    shopDomain: string | null,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
    db: Db | null,
  ): Promise<Composed | undefined> {
    if (!bundle.profile) throw new ReviewError("not_found");
    const { checkoutCro } = bundle.profile;

    // Running experiment for this slot wins; concluded experiment serves winner; else static blocks.
    const runningExp = checkoutCro.experiments.find(
      (e) => e.slot === req.slot && e.status === "running",
    );
    const concludedExp = !runningExp
      ? checkoutCro.experiments.find(
          (e) => e.slot === req.slot && e.status === "concluded" && e.winnerVariantKey !== null,
        )
      : undefined;

    let activeExperimentMeta: CheckoutBlockExperimentMeta | undefined;
    let selectedSpecs: Array<{
      readonly id: string;
      readonly order: number;
      readonly block: CheckoutCroBlockSpec;
    }> = [];
    let newExposure = false;

    if (runningExp) {
      // Warm path: the bundle already holds the cart's valid sticky variant.
      const warmKey = bundle.assignments[runningExp.experimentId];
      let variant =
        warmKey !== undefined
          ? runningExp.variants.find((v) => v.variantKey === warmKey)
          : undefined;
      if (!variant) {
        // Cold or stale-variant path. One write is one statement. A render that may also write
        // the store summary, or read a quote the bundle lacks, does all of it in a transaction.
        const selfContained =
          bundle.summary !== null &&
          runningExp.variants.every((v) =>
            v.blocks.every(
              (b) => b.block.type !== "quote_card" || bundle.quotes.has(quoteKey(b.block)),
            ),
          );
        if (!db && !selfContained) return undefined;
        const assigned = await assignCheckoutVariant(db ?? pool, {
          tenantId,
          experimentId: runningExp.experimentId,
          cartToken: req.cartToken,
          candidateVariantKey:
            assignExperimentVariant(
              tenantSecret(tenantId),
              tenantId,
              runningExp.experimentId,
              req.cartToken,
              runningExp.variants,
              kernel,
            ) || null,
          validVariantKeys: runningExp.variants.map((v) => v.variantKey),
          slot: req.slot,
          currencyCode: req.currencyCode,
          subtotalCents: req.subtotal,
          exposedAt: now,
          expectedLifecycleGeneration: bundle.lifecycleGeneration,
          shopDomain,
        });
        if (!assigned.installationActive) return "installation_inactive";
        variant = runningExp.variants.find((v) => v.variantKey === assigned.variantKey);
        newExposure = assigned.newlyExposed;
      }
      if (variant) {
        activeExperimentMeta = {
          experimentId: runningExp.experimentId,
          variantKey: variant.variantKey,
          sourceApp: "archway-reviews",
        };
        selectedSpecs = [...variant.blocks];
      }
    } else if (concludedExp) {
      const winner = concludedExp.variants.find(
        (v) => v.variantKey === concludedExp.winnerVariantKey,
      );
      if (winner) selectedSpecs = [...winner.blocks];
    } else {
      selectedSpecs = checkoutCro.blocks
        .filter((b) => b.slot === req.slot && b.enabled)
        .map((b) => ({ id: b.id, order: b.order, block: b.block }));
    }

    let summary: StoreSummarySnapshot = {
      publishedCount: 0,
      verifiedCount: 0,
      averageRating: null,
      verifiedAverageRating: null,
    };
    if (selectedSpecs.some((s) => s.block.type === "rating_banner")) {
      if (bundle.summary) summary = bundle.summary;
      else if (!db) return undefined;
      else summary = await refreshStoreRatingSummary(db, tenantId, now);
    }

    const quotesByBlockId = new Map<string, QuoteCandidate | null>();
    for (const entry of selectedSpecs) {
      if (entry.block.type !== "quote_card") continue;
      const key = quoteKey(entry.block);
      if (bundle.quotes.has(key)) {
        quotesByBlockId.set(entry.id, bundle.quotes.get(key) ?? null);
      } else if (!db) {
        return undefined;
      } else {
        quotesByBlockId.set(
          entry.id,
          await findTopPublishedQuote(db, {
            tenantId,
            cartProductIds: cartProductIdsOf(req),
            matchMode: entry.block.matchMode,
            verifiedOnly: entry.block.verifiedOnly,
            minRating: entry.block.minRating,
          }),
        );
      }
    }

    const blocks: RenderedCheckoutBlock[] = [];
    for (const entry of selectedSpecs) {
      const rendered = renderCheckoutBlockSpec({
        id: entry.id,
        slot: req.slot,
        order: entry.order,
        spec: entry.block,
        summary,
        quote: quotesByBlockId.get(entry.id) ?? null,
        ...(activeExperimentMeta ? { experiment: activeExperimentMeta } : {}),
      });
      if (rendered) blocks.push(rendered);
    }

    return { blocks, activeExperimentMeta, newExposure };
  }

  async function respond(
    tenantId: string,
    req: CheckoutBlockRenderRequest,
    outcome: RenderOutcome | null,
    started: number,
    now: Date,
  ): Promise<RenderBlocksResponse> {
    if (!outcome) return noBlocks(req);

    const renderMs = Math.round((performance.now() - started) * 100) / 100;
    if (
      onEvent &&
      outcome.blocks.length > 0 &&
      (!outcome.activeExperimentMeta || outcome.newExposure)
    ) {
      await onEvent(
        buildCheckoutBlockViewedEvent({
          tenantId,
          slot: req.slot,
          cartToken: req.cartToken,
          blockIds: outcome.blocks.map((b) => b.id),
          currencyCode: req.currencyCode,
          subtotalCents: Math.round(req.subtotal),
          ...(outcome.activeExperimentMeta ? { experiment: outcome.activeExperimentMeta } : {}),
          occurredAt: now,
        }),
      );
    }

    return {
      blocks: outcome.blocks,
      meta: {
        slot: req.slot,
        renderMs,
        ...(outcome.activeExperimentMeta ? { experiment: outcome.activeExperimentMeta } : {}),
      },
    };
  }

  /**
   * The lock-free render: no transaction unless the bundle lacks something the render needs.
   * Null when the installation stopped being active after `bundle` was read. Nothing from the
   * bundle is then rendered and no event is emitted.
   */
  async function renderFromBundle(
    tenantId: string,
    shopDomain: string | null,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    started: number,
    now: Date,
  ): Promise<RenderBlocksResponse | null> {
    if (
      entitlementsForSubscription &&
      !allowsCapability(entitlementsForSubscription(bundle.subscription), "checkoutCro")
    ) {
      return respond(tenantId, req, null, started, now);
    }
    const outcome =
      (await compose(tenantId, shopDomain, req, bundle, now, null)) ??
      (await withTenantTransaction(pool, tenantId, (db) =>
        compose(tenantId, shopDomain, req, bundle, now, db),
      ));
    if (outcome === "installation_inactive") return null;
    return respond(tenantId, req, outcome, started, now);
  }

  /**
   * The `getEntitlementsInTx` render: the lookup, the read and the writes share one transaction.
   * The lookup may wait on a lock, and the caller resolved `shopDomain` to `tenantId` before
   * that wait. So the shop is resolved again after it. Null when the shop is no longer installed
   * for `tenantId`, or when the installation stopped being active later in the render.
   */
  async function renderInTransaction(
    entitlementsInTx: NonNullable<CheckoutCroServiceDeps["getEntitlementsInTx"]>,
    tenantId: string,
    shopDomain: string | null,
    req: CheckoutBlockRenderRequest,
    started: number,
    now: Date,
  ): Promise<RenderBlocksResponse | null> {
    const outcome = await withTenantTransaction(pool, tenantId, async (db) => {
      const entitlements = await entitlementsInTx(db, tenantId);
      if (
        shopDomain !== null &&
        (await resolveInstalledShopifyTenant(db, shopDomain)) !== tenantId
      ) {
        return "installation_inactive";
      }
      if (!allowsCapability(entitlements, "checkoutCro")) return null;
      const bundle = await readCheckoutCroBundle(
        db,
        tenantId,
        req.cartToken,
        cartProductIdsOf(req),
      );
      return compose(tenantId, shopDomain, req, bundle, now, db);
    });
    if (outcome === "installation_inactive") return null;
    return respond(tenantId, req, outcome, started, now);
  }

  return {
    async renderBlocks(tenantId, rawRequest) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const req = parseCheckoutBlockRenderRequest(rawRequest);
      const started = performance.now();
      const now = clock.now();
      if (getEntitlementsInTx) {
        return (
          (await renderInTransaction(getEntitlementsInTx, tenantId, null, req, started, now)) ??
          noBlocks(req)
        );
      }
      if (getEntitlements && !allowsCapability(await getEntitlements(tenantId), "checkoutCro")) {
        return noBlocks(req);
      }
      const bundle = await readCheckoutCroBundle(
        pool,
        tenantId,
        req.cartToken,
        cartProductIdsOf(req),
      );
      return (await renderFromBundle(tenantId, null, req, bundle, started, now)) ?? noBlocks(req);
    },

    async renderShopifyBlocks(shopDomain, req) {
      const started = performance.now();
      const now = clock.now();
      if (getEntitlementsInTx) {
        const tenantId = await resolveInstalledShopifyTenant(pool, shopDomain);
        if (!tenantId) return null;
        return renderInTransaction(getEntitlementsInTx, tenantId, shopDomain, req, started, now);
      }
      const bundle = await readShopifyCheckoutCroBundle(
        pool,
        shopDomain,
        req.cartToken,
        cartProductIdsOf(req),
      );
      if (!bundle) return null;
      if (
        getEntitlements &&
        !allowsCapability(await getEntitlements(bundle.tenantId), "checkoutCro")
      ) {
        return noBlocks(req);
      }
      return renderFromBundle(bundle.tenantId, shopDomain, req, bundle, started, now);
    },

    async recordOrderAttribution(tenantId, input) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const now = clock.now();
      const candidateTokens = Array.from(
        new Set(
          [input.cartToken, ...(input.alternateCartTokens ?? [])]
            .map((token) => token?.trim() ?? "")
            .filter((token) => token.length > 0),
        ),
      );
      if (!candidateTokens.length) return { recorded: 0 };
      const experiments = Object.keys(input.checkoutExperiments).filter((id) => id.trim());
      if (!experiments.length) return { recorded: 0 };

      const newlyRecorded = await withTenantTransaction(pool, tenantId, async (db) => {
        const added: Array<[string, string, string]> = [];
        for (const experimentId of experiments) {
          let matchedToken: string | null = null;
          let variantKey: string | null = null;
          for (const token of candidateTokens) {
            const assigned = await readCheckoutAssignment(db, tenantId, experimentId, token);
            if (assigned) {
              matchedToken = token;
              variantKey = assigned;
              break;
            }
          }
          if (!variantKey || !matchedToken) continue;
          const inserted = await recordCheckoutOrderAttribution(db, {
            tenantId,
            experimentId,
            orderId: input.orderId,
            variantKey,
            cartToken: matchedToken,
            currencyCode: input.currencyCode,
            orderTotalCents: input.totalCents,
            attributedAt: now,
          });
          if (inserted) added.push([experimentId, variantKey, matchedToken]);
        }
        return added;
      });

      if (onEvent) {
        for (const [experimentId, variantKey, matchedToken] of newlyRecorded) {
          await onEvent(
            buildCheckoutExperimentConvertedEvent({
              tenantId,
              experimentId,
              variantKey,
              orderId: input.orderId,
              cartToken: matchedToken,
              currencyCode: input.currencyCode,
              orderTotalCents: Math.round(input.totalCents),
              occurredAt: now,
            }),
          );
        }
      }

      return { recorded: newlyRecorded.length };
    },

    async refreshDailyRollups(tenantId, options) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const upsertedRows = await withTenantTransaction(pool, tenantId, (db) =>
        refreshDailyRollupsSql(db, tenantId, clock.now(), options),
      );
      return { upsertedRows };
    },

    async experimentLiftReport(tenantId, experimentId) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const { aggregates, controlVariantKey } = await withTenantTransaction(
        pool,
        tenantId,
        async (db) => {
          const rev = await activeProfileRevision(db, tenantId);
          const variants =
            rev?.profile.checkoutCro.experiments.find((e) => e.experimentId === experimentId)
              ?.variants ?? [];
          const control =
            variants.find((v) => v.isHoldout) ??
            variants.find((v) => v.blocks.some((b) => b.block.type === "control_holdout")) ??
            variants.find((v) => v.variantKey.toLowerCase().includes("control"));
          return {
            aggregates: await readExperimentAggregates(db, tenantId, experimentId),
            controlVariantKey: control?.variantKey ?? null,
          };
        },
      );
      return kernel.computeLift(experimentId, controlVariantKey, aggregates);
    },

    async listExperiments(tenantId) {
      const exported = await deps.core.exportProfile(tenantId);
      return exported.profile.checkoutCro.experiments;
    },

    async refreshStoreSummary(tenantId) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      await withTenantTransaction(pool, tenantId, async (db) => {
        await refreshStoreRatingSummary(db, tenantId, clock.now());
      });
    },
  };
}
