import { useState } from "react";
import { Badge, Button, Checkbox } from "@archwayai/ui";
import type { AdminSetupStatus, CutoverInput, CutoverResult } from "../../../client.ts";
import { describeError, useAction, useLeadOnly, useStudio } from "../../runtime.tsx";
import { SectionCard } from "../../ui.tsx";
import { LeadOnlyNotice } from "../LeadOnlyNotice.tsx";

const number = new Intl.NumberFormat("en-US");

/**
 * Migration mode keeps Shopify rating sync off, so rehearsal imports never overwrite the ratings
 * the previous reviews app writes. A lead ends it here once that app is off.
 */
export function CutoverCard(props: { readonly status: AdminSetupStatus }) {
  const { client } = useStudio();
  const { locked } = useLeadOnly();
  const [confirmed, setConfirmed] = useState(false);
  const [alsoRequests, setAlsoRequests] = useState(false);
  const [result, setResult] = useState<CutoverResult | null>(null);
  const activate = useAction((input: CutoverInput) => client.activateCutover(input), {
    onSuccess: setResult,
    errorShownInline: () => true,
  });

  if (result)
    return (
      <SectionCard
        title="Live cutover"
        badge={<Badge tone="ok">Live</Badge>}
        description="Archway now writes your product ratings."
      >
        <p role="status" className="text-sm text-ds-foreground" data-cutover-result="">
          {result.metafieldSyncEnabled ? "Shopify rating sync is on. " : ""}
          {number.format(result.productsQueued)}{" "}
          {result.productsQueued === 1 ? "product is" : "products are"} queued for rating sync.
          {result.requestsEnabled ? " Review requests are on." : ""}
        </p>
      </SectionCard>
    );
  if (props.status.metafieldSync.enabled) return null;

  const requestsOff = !props.status.requests.enabled;
  const failure = activate.error ? describeError(activate.error) : null;
  return (
    <SectionCard
      title="Migration cutover"
      badge={<Badge tone="warn">Migration mode</Badge>}
      description="Switch your store to Archway once your previous reviews app is off."
    >
      <p className="text-sm text-ds-foreground">
        Migration mode is active. Shopify rating metafield sync is off so rehearsal imports will not
        overwrite your incumbent app&apos;s ratings.
      </p>
      <label className="flex min-w-0 items-start gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-foreground">
        <Checkbox
          checked={confirmed}
          disabled={locked || activate.pending}
          aria-required
          data-cutover-confirm=""
          onCheckedChange={(checked) => setConfirmed(checked === true)}
        />
        <span>
          I have disabled or removed my previous reviews app (Yotpo, Judge.me, Okendo) so only
          Archway writes product ratings.
        </span>
      </label>
      {requestsOff ? (
        <label className="flex min-w-0 items-start gap-2 text-[0.8125rem] leading-[1.125rem] text-ds-muted">
          <Checkbox
            checked={alsoRequests}
            disabled={locked || activate.pending}
            data-cutover-requests=""
            onCheckedChange={(checked) => setAlsoRequests(checked === true)}
          />
          <span>Also turn on review requests</span>
        </label>
      ) : null}
      {locked ? (
        <LeadOnlyNotice>
          Store lead permission is required to activate live cutover. Ask a store lead, or sign in
          as the store owner.
        </LeadOnlyNotice>
      ) : null}
      <Button
        variant="primary"
        disabled={!confirmed || locked || activate.disabled}
        onClick={() =>
          void activate.run({
            confirmIncumbentDisabled: true,
            enableMetafieldSync: true,
            ...(requestsOff && alsoRequests ? { enableRequests: true } : {}),
          })
        }
      >
        {activate.pending ? "Activating…" : "Activate live cutover"}
      </Button>
      {failure ? (
        <p role="alert" className="text-sm text-ds-danger">
          <strong className="font-medium">{failure.title}.</strong> {failure.description}
        </p>
      ) : null}
    </SectionCard>
  );
}
