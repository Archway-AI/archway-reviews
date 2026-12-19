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
  type RenderedCheckoutBlock,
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
  findTopPublishedQuote,
  lockCheckoutAssignment,
  readExperimentAggregates,
  readCheckoutAssignment,
  readRenderContext,
  recordCheckoutExposure,
  recordCheckoutOrderAttribution,
  refreshDailyRollupsSql,
  refreshStoreRatingSummary,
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
  /** Optional transaction-scoped entitlements lookup sharing the render transaction's client. */
  readonly getEntitlementsInTx?: (db: Db, tenantId: string) => Promise<TenantEntitlements>;
}

export interface CheckoutCroService {
  renderBlocks(tenantId: string, rawRequest: unknown): Promise<RenderBlocksResponse>;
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

export function createCheckoutCroService(deps: CheckoutCroServiceDeps): CheckoutCroService {
  const {
    pool,
    clock,
    tenantSecret,
    onEvent,
    getEntitlements,
    getEntitlementsInTx,
    kernel = defaultTsExperimentKernel,
  } = deps;
  if (getEntitlements && getEntitlementsInTx) {
    throw new Error("checkout_cro_entitlements_hook_conflict");
  }

  return {
    async renderBlocks(tenantId, rawRequest) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const req = parseCheckoutBlockRenderRequest(rawRequest);
      const started = performance.now();
      const now = clock.now();
      if (getEntitlements && !allowsCapability(await getEntitlements(tenantId), "checkoutCro")) {
        return { blocks: [], meta: { slot: req.slot, renderMs: 0 } };
      }

      const outcome = await withTenantTransaction(pool, tenantId, async (db) => {
        if (
          getEntitlementsInTx &&
          !allowsCapability(await getEntitlementsInTx(db, tenantId), "checkoutCro")
        ) {
          return null;
        }
        const snapshot = await readRenderContext(db, tenantId, req.cartToken);
        if (!snapshot) throw new ReviewError("not_found");
        const { checkoutCro } = snapshot.profile;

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
          // Warm fast path: cart already holds a valid sticky variant from `readRenderContext`.
          // Zero locks, zero writes, zero WAL flush, and no redundant bucketing calls.
          const warmKey = snapshot.assignments[runningExp.experimentId];
          let variant =
            warmKey !== undefined
              ? runningExp.variants.find((v) => v.variantKey === warmKey)
              : undefined;
          if (!variant) {
            // Cold or stale-variant path: serialize first assignment per (tenant, experiment, cart).
            await lockCheckoutAssignment(db, tenantId, runningExp.experimentId, req.cartToken);
            const assignedKey = await readCheckoutAssignment(
              db,
              tenantId,
              runningExp.experimentId,
              req.cartToken,
            );
            variant =
              assignedKey !== null
                ? runningExp.variants.find((v) => v.variantKey === assignedKey)
                : undefined;
            if (!variant) {
              const candidateKey = assignExperimentVariant(
                tenantSecret(tenantId),
                tenantId,
                runningExp.experimentId,
                req.cartToken,
                runningExp.variants,
                kernel,
              );
              if (candidateKey) {
                variant = runningExp.variants.find((v) => v.variantKey === candidateKey);
                if (variant) {
                  newExposure = await recordCheckoutExposure(db, {
                    tenantId,
                    experimentId: runningExp.experimentId,
                    cartToken: req.cartToken,
                    variantKey: variant.variantKey,
                    slot: req.slot,
                    currencyCode: req.currencyCode,
                    subtotalCents: req.subtotal,
                    exposedAt: now,
                  });
                }
              }
            }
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

        const needsSummary = selectedSpecs.some((s) => s.block.type === "rating_banner");
        const quoteSpecs = selectedSpecs.filter((s) => s.block.type === "quote_card");
        const summary = needsSummary
          ? (snapshot.summary ?? (await refreshStoreRatingSummary(db, tenantId, now)))
          : {
              publishedCount: 0,
              verifiedCount: 0,
              averageRating: null,
              verifiedAverageRating: null,
            };

        const cartProductIds = [
          ...new Set(
            req.cartLines.flatMap((l) => {
              const m = /^gid:\/\/shopify\/Product\/([1-9]\d*)$/.exec(l.productId);
              return m ? [l.productId, m[1]!] : [l.productId];
            }),
          ),
        ];
        const quotesByBlockId = new Map<
          string,
          Awaited<ReturnType<typeof findTopPublishedQuote>>
        >();
        for (const entry of quoteSpecs) {
          if (entry.block.type !== "quote_card") continue;
          const q = await findTopPublishedQuote(db, {
            tenantId,
            cartProductIds,
            matchMode: entry.block.matchMode,
            verifiedOnly: entry.block.verifiedOnly,
            minRating: entry.block.minRating,
          });
          quotesByBlockId.set(entry.id, q);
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
      });

      if (!outcome) return { blocks: [], meta: { slot: req.slot, renderMs: 0 } };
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
