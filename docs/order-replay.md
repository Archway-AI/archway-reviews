# Cancellations before order creation

An authenticated Shopify shell or Archway Commerce cancellation can precede the order. For an active tenant, preserve the cancellation if the event provides a full order or a safe order key with a canonical cancellation timestamp. A sparse event with only an ID cannot establish an unknown cancellation. The direct Shopify bridge still requires a recorded order. Preserve signature, installation and tenant checks at the entry point.

The first cancellation inserts only the tenant and order keys and local observation times. The unique key serializes concurrent creation for that tenant. The later order upsert preserves cancellation. A cancellation removes prior review attribution. A replay of the paid order must leave attributed totals empty for the cancelled store while the other store with the same order ID keeps its own totals.

## Before rollout

Run the PostgreSQL 18 tests in `test/api/w2b-attribution-wiring.test.ts`, `test/api/shopify-shell-bridge.test.ts` and `test/service/requests-and-host.test.ts` with local fixtures. Inspect the synthetic capture transport and verify that no cancelled order creates an eligible invitation. Repeat with reversed event order and colliding store keys. Keep provider dispatch disabled until the installed host and merchant confirm webhook authority, retention and erasure handling.

The change prevents new missed cancellations. It cannot infer a cancellation lost before this version or retract mail already accepted by a provider. Reconcile historical order IDs against an authorized host export before enabling any affected campaigns. A code rollback must preserve stored cancellation rows. Keep dispatch paused if cancellation evidence is incomplete.
