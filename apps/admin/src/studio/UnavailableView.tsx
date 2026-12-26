// A stale asset after a deploy must leave the shell and any running import alive.
export function UnavailableView() {
  return (
    <p role="alert" className="py-6 text-sm">
      This page could not load. Check your connection and reload when any imports have finished.
    </p>
  );
}
