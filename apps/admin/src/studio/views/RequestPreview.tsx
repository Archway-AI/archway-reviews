import { useState } from "react";
import { previewRequest, type SampleOrder } from "../../../../../src/domain/request-preview.ts";
import type { RequestPolicyConfig } from "../../../../../src/domain/reviews-profile.ts";
import { Badge } from "@archwayai/ui";
import { Field, inputClass, SectionCard } from "../ui.tsx";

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
    <SectionCard title="Sample order">
      <div className="space-y-3 text-[13px] leading-[18px] text-ds-muted">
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
        <div className="grid gap-3">
          {(
            [
              ["subscribed", "Marketing consent"],
              ["optedOut", "Opted out"],
              ["cancelled", "Canceled"],
              ["submittedAfterFirst", "Reviewed after first request"],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-ds-foreground"
                checked={order[key]}
                onChange={(e) => setOrder({ ...order, [key]: e.target.checked })}
              />{" "}
              {label}
            </label>
          ))}
        </div>
        <div aria-live="polite">
          {result.reason ? (
            <Badge tone="idle">No email scheduled · {result.reason}</Badge>
          ) : (
            <>
              <p>Products in email · {result.products.join(", ")}</p>
              <ol className="my-2 space-y-2">
                {result.days.map((day, i) => (
                  <li key={i}>
                    <Badge tone="ok">
                      Day {day} · {i === 0 ? "First email" : "Reminder " + i}
                    </Badge>
                  </li>
                ))}
              </ol>
              {order.submittedAfterFirst && policy.reminders > 0 && (
                <p>Already reviewed. No reminder.</p>
              )}
            </>
          )}
        </div>
        <p className="text-xs text-ds-muted">
          Day zero is the first event. Reminders assume the previous email was accepted on time. The
          live sender also checks account limits, email availability, recent requests, reviews and
          suppression records.
        </p>
      </div>
    </SectionCard>
  );
}
