import { Button } from "@archwayai/ui";
import { useState } from "react";
import {
  type AdminProductCoverage,
  isCoverageThreshold,
  ReviewsAdminApiError,
} from "../../../client.ts";
import { describeError, type Resource, useStudio } from "../../runtime.tsx";
import { formatCount } from "../../shell-chrome.ts";
import { Field, inputClass, SectionCard } from "../../ui.tsx";

// Imports can contain controls inside an ID. Keep the original key for sorting
// and identity. Escape backslashes too so two different keys stay distinguishable.
function displayProductId(id: string): string {
  return id.replace(/[\\\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === "\\" ? "\\\\" : "\\u{" + char.codePointAt(0)!.toString(16) + "}",
  );
}

function CoverageResults({ items, coverage }: AdminProductCoverage) {
  const { below, known, zero, belowThreshold } = coverage;
  const summary = [
    ["Known products", known],
    ["No published reviews", zero],
    ["Below threshold", belowThreshold],
  ] as const;
  return (
    <>
      <dl className="grid gap-3 sm:grid-cols-3">
        {summary.map(([label, count]) => (
          <div key={label} className="flex items-baseline justify-between gap-2 sm:block">
            <dt className="text-sm text-ds-muted">{label}</dt>
            <dd className="font-medium tabular-nums">{formatCount(count)}</dd>
          </div>
        ))}
      </dl>
      <p role="status" className="text-sm text-ds-muted">
        {known === 0
          ? "Reviews has no known products yet."
          : belowThreshold === 0
            ? "Every known product meets this threshold."
            : `Showing ${items.length} of ${formatCount(belowThreshold)} with fewer than ${formatCount(below)} published ${below === 1 ? "review" : "reviews"}, fewest first.`}
      </p>
      {items.some((item) => item.productId !== displayProductId(item.productId)) && (
        <p className="text-sm text-ds-muted">
          Product IDs show escaped control characters and doubled backslashes.
        </p>
      )}
      {items.length > 0 && (
        <table
          aria-label="Products below threshold"
          className="w-full table-fixed text-left text-sm"
        >
          <thead className="text-xs text-ds-muted">
            <tr>
              <th scope="col" className="pb-2 font-medium">
                Product
              </th>
              <th scope="col" className="w-20 pb-2 text-right font-medium sm:w-36">
                Published reviews
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map(({ productId, name, reviewCount }) => (
              <tr key={productId} className="border-t border-ds-line">
                <th scope="row" className="py-2 pr-2 font-normal [overflow-wrap:anywhere]">
                  {name !== null && (
                    <span className="block" dir="auto">
                      {name}
                    </span>
                  )}
                  <code className="block whitespace-pre-wrap text-xs text-ds-muted" dir="ltr">
                    {displayProductId(productId)}
                  </code>
                </th>
                <td className="text-right tabular-nums">{formatCount(reviewCount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function CoverageError({ error }: { error: unknown }) {
  if (error instanceof ReviewsAdminApiError && error.status === 404)
    return (
      <p role="alert" className="text-sm text-ds-muted">
        Product coverage is unavailable for this store.
      </p>
    );
  if (error instanceof ReviewsAdminApiError && error.code === "unsupported_product_coverage")
    return (
      <p role="alert" className="text-sm text-ds-muted">
        Product coverage needs a newer Reviews server.
      </p>
    );
  if (error instanceof ReviewsAdminApiError && error.code === "invalid_response")
    return (
      <p role="alert" className="text-sm text-ds-danger">
        The server returned inconsistent product counts. Try again.
      </p>
    );
  const { title, description } = describeError(error);
  return (
    <p role="alert" className="text-sm text-ds-danger">
      {title}. {description}
    </p>
  );
}

export function ProductCoverageCard() {
  const { client } = useStudio();
  const [value, setValue] = useState("5");
  const [result, setResult] = useState<Resource<AdminProductCoverage> | null>(null);
  const below = Number(value);
  const valid = isCoverageThreshold(below) && String(below) === value;
  const loading = result?.status === "loading";

  async function findProducts() {
    if (!valid || loading) return;
    const request = { status: "loading" } as const;
    setResult(request);
    // Changing the threshold discards this snapshot, even if the old request finishes later.
    try {
      const data = await client.getProductCoverage(below);
      setResult((current) => (current === request ? { status: "ready", data } : current));
    } catch (error) {
      setResult((current) => (current === request ? { status: "error", error } : current));
    }
  }

  return (
    <SectionCard
      title="Product review coverage"
      description="Check current published review counts for product IDs known to Reviews. Your catalog may include other products. The period above does not apply."
    >
      <form
        className="flex flex-wrap items-end gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void findProducts();
        }}
      >
        <Field label="Fewer than" error={valid ? null : "Enter a whole number from 1 to 1,000."}>
          {(id) => (
            <input
              id={id}
              type="number"
              inputMode="numeric"
              min={1}
              max={1000}
              required
              aria-invalid={!valid}
              className={`${inputClass} max-w-28 tabular-nums`}
              value={value}
              onChange={(event) => {
                setValue(event.currentTarget.value);
                setResult(null);
              }}
            />
          )}
        </Field>
        <Button
          type="submit"
          variant="secondary"
          disabled={!valid}
          aria-disabled={loading || !valid}
        >
          Find products
        </Button>
      </form>
      {loading && (
        <p role="status" className="text-sm text-ds-muted">
          Checking products…
        </p>
      )}
      {result?.status === "error" && <CoverageError error={result.error} />}
      {result?.status === "ready" && <CoverageResults {...result.data} />}
    </SectionCard>
  );
}
