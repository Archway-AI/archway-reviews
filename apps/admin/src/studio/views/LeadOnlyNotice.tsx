import { Lock } from "lucide-react";
import { Badge } from "@archwayai/ui";
import type { ActorRole } from "../../client.ts";

export const LEAD_ONLY_COPY =
  "Store lead permission is required to import or backfill. Ask a store lead, or sign in as the store owner.";

/** Shown in place of a lead-only control's effect, before the person tries it. */
export function LeadOnlyNotice(props: { readonly children?: string }) {
  return (
    <p
      data-lead-only=""
      className="flex items-start gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-[0.8125rem] leading-[1.125rem] text-ds-muted"
    >
      <Lock aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>{props.children ?? LEAD_ONLY_COPY}</span>
    </p>
  );
}

const ROLE_LABELS: Readonly<Record<ActorRole, string>> = {
  lead: "Store lead",
  moderator: "Moderator",
};

/** Who is signed in. Nothing when the API does not say. */
export function RoleBadge(props: { readonly role: ActorRole | null }) {
  if (!props.role) return null;
  return (
    <Badge tone={props.role === "lead" ? "ok" : "neutral"} data-actor-role={props.role}>
      Signed in as {ROLE_LABELS[props.role].toLowerCase()}
    </Badge>
  );
}
