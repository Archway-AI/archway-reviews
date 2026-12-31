import { ProductPicker } from "../reviews/ProductPicker.tsx";
import { Badge, Button } from "@archwayai/ui";
import { useEffect, useId, useRef, useState } from "react";
import type { ShopIntake } from "../../../../../../src/domain/shop-intake.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../../../client.ts";
import {
  describeError,
  tenantBlock,
  useAction,
  useReadAction,
  useResource,
  useStudio,
  useTenant,
} from "../../runtime.tsx";
import { Field, SectionCard, inputClass, useShellDisplay, useStoreTime } from "../../ui.tsx";

function BatchHistory({ batches }: ShopIntake) {
  const time = useStoreTime("full");
  if (!batches.length) return <p role="status">No Shop batches recorded for this store.</p>;
  return (
    <ol aria-label="Recent Shop batches" className="divide-y divide-ds-line">
      {batches.map(({ startedAt, finishedAt, status, counts }, index) => (
        <li key={index} className="space-y-2 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={status === "failed" ? "warn" : "neutral"}>
              {{ running: "Running", failed: "Failed", completed: "Completed" }[status]}
            </Badge>
            <span>Started {time(startedAt)}</span>
            {finishedAt && <span className="text-ds-muted">Finished {time(finishedAt)}</span>}
          </div>
          {status === "completed" && counts ? (
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
              {Object.entries({
                Created: counts.created,
                "Queued at intake": counts.queuedForModeration,
                "Matched existing": counts.merged,
                "Skipped after erasure": counts.tombstoneSkipped,
                Unmapped: counts.unmapped,
                Conflicts: counts.conflicts,
              }).map(([label, count]) => (
                <div key={label}>
                  <dt className="text-xs text-ds-muted">{label}</dt>
                  <dd className="tabular-nums">{count.toLocaleString("en-US")}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-xs text-ds-muted">
              Counts unavailable.
              {status === "failed" && " Some reviews may have been saved before the failure."}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

function ShopBatches() {
  const { client } = useStudio();
  const [result, setResult] = useState<{ client: ReviewsAdminClient; intake: ShopIntake }>();
  const read = useReadAction(async () => ({ client, intake: await client.getShopIntake() }), {
    onSuccess: setResult,
  });
  const intake = result?.client === client ? result.intake : undefined;
  const error = read.error ? describeError(read.error) : null;
  return (
    <div className="space-y-3 text-sm">
      <Button variant="secondary" disabled={read.pending} onClick={() => void read.run()}>
        {intake || error ? "Refresh Shop batches" : "View Shop batches"}
      </Button>
      <p className="text-xs text-ds-muted">
        Store leads can view up to 10 recent batches. Archway may filter out invalid or duplicate
        rows before recording a batch. This history cannot verify a Shop connection, permission to
        reuse reviews or publication.
      </p>
      {read.pending ? (
        <p role="status">Checking recorded batches…</p>
      ) : error ? (
        <p role="alert" className="text-ds-danger">
          {read.error instanceof ReviewsAdminApiError && read.error.status === 403
            ? "Ask a store lead to view Shop batches."
            : `${error.title}. ${error.description}`}
        </p>
      ) : intake ? (
        <>
          {intake.batches.length > 0 && (
            <p role="status" className="text-xs text-ds-muted">
              Showing {intake.batches.length} {intake.batches.length === 1 ? "batch" : "batches"}.
              Created includes reviews queued at intake.
            </p>
          )}
          <BatchHistory batches={intake.batches} />
        </>
      ) : null}
    </div>
  );
}

const SHOPIFY_ID = /^(?:gid:\/\/shopify\/Product\/)?[0-9]{1,20}$/;

function ProductSync({ store }: { store: string }) {
  const { client, session } = useStudio();
  const sample = session.mode === "sample";
  const groups = useResource(`listProductGroups:shop:${store}`, () => client.listProductGroups());
  const suggestions =
    groups.status === "ready" && !groups.stale && groups.settledFetchId > 0
      ? new Set(groups.data.flatMap((group) => group.productIds))
      : new Set<string>();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [input, setInput] = useState("");
  const [name, setName] = useState<string | null>(null);
  const productId = input.trim();
  const invalid = productId !== "" && !sample && !SHOPIFY_ID.test(productId);
  const [confirmation, setConfirmation] = useState<ReviewsAdminClient>();
  const [message, setMessage] = useState("");
  const sync = useAction(client.syncShopApp.bind(client), { invalidate: false });
  const reviewing = confirmation === client;
  useEffect(() => {
    if (message && document.activeElement === document.body) trigger.current?.focus();
  }, [message]);
  async function confirm() {
    if (!reviewing || sync.disabled || invalid || !productId) return;
    setConfirmation(undefined);
    const result = await sync.run({ productId });
    if (!result) {
      setMessage("Sync could not be confirmed. Check Shopify before trying again.");
    } else if (result.skipped) {
      setMessage("Sync skipped. No Shopify data changed.");
    } else if (sample) {
      setMessage("Sample sync complete. No Shopify data changed.");
    } else {
      setMessage(
        `Sync request accepted for ${productId}. Check the Shopify metafield separately. This does not confirm display in Shop.`,
      );
    }
  }
  return (
    <div className="space-y-3 border-t border-ds-line pt-4 text-sm">
      <p>
        Live sync writes a review summary and up to 100 recent published reviews, including author
        names, to a Shopify product metafield. It cannot confirm display in Shop.
      </p>
      <div className="max-w-sm">
        <Field label="Product">
          {(field) => (
            <fieldset disabled={sync.pending}>
              <ProductPicker
                id={field}
                pageReviews={[]}
                placeholder="Choose a product"
                value={productId ? { id: productId, name } : null}
                onChange={(product) => {
                  if (sync.pending) return;
                  setInput(product?.id ?? "");
                  setName(product?.name ?? null);
                  setMessage("");
                  setConfirmation(undefined);
                }}
              />
            </fieldset>
          )}
        </Field>
        <Field
          label="Product ID"
          hint={sample ? "Try sku-pour-over-kettle." : "Use a numeric Shopify product ID or GID."}
          error={invalid ? "Enter a numeric Shopify product ID or product GID." : null}
        >
          {(field) => (
            <>
              <input
                id={field}
                list={`${field}-products`}
                disabled={sync.pending}
                aria-invalid={invalid}
                value={input}
                onChange={(event) => {
                  setInput(event.currentTarget.value);
                  setName(null);
                  setMessage("");
                  setConfirmation(undefined);
                }}
                className={inputClass}
              />
              <datalist id={`${field}-products`}>
                {[...suggestions].map((sku) =>
                  sample || SHOPIFY_ID.test(sku) ? <option key={sku} value={sku} /> : null,
                )}
              </datalist>
            </>
          )}
        </Field>
      </div>
      <Button
        ref={trigger}
        variant="secondary"
        aria-expanded={reviewing}
        aria-controls={id}
        disabled={sync.disabled || !productId || invalid}
        onClick={() => {
          setMessage("");
          setConfirmation(reviewing ? undefined : client);
        }}
      >
        Review product sync
      </Button>
      <div
        id={id}
        hidden={!reviewing}
        className="space-y-3 rounded-ds-md border border-ds-line p-3"
      >
        {reviewing && (
          <>
            <p>
              {sample
                ? "Simulate a sync without writing to Shopify"
                : "Replace the Shopify review metafield"}{" "}
              for product <strong>{productId}</strong> on <strong>{store}</strong>?
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  setConfirmation(undefined);
                  trigger.current?.focus();
                }}
              >
                Cancel
              </Button>
              <Button disabled={sync.disabled} onClick={() => void confirm()}>
                Confirm product sync
              </Button>
            </div>
          </>
        )}
      </div>
      {sync.pending && <p role="status">Sync in progress…</p>}
      {message && <p role={sync.error ? "alert" : "status"}>{message}</p>}
    </div>
  );
}

export function ShopAppCard() {
  const tenant = useTenant();
  const { shadowMode } = useShellDisplay();
  const { setup } = useStudio();
  if (tenant.state !== "verified" && tenant.state !== "sample") {
    const blocked = tenantBlock(tenant)!;
    return (
      <SectionCard title="Shop app" description={blocked.title}>
        <p className="text-sm">{blocked.description}</p>
        {tenant.state === "unverified" && (
          <Button variant="secondary" onClick={setup.reload}>
            Recheck store
          </Button>
        )}
      </SectionCard>
    );
  }
  const domain = tenant.store.domain;
  if (tenant.state === "verified") {
    if (setup.status !== "ready" || setup.data.host.kind !== "shopify")
      return <SectionCard title="Shop app" description="Available for Shopify stores only." />;
    if (!setup.data.host.connected || setup.data.host.shopDomain?.toLowerCase() !== domain)
      return (
        <SectionCard title="Shop app" description="Check this store’s Shopify installation.">
          <Button variant="secondary" onClick={setup.reload}>
            Recheck store
          </Button>
        </SectionCard>
      );
  }
  return (
    <div
      className="min-w-0 space-y-4"
      key={`${tenant.state === "verified" ? tenant.tenantId : "sample"}:${domain}`}
    >
      <SectionCard title="Shop app" description={`Check Shop review history for ${domain}.`}>
        <ShopBatches />
      </SectionCard>
      <SectionCard title="Manual product sync">
        {" "}
        {shadowMode ? (
          <p className="text-sm">Manual product sync is unavailable in shadow mode.</p>
        ) : (
          <ProductSync store={domain} />
        )}
      </SectionCard>
    </div>
  );
}
