import {
  SHOPIFY_DEPLOYMENT,
  Secret,
  createFetchRouter,
  type HostAdapter,
  type ShopDomain,
  type TokenCustody,
  type TokenRecord,
} from "@archwayai/host-kit";

export function heldToken(
  shop: string,
  obtainedAt: Date,
  host: Pick<HostAdapter, "id" | "deployment"> = { id: "shopify", deployment: SHOPIFY_DEPLOYMENT },
): TokenRecord {
  return {
    mode: "non-expiring",
    shop: shop as ShopDomain,
    host: host.id,
    deployment: host.deployment,
    accessToken: new Secret("held-access-token"),
    scopes: ["read_orders"],
    obtainedAt,
    grantId: `grant-${shop}`,
  };
}

/** Custody that answers every grant with `record`, so the kit asks the host about the token. */
export function custodyHolding(record: TokenRecord): TokenCustody {
  let held: TokenRecord | undefined = record;
  return {
    get: () => Promise.resolve(held),
    put: (_grant, next) => {
      held = next;
      return Promise.resolve(true);
    },
    delete: () => {
      const had = held !== undefined;
      held = undefined;
      return Promise.resolve(had);
    },
  };
}

/**
 * A fetch router whose every host Admin call answers the status last given to `answer`: 200 is a
 * live grant, 401 a grant the host ended (`not_live`), anything else leaves the answer `unknown`.
 * The library holds one router per process, so `answer` installs this one again.
 */
export function createHostAdminStub(initialStatus = 401) {
  let status = initialStatus;
  const router = createFetchRouter({
    fetch: async () =>
      status === 200
        ? Response.json({
            data: {
              shop: { id: "gid://shopify/Shop/1", myshopifyDomain: "probe.myshopify.com" },
              currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
            },
          })
        : Response.json({ errors: "refused" }, { status }),
  });
  router.allowShopifyShops();
  router.install();
  return {
    router,
    answer(next: number) {
      status = next;
      router.install();
    },
  };
}
