import { Button } from "@archwayai/ui";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { isSafeKey } from "../../../../../src/domain/safe-key.ts";
import type { ManualReviewRequestInput, ManualReviewRequestResult } from "../../client.ts";
import { describeError, useAction, useStudio } from "../runtime.tsx";
import { Field, inputClass, SectionCard } from "../ui.tsx";
import { ProductPicker } from "./reviews/ProductPicker.tsx";

const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX = 254;
const ORDER_ID_MAX = 128;

export interface OneOffRequestDraft {
  readonly to: string;
  readonly productId: string;
  readonly orderId: string;
}

export type OneOffRequestErrors = { -readonly [K in keyof OneOffRequestDraft]?: string };

/** What blocks sending. Empty fields are not errors yet, but they keep Send disabled. */
export function validateOneOffRequest(draft: OneOffRequestDraft): OneOffRequestErrors {
  const errors: OneOffRequestErrors = {};
  const to = draft.to.trim();
  if (to !== "" && (to.length > EMAIL_MAX || !EMAIL_ADDRESS.test(to)))
    errors.to = "Enter one email address, like name@example.com.";
  const productId = draft.productId.trim();
  if (productId !== "" && !isSafeKey(productId))
    errors.productId = "Use up to 128 letters, numbers and _ : . / - only.";
  const orderId = draft.orderId.trim();
  if (orderId.length > ORDER_ID_MAX) errors.orderId = `Use ${ORDER_ID_MAX} characters or fewer.`;
  return errors;
}

export function oneOffRequestInput(draft: OneOffRequestDraft): ManualReviewRequestInput {
  const orderId = draft.orderId.trim();
  return {
    to: draft.to.trim(),
    productId: draft.productId.trim(),
    ...(orderId === "" ? {} : { orderId }),
  };
}

const EMPTY: OneOffRequestDraft = { to: "", productId: "", orderId: "" };

/** What each API status means for the merchant, keyed by `ManualReviewRequestResult.status`. */
const OUTCOMES: Readonly<Record<string, (to: string) => string>> = {
  queued: (to) => `Review request queued for ${to}. It sends on the next worker tick.`,
  duplicate: (to) =>
    `${to} already has a review request for this order, so nothing new was scheduled.`,
  suppressed: (to) =>
    `Email to ${to} is suppressed, for example after a bounce or a complaint, so no request was scheduled.`,
  opted_out: (to) => `${to} opted out of review requests, so no request was scheduled.`,
  no_consent: (to) =>
    `Your request settings only ask buyers who accepted marketing email, and ${to} has not, so no request was scheduled.`,
  mail_not_configured: () =>
    "Email sending is not set up for this store yet, so no request was scheduled. Connect a mail service, then try again.",
  already_reviewed: (to) => `${to} already reviewed this product, so no request was scheduled.`,
  recent_request: (to) => `${to} got a review request recently, so no request was scheduled.`,
  paused: () => "Review requests are paused in your request settings, so none was scheduled.",
  product_excluded: () => "This product is excluded from review requests, so none was scheduled.",
};

export function oneOffOutcome(to: string, result: ManualReviewRequestResult): string {
  const describe = OUTCOMES[result.queued ? "queued" : result.status];
  return describe ? describe(to) : `No review request was scheduled for ${to}.`;
}

export function OneOffRequestCard() {
  const { client } = useStudio();
  const [draft, setDraft] = useState<OneOffRequestDraft>(EMPTY);
  const [productName, setProductName] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{
    readonly to: string;
    readonly result: ManualReviewRequestResult;
  } | null>(null);
  const send = useAction(
    async (input: ManualReviewRequestInput) => ({
      to: input.to,
      result: await client.sendManualReviewRequest(input),
    }),
    {
      errorShownInline: () => true,
      onSuccess: (done) => {
        setOutcome(done);
        // Keep the product: the next request is often for the same one.
        if (done.result.queued) setDraft((current) => ({ ...current, to: "", orderId: "" }));
      },
    },
  );
  const errors = validateOneOffRequest(draft);
  const ready =
    draft.to.trim() !== "" &&
    draft.productId.trim() !== "" &&
    Object.keys(errors).length === 0 &&
    !send.disabled;
  const set = (patch: Partial<OneOffRequestDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setOutcome(null);
  };
  const failure = send.error ? describeError(send.error) : null;
  return (
    <SectionCard
      title="One-off review request"
      description="Ask one customer to review one product, outside an order. The request queues for the next worker tick, and the consent, opt-out and suppression rules still apply."
    >
      <form
        className="min-w-0 space-y-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (ready) void send.run(oneOffRequestInput(draft));
        }}
      >
        <Field label="Customer email" error={errors.to ?? null}>
          {(id) => (
            <input
              id={id}
              type="email"
              inputMode="email"
              autoComplete="off"
              maxLength={EMAIL_MAX}
              className={`${inputClass} min-h-9`}
              value={draft.to}
              onChange={(event) => set({ to: event.currentTarget.value })}
            />
          )}
        </Field>
        <Field label="Product">
          {(id) => (
            <ProductPicker
              id={id}
              placeholder="Choose a product"
              value={
                draft.productId.trim() ? { id: draft.productId.trim(), name: productName } : null
              }
              pageReviews={[]}
              onChange={(item) => {
                setProductName(item?.name ?? null);
                set({ productId: item?.id ?? "" });
              }}
            />
          )}
        </Field>
        <Field
          label="Product ID or SKU"
          hint="Use this when the product is missing from the list."
          error={errors.productId ?? null}
        >
          {(id) => (
            <input
              id={id}
              autoComplete="off"
              spellCheck={false}
              maxLength={128}
              className={`${inputClass} min-h-9 font-mono`}
              value={draft.productId}
              onChange={(event) => {
                setProductName(null);
                set({ productId: event.currentTarget.value });
              }}
            />
          )}
        </Field>
        <Field
          label="Order number (optional)"
          hint="Links the review to the order."
          error={errors.orderId ?? null}
        >
          {(id) => (
            <input
              id={id}
              autoComplete="off"
              maxLength={ORDER_ID_MAX + 1}
              className={`${inputClass} min-h-9`}
              value={draft.orderId}
              onChange={(event) => set({ orderId: event.currentTarget.value })}
            />
          )}
        </Field>
        {outcome ? (
          <p
            role="status"
            data-one-off-result={outcome.result.queued ? "queued" : outcome.result.status}
            className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3 text-sm text-ds-foreground"
          >
            {oneOffOutcome(outcome.to, outcome.result)}
          </p>
        ) : null}
        {failure ? (
          <p
            role="alert"
            data-one-off-result="error"
            className="min-w-0 rounded-ds-md border border-ds-danger bg-ds-card p-3 text-sm text-ds-foreground"
          >
            <TriangleAlert className="mr-1 inline size-4 text-ds-danger" aria-hidden />
            {failure.title}. {failure.description}
          </p>
        ) : null}
        <Button type="submit" variant="secondary" size="md" disabled={!ready}>
          {send.pending ? "Scheduling…" : "Schedule request"}
        </Button>
      </form>
    </SectionCard>
  );
}
