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
import { isCheckoutExperimentSlot } from "../domain/checkout-cro-spec.ts";
import { checkoutLiftReport, type CheckoutLiftReport } from "../domain/cro-stats.ts";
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
import { canonicalUuid, isUuid } from "../domain/uuid.ts";
import {
  assignCheckoutVariant,
  beginCheckoutWrite,
  findTopPublishedQuote,
  lockStoreRatingSummary,
  quoteKey,
  readCheckoutAssignments,
  readCheckoutCroBundle,
  readExperimentAggregates,
  readShopifyCheckoutCroBundle,
  recordCheckoutOrderAttributions,
  refreshDailyRollupsSql,
  refreshStoreRatingSummary,
  resolveInstalledShopifyTenant,
  resolveInstalledShopifyTenantWithGeneration,
  type CheckoutCroBundle,
} from "../store/checkout-cro.ts";
import { withTenantTransaction, type Db } from "../store/db.ts";
import { activeProfileRevision } from "../store/profiles.ts";
import {
  lockTenantLifecycle,
  lockTenantStateWithGeneration,
  readTenantStateWithGeneration,
} from "../store/tenants.ts";
import type { ReviewCore } from "./review-core.ts";

export interface OrderAttributionInput {
  readonly orderId: string;
  readonly cartToken?: string | null;
  readonly alternateCartTokens?: readonly (string | null | undefined)[];
  readonly totalCents: number;
  /** The order subtotal before shipping and tax, in the currency's minor units, when known. */
  readonly subtotalMinor?: number | null;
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
  /** Optional in-transaction hook for each newly recorded checkout experiment conversion. */
  readonly onExperimentConvertedInTx?: (db: Db, event: CanonicalCroEvent) => Promise<void>;
  /**
   * Optional entitlements lookup for callers managing their own connection. The render reads the
   * profile and the cart after the lookup resolves, and renders nothing when the tenant was
   * uninstalled, redacted or reinstalled while the lookup ran.
   */
  readonly getEntitlements?: (tenantId: string) => Promise<TenantEntitlements>;
  /**
   * Optional transaction-scoped entitlements lookup. With it every render opens a transaction,
   * runs the lookup first, and reads the profile and the cart in that transaction. A lookup that
   * waits on a lock therefore renders from what was committed while it waited, and renders
   * nothing when the tenant was uninstalled, redacted or reinstalled since the render began.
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
   * or runs first when `getEntitlements` or `getEntitlementsInTx` is set. Null when the shop is
   * not installed, also when it was uninstalled, redacted or reinstalled while the render waited.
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
  experimentLiftReport(tenantId: string, experimentId: string): Promise<CheckoutLiftReport>;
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
    onExperimentConvertedInTx,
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
  /** One installation of a tenant: it ends at an uninstall, a redaction or a reinstall. */
  type Installation = Pick<CheckoutCroBundle, "tenantId" | "lifecycleGeneration">;
  type RenderSubject = { readonly tenantId: string } | { readonly shopDomain: string };

  function readBundle(
    db: Pick<Db, "query">,
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
  ): Promise<CheckoutCroBundle | null> {
    return "shopDomain" in subject
      ? readShopifyCheckoutCroBundle(db, subject.shopDomain, req.cartToken, cartProductIdsOf(req))
      : readCheckoutCroBundle(db, subject.tenantId, req.cartToken, cartProductIdsOf(req));
  }

  function belongsTo(
    bundle: CheckoutCroBundle | null,
    installation: Installation,
  ): bundle is CheckoutCroBundle {
    return (
      bundle !== null &&
      bundle.tenantId === installation.tenantId &&
      bundle.lifecycleGeneration === installation.lifecycleGeneration
    );
  }

  /**
   * Builds the blocks for one render from `bundle`, with its statements on `db`.
   *
   * With `locked` false it takes no lock that outlives a statement, and resolves to undefined
   * when the render needs more than the bundle holds: a store summary not computed yet, or a
   * quote the bundle lacks. With `locked` true the transaction of `db` has held the tenant's
   * lifecycle lock since before `bundle` was read, so a quote read there is not an erased one.
   *
   * A cold cart waits for its turn after `bundle` was read, and one review can be erased or
   * unpublished during that wait while the tenant stays active. The assignment reports that, and
   * the quotes are then read again.
   */
  function compose(
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle & { readonly summary: StoreSummarySnapshot },
    now: Date,
    db: Db,
    locked: true,
  ): Promise<Composed>;
  function compose(
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
    db: Pick<Db, "query">,
    locked: false,
  ): Promise<Composed | undefined>;
  async function compose(
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
    db: Pick<Db, "query">,
    locked: boolean,
  ): Promise<Composed | undefined> {
    if (!bundle.profile) throw new ReviewError("not_found");
    const { tenantId } = bundle;
    const { checkoutCro } = bundle.profile;

    // Running experiment for this slot wins; concluded experiment serves winner; else static blocks.
    // A stored experiment on a slot that is not eligible is never served or assigned.
    const experimentsHere = isCheckoutExperimentSlot(req.slot) ? checkoutCro.experiments : [];
    const runningExp = experimentsHere.find((e) => e.slot === req.slot && e.status === "running");
    const concludedExp = !runningExp
      ? experimentsHere.find(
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
    let quotes = bundle.quotes;

    if (runningExp) {
      // Warm path: the bundle already holds the cart's valid sticky variant.
      const warmKey = bundle.assignments[runningExp.experimentId];
      let variant =
        warmKey !== undefined
          ? runningExp.variants.find((v) => v.variantKey === warmKey)
          : undefined;
      if (!variant) {
        // Cold or stale-variant path. One write is one statement. A render that may also write
        // the store summary, or read a quote the bundle lacks, does all of it under the lock.
        const selfContained =
          bundle.summary !== null &&
          runningExp.variants.every((v) =>
            v.blocks.every(
              (b) => b.block.type !== "quote_card" || bundle.quotes.has(quoteKey(b.block)),
            ),
          );
        if (!locked && !selfContained) return undefined;
        const quoted = new Map<string, number | null>();
        for (const quote of quotes.values()) {
          if (quote) quoted.set(quote.reviewId, quote.publishedRevision ?? null);
        }
        const assigned = await assignCheckoutVariant(db, {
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
          shopDomain: "shopDomain" in subject ? subject.shopDomain : null,
          quoteReviewIds: [...quoted.keys()],
          quoteRevisions: [...quoted.values()],
        });
        if (!assigned.installationActive) return "installation_inactive";
        if (!assigned.quotesCurrent) {
          const fresh = await readBundle(db, subject, req);
          if (!belongsTo(fresh, bundle)) return "installation_inactive";
          quotes = new Map([...quotes.keys()].map((key) => [key, fresh.quotes.get(key) ?? null]));
        }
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
      if (!bundle.summary) return undefined;
      summary = bundle.summary;
    }

    const quotesByBlockId = new Map<string, QuoteCandidate | null>();
    for (const entry of selectedSpecs) {
      if (entry.block.type !== "quote_card") continue;
      const key = quoteKey(entry.block);
      if (quotes.has(key)) {
        quotesByBlockId.set(entry.id, quotes.get(key) ?? null);
      } else if (!locked) {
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

  /**
   * The render that `compose` could not finish without a lock, in the transaction of `db`.
   * `stale` was read before this transaction waited for a connection or a lock, and a tenant can
   * be uninstalled, redacted and reinstalled during such a wait. So nothing of `stale` is
   * rendered. This locks the tenant's lifecycle, requires the installation that `stale` was read
   * from, and renders from a bundle read under that lock.
   *
   * The tenant row lock comes first and the store summary's lock second, the order of every
   * other writer of the summary: publishing, importing and erasing. An uninstall or a redaction
   * that starts during the wait for the summary's lock waits for this render. With the summary's
   * lock first, an uninstall queued behind an importer's tenant row lock would block this
   * render's tenant row lock while the importer waits for the summary's lock: a deadlock.
   *
   * `not_entitled`: the plan stopped allowing checkout blocks since `stale` was read. Only
   * `entitlementsForSubscription` is checked again here. The other hooks answered before `stale`.
   */
  async function composeLocked(
    db: Db,
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
    stale: CheckoutCroBundle,
    now: Date,
  ): Promise<Composed | "not_entitled"> {
    const { tenantId } = stale;
    const tenant = await lockTenantStateWithGeneration(db, tenantId);
    if (tenant?.state !== "active" || tenant.lifecycleGeneration !== stale.lifecycleGeneration) {
      return "installation_inactive";
    }
    if (
      "shopDomain" in subject &&
      (await resolveInstalledShopifyTenant(db, subject.shopDomain)) !== tenantId
    ) {
      return "installation_inactive";
    }
    if (stale.summary === null) await lockStoreRatingSummary(db, tenantId);
    const bundle = await readBundle(db, subject, req);
    if (!belongsTo(bundle, stale)) return "installation_inactive";
    if (
      entitlementsForSubscription &&
      !allowsCapability(entitlementsForSubscription(bundle.subscription), "checkoutCro")
    ) {
      return "not_entitled";
    }
    const summary = bundle.summary ?? (await refreshStoreRatingSummary(db, tenantId, now));
    return compose(subject, req, { ...bundle, summary }, now, db, true);
  }

  async function respond(
    tenantId: string,
    req: CheckoutBlockRenderRequest,
    outcome: RenderOutcome,
    started: number,
    now: Date,
  ): Promise<RenderBlocksResponse> {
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
   * One render. Null when the subject has no active installation: the tenant or the shop is
   * unknown, or it was uninstalled, redacted or reinstalled before the render could finish. Then
   * nothing is rendered or written and no event is emitted.
   *
   * With no lookup hook, or with `entitlementsForSubscription`, a warm render is one statement
   * that takes no row lock. With a lookup hook the installation is read first, the hook runs, and
   * the bundle is read after it, so the render shows nothing that was read before the hook's wait.
   * The installation is checked before the plan: a hook that ran across a reinstall answered for
   * the previous installation.
   */
  async function render(
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
  ): Promise<RenderBlocksResponse | null> {
    const started = performance.now();
    const now = clock.now();
    const finish = (tenantId: string, outcome: Composed | "not_entitled") => {
      if (outcome === "installation_inactive") return null;
      if (outcome === "not_entitled") return noBlocks(req);
      return respond(tenantId, req, outcome, started, now);
    };

    if (getEntitlementsInTx) {
      const installation = await currentInstallation(subject);
      if (!installation) return null;
      const { tenantId } = installation;
      const outcome = await withTenantTransaction(pool, tenantId, async (db) => {
        const entitlements = await getEntitlementsInTx(db, tenantId);
        if (
          "shopDomain" in subject &&
          (await resolveInstalledShopifyTenant(db, subject.shopDomain)) !== tenantId
        ) {
          return "installation_inactive";
        }
        const bundle = await readBundle(db, subject, req);
        if (!belongsTo(bundle, installation)) return "installation_inactive";
        if (!allowsCapability(entitlements, "checkoutCro")) return "not_entitled";
        return (
          (await compose(subject, req, bundle, now, db, false)) ??
          (await composeLocked(db, subject, req, bundle, now))
        );
      });
      return finish(tenantId, outcome);
    }

    if (getEntitlements) {
      const installation = await currentInstallation(subject);
      if (!installation) return null;
      const entitlements = await getEntitlements(installation.tenantId);
      const bundle = await readBundle(pool, subject, req);
      if (!belongsTo(bundle, installation)) return null;
      return finish(
        bundle.tenantId,
        allowsCapability(entitlements, "checkoutCro")
          ? await composeFromPool(subject, req, bundle, now)
          : "not_entitled",
      );
    }

    const bundle = await readBundle(pool, subject, req);
    if (!bundle) return null;
    return finish(
      bundle.tenantId,
      !entitlementsForSubscription ||
        allowsCapability(entitlementsForSubscription(bundle.subscription), "checkoutCro")
        ? await composeFromPool(subject, req, bundle, now)
        : "not_entitled",
    );
  }

  /** The subject's active installation, read on the pool without a lock, or null. */
  async function currentInstallation(subject: RenderSubject): Promise<Installation | null> {
    if ("shopDomain" in subject) {
      return resolveInstalledShopifyTenantWithGeneration(pool, subject.shopDomain);
    }
    const tenant = await readTenantStateWithGeneration(pool, subject.tenantId);
    return tenant?.state === "active"
      ? { tenantId: subject.tenantId, lifecycleGeneration: tenant.lifecycleGeneration }
      : null;
  }

  /** Lock-free on the pool. Opens a transaction only when the bundle lacks what the render needs. */
  async function composeFromPool(
    subject: RenderSubject,
    req: CheckoutBlockRenderRequest,
    bundle: CheckoutCroBundle,
    now: Date,
  ): Promise<Composed | "not_entitled"> {
    return (
      (await compose(subject, req, bundle, now, pool, false)) ??
      (await withTenantTransaction(pool, bundle.tenantId, (db) =>
        composeLocked(db, subject, req, bundle, now),
      ))
    );
  }

  return {
    async renderBlocks(tenantId, rawRequest) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const req = parseCheckoutBlockRenderRequest(rawRequest);
      return (await render({ tenantId: canonicalUuid(tenantId) }, req)) ?? noBlocks(req);
    },

    renderShopifyBlocks(shopDomain, req) {
      return render({ shopDomain }, req);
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
        if (!(await beginCheckoutWrite(db, tenantId))) return [];
        const exposures = await readCheckoutAssignments(db, tenantId, experiments, candidateTokens);
        if (exposures.length === 0) return [];
        const byExperiment = new Map<string, Map<string, string>>();
        for (const row of exposures) {
          let byToken = byExperiment.get(row.experimentId);
          if (!byToken) {
            byToken = new Map();
            byExperiment.set(row.experimentId, byToken);
          }
          byToken.set(row.cartToken, row.variantKey);
        }
        const matched: Array<{
          readonly experimentId: string;
          readonly variantKey: string;
          readonly cartToken: string;
        }> = [];
        for (const experimentId of experiments) {
          const byToken = byExperiment.get(experimentId);
          if (!byToken) continue;
          for (const token of candidateTokens) {
            const variantKey = byToken.get(token);
            if (variantKey) {
              matched.push({ experimentId, variantKey, cartToken: token });
              break;
            }
          }
        }
        if (matched.length === 0) return [];
        const inserted = await recordCheckoutOrderAttributions(db, {
          tenantId,
          orderId: input.orderId,
          currencyCode: input.currencyCode,
          orderTotalCents: input.totalCents,
          attributedAt: now,
          attributions: matched,
        });
        if (inserted.length === 0) return [];
        const insertedIds = new Set(inserted.map((row) => row.experimentId));
        const recorded = matched.filter((entry) => insertedIds.has(entry.experimentId));
        const events = recorded.map(({ experimentId, variantKey, cartToken }) =>
          buildCheckoutExperimentConvertedEvent({
            tenantId,
            experimentId,
            variantKey,
            orderId: input.orderId,
            cartToken,
            currencyCode: input.currencyCode,
            orderTotalCents: Math.round(input.totalCents),
            orderSubtotalMinor: input.subtotalMinor ?? null,
            occurredAt: now,
          }),
        );
        if (onExperimentConvertedInTx) {
          for (const event of events) {
            await onExperimentConvertedInTx(db, event);
          }
        }
        return events;
      });

      if (onEvent) {
        for (const event of newlyRecorded) {
          await onEvent(event);
        }
      }

      return { recorded: newlyRecorded.length };
    },

    async refreshDailyRollups(tenantId, options) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const upsertedRows = await withTenantTransaction(pool, tenantId, async (db) =>
        (await beginCheckoutWrite(db, tenantId))
          ? refreshDailyRollupsSql(db, tenantId, clock.now(), options)
          : 0,
      );
      return { upsertedRows };
    },

    async experimentLiftReport(tenantId, experimentId) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      const { aggregates, controlVariantKey, currencyCode } = await withTenantTransaction(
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
            ...(await readExperimentAggregates(db, tenantId, experimentId)),
            controlVariantKey: control?.variantKey ?? null,
          };
        },
      );
      return checkoutLiftReport(
        kernel.computeLift(experimentId, controlVariantKey, aggregates),
        currencyCode,
      );
    },

    async listExperiments(tenantId) {
      const exported = await deps.core.exportProfile(tenantId);
      return exported.profile.checkoutCro.experiments;
    },

    async refreshStoreSummary(tenantId) {
      if (!isUuid(tenantId)) throw new ReviewError("not_found");
      await withTenantTransaction(pool, tenantId, async (db) => {
        // Tenant row first: an ended shop's summary is not rewritten.
        if ((await lockTenantLifecycle(db, tenantId)) !== "active") return;
        await refreshStoreRatingSummary(db, tenantId, clock.now());
      });
    },
  };
}
