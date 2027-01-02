// The Questions & Answers panel for <archway-reviews>: published questions with their answers and
// a button that opens the inline Ask-a-Question form (ask-question.ts).

import type { StorefrontApi } from "./api.ts";
import { formatDate, h } from "./dom.ts";
import { t } from "./i18n.ts";
import { withForms } from "./lazy-forms.ts";
import type { Question } from "./types.ts";

export { QA_CSS } from "./styles.ts";

export interface QaContext {
  readonly locale?: string | null;
  readonly api: StorefrontApi;
  readonly productId: string;
  readonly questions: readonly Question[];
  /** The merchant's verified-badge toggle. A buyer answer shows no badge when it is off. */
  readonly showVerified: boolean;
  onAsked(): void;
}

export function buildQa(ctx: QaContext): HTMLElement {
  const [before, after] = t("qa_asked", "Asked by {name}").split("{name}");
  const anonymous = t("qa_anonymous", "Anonymous");
  const store = t("qa_store", "Store");
  const buyer = t("verified_buyer", "Verified Buyer");
  const slot = h("div");
  const toggle = h(
    "button",
    { type: "button", class: "ar-btn", "aria-expanded": "false" },
    t("ask_question", "Ask a question"),
  );
  const note = h("p", { class: "ar-muted", role: "status" });
  const root = h(
    "div",
    { class: "ar-qa", part: "qa" },
    h("div", { class: "ar-row" }, h("h2", null, t("questions", "Questions and answers")), toggle),
    note,
  );

  const list = ctx.questions.length
    ? ctx.questions.map((q) => {
        const date = q.submittedAt && formatDate(q.submittedAt, ctx.locale);
        return h(
          "article",
          { class: "ar-q", id: `question-${q.id}` },
          h("h3", { dir: "auto" }, q.body),
          h(
            "p",
            { class: "ar-muted" },
            before,
            h("bdi", null, q.authorDisplayName?.trim() || anonymous),
            after,
            date ? " " + t("qa_date", "on {date}").replace("{date}", date) : "",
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
                      { dir: "auto" },
                      a.authorDisplayName?.trim() ||
                        (a.authorKind === "merchant" ? store : anonymous),
                    ),
                    // Only an explicit `verified_buyer` earns the badge (FTC 16 CFR 465).
                    a.authorKind === "merchant" ||
                      (a.authorKind === "verified_buyer" && ctx.showVerified)
                      ? h(
                          "span",
                          { class: "ar-badge ar-badge-verified" },
                          a.authorKind === "merchant"
                            ? store === "Store"
                              ? "Seller"
                              : store
                            : buyer === "Verified Buyer"
                              ? "Buyer"
                              : buyer,
                        )
                      : null,
                  ),
                  h("p", { dir: "auto" }, a.body),
                ),
              )
            : h("p", { class: "ar-muted" }, t("qa_unanswered", "No answers yet.")),
        );
      })
    : h("p", { class: "ar-empty" }, t("qa_none", "No questions yet."));
  root.append(h("div", null, list), slot);

  const closeForm = () => {
    slot.replaceChildren();
    toggle.setAttribute("aria-expanded", "false");
  };

  // The form loads on the first click in the storefront build (see lazy-forms.ts).
  toggle.addEventListener("click", () => {
    if (toggle.getAttribute("aria-expanded") === "true") return closeForm();
    if (toggle.getAttribute("aria-busy")) return;
    toggle.setAttribute("aria-busy", "true");
    slot.replaceChildren();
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
        note.textContent = t("qa_load_error", "The question form could not load. Try again.");
      },
    );
  });
  return root;
}
