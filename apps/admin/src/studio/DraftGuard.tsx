import { UnsavedChanges, type UnsavedChangesHandle } from "@archwayai/ui";
import { createContext, useContext, useEffect } from "react";

function leaveNow(leave: () => void) {
  leave();
}

export function createDraftGuard() {
  // Each shared UI handle checks every edited form. Removing one form must
  // leave a handle available for the others, regardless of mount order.
  const handles = new Set<UnsavedChangesHandle>();
  return {
    register(handle: UnsavedChangesHandle | null) {
      if (!handle) return;
      handles.add(handle);
      return () => {
        handles.delete(handle);
      };
    },
    requestLeave(leave: () => void) {
      const handle = handles.values().next().value;
      if (handle) handle.requestLeave(leave);
      else leave();
    },
  };
}

export const DraftNavigation = createContext<{
  guard: ReturnType<typeof createDraftGuard>;
  follow: (href: string) => void;
} | null>(null);

export function useLeaveDraft() {
  return useContext(DraftNavigation)?.guard.requestLeave ?? leaveNow;
}

export function isSameTabClick(event: MouseEvent, link: HTMLAnchorElement) {
  return (
    event.button === 0 &&
    !event.defaultPrevented &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    (!link.target || link.target === "_self") &&
    !link.hasAttribute("download")
  );
}

// A full frame URL can share a path with a Reviews page. Keep the whole
// destination, even when Console and Reviews are served from one origin.
export function followFrameAddress(
  event: MouseEvent,
  link: HTMLAnchorElement,
  leave: ReturnType<typeof useLeaveDraft>,
) {
  if (!event.cancelable) return;
  const href = link.href;
  if (href === location.href) {
    event.preventDefault();
    return;
  }
  if (href.includes("#") && href.split("#")[0] === location.href.split("#")[0]) return;
  event.preventDefault();
  leave(() => window.location.assign(href));
}

// The visible actions use the server's checked proposal. Only the leave dialog
// (portalled to the document body) is shared with the package's local form.
export function DraftGuard({ dirty, discard }: { dirty: boolean; discard: () => void }) {
  const navigation = useContext(DraftNavigation);
  const leave = useLeaveDraft();
  useEffect(() => {
    if (!dirty || !navigation) return;
    // UnsavedChanges intercepts same-origin links at document capture and
    // hands back only the path. Handle absolute frame links before that.
    const beforeCapture = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (
        !(link instanceof HTMLAnchorElement) ||
        link.origin !== location.origin ||
        !isSameTabClick(event, link)
      )
        return;
      if (link.hasAttribute("data-reviews-address")) {
        followFrameAddress(event, link, leave);
        return;
      }
      // The phone menu normally closes on bubble, which interception prevents.
      link
        .closest('[data-picker="menu"]')
        ?.querySelector<HTMLButtonElement>("button[data-close]")
        ?.click();
    };
    window.addEventListener("click", beforeCapture, true);
    return () => window.removeEventListener("click", beforeCapture, true);
  }, [dirty, navigation, leave]);
  if (!dirty || !navigation) return null;
  return (
    <div hidden>
      <UnsavedChanges
        ref={navigation.guard.register}
        changes={[{ label: "Draft", before: "Saved", after: "Edited" }]}
        onDiscard={discard}
        onNavigate={navigation.follow}
        onSave={() => {}}
        leaveDialog={{ description: "Your changes on this page are not saved.", stayLabel: "Stay" }}
      />
    </div>
  );
}
