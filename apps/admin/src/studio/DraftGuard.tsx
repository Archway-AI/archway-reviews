import { UnsavedChanges, type UnsavedChangesHandle } from "@archwayai/ui";
import { createContext, useContext, useEffect, type RefObject } from "react";

export const DraftNavigation = createContext<{
  guard: RefObject<UnsavedChangesHandle | null>;
  follow: (href: string) => void;
} | null>(null);

export function useLeaveDraft() {
  const navigation = useContext(DraftNavigation);
  return (leave: () => void) => {
    const handle = navigation?.guard.current;
    if (handle) handle.requestLeave(leave);
    else leave();
  };
}

// The visible actions use the server's checked proposal. Only the leave dialog
// (portalled to the document body) is shared with the package's local form.
export function DraftGuard({ dirty, discard }: { dirty: boolean; discard: () => void }) {
  const navigation = useContext(DraftNavigation);
  useEffect(() => {
    if (!dirty || !navigation) return;
    // UnsavedChanges intercepts links at document capture. The phone menu
    // normally closes on bubble, which that interception prevents.
    const closeMenu = (event: MouseEvent) => {
      if (
        event.button !== 0 ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (
        !(link instanceof HTMLAnchorElement) ||
        link.origin !== location.origin ||
        (link.target && link.target !== "_self") ||
        link.hasAttribute("download")
      )
        return;
      link
        .closest('[data-picker="menu"]')
        ?.querySelector<HTMLButtonElement>("button[data-close]")
        ?.click();
    };
    window.addEventListener("click", closeMenu, true);
    return () => window.removeEventListener("click", closeMenu, true);
  }, [dirty, navigation]);
  if (!dirty || !navigation) return null;
  return (
    <div hidden>
      <UnsavedChanges
        ref={navigation.guard}
        changes={[{ label: "Draft", before: "Saved", after: "Edited" }]}
        onDiscard={discard}
        onNavigate={navigation.follow}
        onSave={() => {}}
        leaveDialog={{ description: "Your changes on this page are not saved.", stayLabel: "Stay" }}
      />
    </div>
  );
}
