import { createContext, useContext, useLayoutEffect } from "react";
import { EmptyState } from "@archwayai/ui";
import { LockKeyhole } from "lucide-react";
export const ReviewAccessContext = createContext<((denied: boolean) => void) | null>(null);
export function ReviewAccessGate({ reload }: { reload: () => void }) {
  const setDenied = useContext(ReviewAccessContext);
  useLayoutEffect(() => {
    setDenied?.(true);
    return () => setDenied?.(false);
  }, [setDenied]);
  return (
    <EmptyState
      role="alert"
      icon={<LockKeyhole />}
      title="You do not have access to Reviews"
      description="Ask a store admin to check your Reviews access."
      secondaryLabel="Try again"
      onSecondary={reload}
    />
  );
}
