// The inline Ask-a-Question form in the Q&A panel. The storefront build ships it in the forms
// chunk that loads on first use (see lazy-forms.ts).

import type { ReviewsApi } from "./api.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";
import { FORM_CSS, field, focusFirst, honeypot, isEmail, type Field } from "./form.ts";

/** The API refuses a shorter question (src/domain/qa-and-ai.ts). */
const MIN_QUESTION_LENGTH = 8;

export interface AskQuestionContext {
  readonly api: ReviewsApi;
  readonly productId: string;
  /** The form goes here. */
  readonly slot: HTMLElement;
  /** The "Ask a question" button. Gets focus back on cancel. */
  readonly toggle: HTMLButtonElement;
  /** Empties the slot and collapses the toggle. */
  closeForm(): void;
  onAsked(): void;
}

/** Fills the slot with the form and focuses the question. */
export function openAskQuestion(ctx: AskQuestionContext): void {
  const { slot, toggle, closeForm } = ctx;
  // Keep the key in the form, never in browser storage or the public submission event.
  const submissionId = globalThis.crypto?.randomUUID?.();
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
  const cancel = h(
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
  );
  const form = h(
    "form",
    { class: "ar-ask", novalidate: true, "aria-label": t("ask_question", "Ask a question") },
    h("style", null, FORM_CSS),
    questionField.el,
    field("Name (optional)", name).el,
    emailField.el,
    trap.el,
    alert,
    h("div", { class: "ar-act" }, cancel, send),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });

  function setPending(pending: boolean) {
    // Keep one form and the submitted values until the request settles.
    if (pending && send.matches(":focus")) question.focus({ preventScroll: true });
    send.disabled = cancel.disabled = toggle.disabled = pending;
    question.readOnly = name.readOnly = email.readOnly = pending;
    form.setAttribute("aria-busy", String(pending));
  }

  async function submit() {
    if (send.disabled) return;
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
        !email.value.trim() || isEmail(email.value.trim()) ? null : "Enter a valid email address.",
      ],
    ];
    let first: Field | null = null;
    for (const [f, message] of checks) {
      f.error(message);
      if (message && !first) first = f;
    }
    if (first) return focusFirst(first.control);
    // Lock before the first await, so a second click or Enter cannot send it twice.
    setPending(true);
    alert.replaceChildren();
    try {
      await ctx.api.askQuestion(ctx.productId, {
        ...(submissionId ? { submissionId } : {}),
        body: asked,
        authorDisplayName: name.value.trim(),
        email: email.value.trim(),
        website: trap.input.value,
      });
    } catch (error) {
      setPending(false);
      alert.replaceChildren(
        h(
          "p",
          { class: "ar-err", role: "alert" },
          error instanceof Error && "status" in error && error.status === 409
            ? "This submission conflicts with a previous question. Check before starting another."
            : "We could not confirm your question. Try again in this form.",
        ),
      );
      return;
    }
    const restoreFocus = form.matches(":focus-within");
    toggle.disabled = false;
    slot.replaceChildren(
      h(
        "p",
        { class: "ar-empty", role: "status" },
        "Thanks! Your question will appear once it is answered.",
      ),
    );
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus();
    ctx.onAsked();
  }

  slot.replaceChildren(form);
  question.focus();
}
