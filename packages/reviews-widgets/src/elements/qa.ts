// The Questions & Answers panel for <archway-reviews>: published questions with their answers and
// a button that opens the inline Ask-a-Question form (ask-question.ts).

import type { ReviewsApi } from "./api.ts";
import { formatDate, h } from "./dom.ts";
import { t } from "./i18n.ts";
import { withForms } from "./lazy-forms.ts";
import type { Question } from "./types.ts";

export const QA_CSS = `
.ar-qa{display:grid;gap:1rem}
.ar-q{display:grid;gap:.4rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-q h3{margin:0;font-size:1rem}
.ar-q p{margin:0;overflow-wrap:anywhere;white-space:pre-line}
.ar-ans{display:grid;gap:.2rem;padding:.6rem .8rem;border-left:3px solid var(--_border);background:var(--_surface)}
.ar-ans-head{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem}
.ar-ask{display:grid;gap:.9rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius)}
`;

export interface QaContext {
  readonly api: ReviewsApi;
  readonly productId: string;
  readonly questions: readonly Question[];
  /** The merchant's verified-badge toggle. A buyer answer shows no badge when it is off. */
  readonly showVerified: boolean;
  onAsked(): void;
}

export function buildQa(ctx: QaContext): HTMLElement {
  const slot = h("div");
  const toggle = h(
    "button",
    { type: "button", class: "ar-btn", "aria-expanded": "false" },
    t("ask_question", "Ask a question"),
  );
  const note = h("p", { class: "ar-muted", role: "status" });
  const root = h("div", { class: "ar-qa", part: "qa" }, h("div", null, toggle, note), slot);

  const list = ctx.questions.length
    ? ctx.questions.map((q) =>
        h(
          "article",
          { class: "ar-q", id: `question-${q.id}` },
          h("h3", null, q.body),
          h(
            "p",
            { class: "ar-muted" },
            `Asked by ${q.authorDisplayName?.trim() || "Anonymous"}`,
            q.submittedAt && formatDate(q.submittedAt) ? ` on ${formatDate(q.submittedAt)}` : "",
          ),
          q.answers.length
            ? q.answers.map((a) =>
                h(
                  "div",
                  { class: "ar-ans" },
                  h(
                    "div",
                    { class: "ar-ans-head" },
                    h(
                      "strong",
                      null,
                      a.authorDisplayName?.trim() ||
                        (a.authorKind === "merchant" ? "Store" : "Anonymous"),
                    ),
                    // Only an explicit `verified_buyer` earns the badge (FTC 16 CFR 465).
                    a.authorKind === "merchant" ||
                      (a.authorKind === "verified_buyer" && ctx.showVerified)
                      ? h(
                          "span",
                          { class: "ar-badge ar-badge-verified" },
                          a.authorKind === "merchant"
                            ? "Store"
                            : t("verified_buyer", "Verified Buyer"),
                        )
                      : null,
                  ),
                  h("p", null, a.body),
                ),
              )
            : h("p", { class: "ar-muted" }, "No answers yet."),
        ),
      )
    : h("p", { class: "ar-empty" }, "No questions yet.");
  root.append(h("div", { class: "ar-qa" }, list));

  const closeForm = () => {
    slot.replaceChildren();
    toggle.setAttribute("aria-expanded", "false");
  };

  // The form loads on the first click in the storefront build (see lazy-forms.ts).
  toggle.addEventListener("click", () => {
    if (slot.firstChild) return closeForm();
    if (toggle.getAttribute("aria-busy")) return;
    toggle.setAttribute("aria-busy", "true");
    note.textContent = "";
    withForms(
      "openAskQuestion",
      (open) => {
        toggle.removeAttribute("aria-busy");
        if (!toggle.isConnected || slot.firstChild) return;
        toggle.setAttribute("aria-expanded", "true");
        open({ ...ctx, slot, toggle, closeForm });
      },
      () => {
        toggle.removeAttribute("aria-busy");
        note.textContent = "The question form could not load. Try again.";
      },
    );
  });
  return root;
}
