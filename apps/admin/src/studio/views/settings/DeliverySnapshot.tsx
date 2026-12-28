import { Button } from "@archwayai/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { isIntegrationDeliverySnapshot, ReviewsAdminApiError } from "../../../client.ts";
import type { IntegrationKind } from "../../../integrations.ts";
import { useStudio, useTenant } from "../../runtime.tsx";

export function DeliverySnapshot({ kind }: { kind: IntegrationKind | null }) {
  const { client, session } = useStudio();
  const tenant = useTenant();
  const scope =
    tenant.state === "verified" && session.mode === "live"
      ? tenant.tenantId
      : tenant.state === "sample" && session.mode === "sample"
        ? tenant.store.domain
        : null;
  const inFlight = useRef<object | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  // A request belongs to one rendered store and filter, even if the user switches back.
  useLayoutEffect(() => {
    setBusy(false);
    setMessage("");
    return () => {
      inFlight.current = null;
    };
  }, [client, scope, session.mode, kind]);

  if (scope === null || typeof client.exportIntegrationDeliveries !== "function") return null;

  async function download() {
    if (inFlight.current) return;
    const token = {};
    inFlight.current = token;
    setBusy(true);
    setMessage("");
    try {
      const result = await client.exportIntegrationDeliveries(kind);
      if (inFlight.current !== token) return;
      if (!isIntegrationDeliverySnapshot(result, kind))
        throw new Error("Invalid delivery snapshot");
      const count = result.deliveries.length;
      if (!count) {
        setMessage("No deliveries for this selection.");
        return;
      }
      const href = URL.createObjectURL(
        new Blob([JSON.stringify(result)], { type: "application/json" }),
      );
      try {
        const link = document.createElement("a");
        link.href = href;
        link.download = "connector-deliveries-" + (kind ?? "all") + ".json";
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(href), 1000);
      }
      setMessage(
        result.truncated
          ? "Prepared the latest 200 deliveries. Older records are excluded."
          : `Prepared ${count} ${count === 1 ? "delivery" : "deliveries"}.`,
      );
    } catch (error) {
      if (inFlight.current === token)
        setMessage(
          error instanceof ReviewsAdminApiError && error.status === 403
            ? "Only a store lead can export deliveries."
            : "Could not export deliveries. Try again.",
        );
    } finally {
      if (inFlight.current === token) {
        inFlight.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <div className="min-w-0 space-y-1 text-xs text-ds-muted">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={() => void download()}
      >
        Export deliveries
      </Button>
      <p>
        Store leads can save up to 200 recent deliveries for this selection as JSON. The file
        excludes customer details, IDs and error messages.
      </p>
      <p role="status">{busy ? "Preparing file…" : message}</p>
    </div>
  );
}
