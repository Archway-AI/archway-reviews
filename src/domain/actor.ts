import { ReviewError } from "./errors.ts";

/**
 * Who fires a transition. `reviewer` is the customer using the form, `import` is the importer,
 * `system` is the app itself. Only `person`, `rule` and `import` ever write a decision (§2.2).
 */
export const ACTOR_KINDS = ["person", "agent", "rule", "import", "system", "reviewer"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** The rules that may publish. Auto-publish exists in the table, but R7b turns it on. */
export const RULE_NAMES = ["deadline", "auto_publish"] as const;
export type RuleName = (typeof RULE_NAMES)[number];

export type Actor =
  | { readonly kind: "person"; readonly id: string; readonly role: string }
  | { readonly kind: "agent"; readonly id: string }
  | { readonly kind: "rule"; readonly name: RuleName; readonly policyVersion: number }
  | { readonly kind: "import"; readonly batchId?: string }
  | { readonly kind: "system" }
  | { readonly kind: "reviewer" };

export function isLead(actor: Actor): actor is Extract<Actor, { kind: "person" }> {
  return actor.kind === "person" && actor.role === "lead";
}

export function requireLead(actor: Actor): asserts actor is Extract<Actor, { kind: "person" }> {
  if (!isLead(actor)) throw new ReviewError("actor_not_allowed");
}
