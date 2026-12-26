import { Button } from "@archwayai/ui";
import { useEffect, useRef, useState } from "react";
import type { ReviewsAdminClient } from "../../../client.ts";
import { Field, inputClass } from "../../ui.tsx";
import type {
  FitLanguage,
  MerchantFitEvidence,
} from "../../../../../../src/domain/fit-evidence.ts";
import {
  FIT_LIMIT,
  FIT_MIN_MATCHES,
  FIT_MIN_NARROW,
  FIT_MIN_REVIEWS,
} from "../../../../../../src/domain/fit-thresholds.ts";

export function FitPanel({ client, productId }: { client: ReviewsAdminClient; productId: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [state, set] = useState<{
    client: ReviewsAdminClient;
    productId: string;
    variantId: string | undefined;
    language: FitLanguage;
    result: MerchantFitEvidence | "loading" | "error" | null;
  }>();
  useEffect(() => set(undefined), [client, productId]);
  const active = state?.client === client && state.productId === productId ? state : null;
  const result = active?.result;
  const language = active?.language ?? "en";
  const check = (variantId?: string) => {
    // A scope change removes the button that opened it. Keep keyboard focus in the panel.
    if (active?.variantId !== variantId) heading.current?.focus();
    const pending = { client, productId, variantId, language, result: "loading" as const };
    set(pending);
    const finish = (data: MerchantFitEvidence | "error") =>
      set((current) => (current === pending ? { ...pending, result: data } : current));
    void client.getFitEvidence(productId, variantId, language).then(finish, () => finish("error"));
  };
  return (
    <section
      aria-label="Product fit"
      className="space-y-2 rounded-ds-md border border-ds-line p-3 text-sm"
    >
      <h3 ref={heading} tabIndex={-1} className="font-semibold tracking-[-0.025em]">
        Does this {active?.variantId ? "variant" : "product"} run narrow?
      </h3>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Review language">
          {(id) => (
            <select
              id={id}
              className={inputClass}
              value={language}
              onChange={(event) =>
                set({
                  client,
                  productId,
                  variantId: active?.variantId,
                  language: event.currentTarget.value === "es" ? "es" : "en",
                  result: null,
                })
              }
            >
              <option value="en">English</option>
              <option value="es">Spanish</option>
            </select>
          )}
        </Field>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => check(active?.variantId)}
          disabled={result === "loading"}
        >
          {result === "loading"
            ? "Checking…"
            : result && result !== "error"
              ? "Refresh evidence"
              : "Check published reviews"}
        </Button>
      </div>
      {active?.variantId && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 break-all font-mono text-xs">{active.variantId}</span>
          <Button variant="secondary" size="sm" onClick={() => check()}>
            All variants
          </Button>
        </div>
      )}
      {result === "error" ? (
        <p role="alert">Fit evidence is unavailable. Use the published reviews.</p>
      ) : result && result !== "loading" ? (
        <div aria-live="polite" className="space-y-2 tabular-nums">
          {result.recurringNarrowFit && (
            <p className="font-medium">Narrow fit came up in both periods.</p>
          )}
          <p>
            {result.status === "insufficient"
              ? "Too few reviews mention width to draw a conclusion."
              : result.status === "mixed"
                ? "Reviewers describe different fits."
                : "Reviewers mention width."}
          </p>
          <p>
            {result.current.mentions.narrow} of {result.current.sampled} recent reviews mention a
            narrow fit, compared with {result.previous.mentions.narrow} of {result.previous.sampled}{" "}
            in the previous 28 days.
          </p>
          {result.narrowShareChangePoints !== null && (
            <p>
              Change in share · {result.narrowShareChangePoints > 0 ? "+" : ""}
              {result.narrowShareChangePoints} percentage points
            </p>
          )}
          <p className="text-xs text-ds-muted">
            Two consecutive 28-day periods. {result.language === "es" ? "Spanish" : "English"}{" "}
            phrases in published reviews{" "}
            {active.variantId ? "for this variant" : "across all variants"}. Star ratings do not
            affect the counts.{" "}
            {result.language === "es"
              ? "Only reviews tagged Spanish are sampled. A sentence about another topic can exclude the whole review from the width counts. "
              : "The sample includes reviews with no language tag. "}
            {result.current.truncated || result.previous.truncated
              ? `Only the latest ${FIT_LIMIT} reviews per period are included. Partial samples cannot show change or recurrence.`
              : result.narrowShareChangePoints === null
                ? `To compare periods, each needs at least ${FIT_MIN_REVIEWS} reviews with ${FIT_MIN_MATCHES} or more mentioning width.`
                : ""}
          </p>
          {!active.variantId && result.recurringVariants && result.recurringVariants.length > 0 && (
            <div className="space-y-2">
              <h4 className="font-semibold tracking-[-0.025em]">
                Variants with repeated narrow-fit reports
              </h4>
              <p className="text-xs text-ds-muted">
                Each period has at least {FIT_MIN_REVIEWS} reviews and {FIT_MIN_NARROW} narrow-fit
                reports for each variant shown.
              </p>
              <ul className="space-y-2">
                {result.recurringVariants.map(({ variantId, current, previous }) => (
                  <li key={variantId} className="space-y-1 border-t border-ds-line pt-2">
                    <p className="break-all font-mono text-xs">{variantId}</p>
                    <p>
                      {current.narrow} of {current.sampled} recent reviews, compared with{" "}
                      {previous.narrow} of {previous.sampled} before.
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-label={`View variant evidence for ${variantId}`}
                      onClick={() => check(variantId)}
                    >
                      View variant evidence
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {(
            [
              ["Current", result.current],
              ["Previous", result.previous],
            ] as const
          ).map(([period, data]) =>
            data.citations.length ? (
              <details key={period}>
                <summary className="cursor-pointer">
                  {period} excerpts · {data.from.slice(0, 10)} to {data.untilExclusive.slice(0, 10)}{" "}
                  UTC
                </summary>
                {data.citations.map((c) => (
                  <blockquote
                    className="my-2 border-l-2 border-ds-line pl-2 wrap-anywhere"
                    key={c.reviewId + c.signal}
                  >
                    <span lang={result.language}>“{c.quote}”</span>
                    <footer className="break-all text-xs text-ds-muted">
                      {c.signal} · {c.reviewId} · revision {c.revision}
                    </footer>
                  </blockquote>
                ))}
              </details>
            ) : null,
          )}
        </div>
      ) : null}
    </section>
  );
}
