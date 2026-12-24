// The Questions & Answers panel for <archway-reviews>: published questions with their answers and
// an inline Ask-a-Question form.

import type { ReviewsApi } from "./api.ts";
import { formatDate, h } from "./dom.ts";
import { field, focusFirst, honeypot, isEmail, type Field } from "./write-review.ts";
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

/** The API refuses a shorter question (src/domain/qa-and-ai.ts). */
const MIN_QUESTION_LENGTH = 8;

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
    "Ask a question",
  );
  const root = h("div", { class: "ar-qa", part: "qa" }, h("div", null, toggle), slot);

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
                          a.authorKind === "merchant" ? "Store" : "Verified Buyer",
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

  toggle.addEventListener("click", () => {
    if (slot.firstChild) return closeForm();
    toggle.setAttribute("aria-expanded", "true");
    const question = h("textarea", { class: "ar-in", maxlength: "1000" });
    const name = h("input", { type: "text", class: "ar-in", autocomplete: "name" });
    const email = h("input", { type: "email", class: "ar-in", autocomplete: "email" });
    const questionField = field("Your question (required)", question);
    const emailField = field("Email (optional)", email, {
      hint: "We'll email you when it's answered",
    });
    const trap = honeypot();
    const alert = h("div");
    const send = h("button", { type: "submit", class: "ar-btn ar-btn-primary" }, "Submit question");
    const form = h(
      "form",
      { class: "ar-ask", novalidate: true, "aria-label": "Ask a question" },
      questionField.el,
      field("Name (optional)", name).el,
      emailField.el,
      trap.el,
      alert,
      h(
        "div",
        { class: "ar-act" },
        h(
          "button",
          {
            type: "button",
            class: "ar-btn",
            onClick: () => {
              closeForm();
              toggle.focus();
            },
          },
          "Cancel",
        ),
        send,
      ),
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void submit();
    });

    let sending = false;
    async function submit() {
      if (sending) return;
      const asked = question.value.trim();
      const checks: [Field, string | null][] = [
        [
          questionField,
          !asked
            ? "Write your question."
            : asked.length < MIN_QUESTION_LENGTH
              ? `Your question needs at least ${MIN_QUESTION_LENGTH} characters.`
              : null,
        ],
        [
          emailField,
          !email.value.trim() || isEmail(email.value.trim())
            ? null
            : "Enter a valid email address.",
        ],
      ];
      let first: Field | null = null;
      for (const [f, message] of checks) {
        f.error(message);
        if (message && !first) first = f;
      }
      if (first) return focusFirst(first.control);
      // Lock before the first await, so a second click or Enter cannot send it twice.
      sending = send.disabled = true;
      alert.replaceChildren();
      try {
        await ctx.api.askQuestion(ctx.productId, {
          body: asked,
          authorDisplayName: name.value.trim(),
          email: email.value.trim(),
          website: trap.input.value,
        });
      } catch {
        sending = send.disabled = false;
        alert.replaceChildren(
          h(
            "p",
            { class: "ar-err", role: "alert" },
            "We could not send your question. Please try again.",
          ),
        );
        return;
      }
      ctx.onAsked();
      slot.replaceChildren(
        h(
          "p",
          { class: "ar-empty", role: "status" },
          "Thanks! Your question will appear once it is answered.",
        ),
      );
      toggle.setAttribute("aria-expanded", "false");
    }

    slot.replaceChildren(form);
    question.focus();
  });
  return root;
}
