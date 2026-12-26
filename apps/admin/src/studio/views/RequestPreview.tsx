import { useState } from "react";
import { previewRequest, type SampleOrder } from "../../../../../src/domain/request-preview.ts";
import type { RequestPolicyConfig } from "../../../../../src/domain/reviews-profile.ts";
import { Field, inputClass } from "../ui.tsx";

export function RequestPreview({ policy }: { policy: RequestPolicyConfig }) {
  const [products, setProducts] = useState("101, 102, 103");
  const [order, setOrder] = useState<Omit<SampleOrder, "products">>({
    trigger: policy.delayBasis,
    cancelled: false,
    subscribed: true,
    optedOut: false,
    submittedAfterFirst: false,
  });
  const result = previewRequest(policy, {
    ...order,
    products: products.split(/[\s,]+/).filter(Boolean),
  });
  return (
    <details className="space-y-3 rounded-ds-md border border-ds-line p-3 text-sm">
      <summary className="cursor-pointer font-medium">Preview a sample order</summary>
      <p className="text-ds-muted">
        Uses the draft above. No messages are sent. Use example product IDs only.
      </p>
      <Field label="Product IDs in order">
        {(id) => (
          <input
            id={id}
            className={inputClass}
            value={products}
            maxLength={1024}
            autoComplete="off"
            onChange={(e) => setProducts(e.target.value)}
          />
        )}
      </Field>
      <Field label="First event received">
        {(id) => (
          <select
            id={id}
            className={inputClass}
            value={order.trigger}
            onChange={(e) =>
              setOrder({
                ...order,
                trigger: e.target.value === "fulfilled" ? "fulfilled" : "delivered",
              })
            }
          >
            <option value="delivered">Delivered</option>
            <option value="fulfilled">Fulfilled</option>
          </select>
        )}
      </Field>
      <div className="flex flex-wrap gap-3">
        {(
          [
            ["subscribed", "Marketing consent"],
            ["optedOut", "Opted out"],
            ["cancelled", "Canceled"],
            ["submittedAfterFirst", "Reviewed after first request"],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={order[key]}
              onChange={(e) => setOrder({ ...order, [key]: e.target.checked })}
            />{" "}
            {label}
          </label>
        ))}
      </div>
      <div aria-live="polite">
        {result.reason ? (
          <p>No email scheduled · {result.reason}</p>
        ) : (
          <>
            <p>Products in email · {result.products.join(", ")}</p>
            <ol>
              {result.days.map((day, i) => (
                <li key={i}>
                  Day {day} · {i === 0 ? "First email" : "Reminder " + i}
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
      <p className="text-xs text-ds-muted">
        Day zero is the first event. Reminders assume the previous email was accepted on time. The
        live sender also checks account limits, email availability, recent requests, reviews and
        suppression records.
      </p>
    </details>
  );
}
