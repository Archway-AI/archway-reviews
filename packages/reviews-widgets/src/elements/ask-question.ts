// The inline Ask-a-Question form in the Q&A panel. The storefront build ships it in the forms
// chunk that loads on first use (see lazy-forms.ts).

import { askQuestion, type StorefrontApi } from "./api.ts";
import { h } from "./dom.ts";
import { t } from "./i18n.ts";
import { FORM_CSS, field, focusFirst, honeypot, isEmail, type Field } from "./form.ts";

/** The API refuses a shorter question (src/domain/qa-and-ai.ts). */
const MIN_QUESTION_LENGTH = 8;

export interface AskQuestionContext {
  readonly api: StorefrontApi;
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
  const question = h("textarea", { dir: "auto", class: "ar-in", maxlength: "1000" });
  const name = h("input", {
    type: "text",
    dir: "auto",
    class: "ar-in",
    autocomplete: "name",
    maxlength: "100",
  });
  const email = h("input", { type: "email", dir: "ltr", class: "ar-in", autocomplete: "email" });
  const questionField = field(t("qa_body", "Your question (required)"), question, {
    hint: t(
      "qa_public_hint",
      "Up to 1,000 characters. Your question may be public. Leave out personal details.",
    ),
  });
  const emailField = field(t("qa_email", "Email (optional)"), email, {
    hint: t("qa_email_hint", "Optional. It is kept private and never shown."),
  });
  const trap = honeypot();
  const alert = h("div");
  const send = h(
    "button",
    { type: "submit", class: "ar-btn ar-btn-primary" },
    t("qa_submit", "Submit question"),
  );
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
    t("qa_cancel", "Cancel"),
  );
  const form = h(
    "form",
    { class: "ar-ask", novalidate: true, "aria-label": t("ask_question", "Ask a question") },
    h("style", null, FORM_CSS),
    questionField.el,
    field(t("qa_name", "Name (optional)"), name, {
      hint: t("qa_name_hint", "Leave this blank to hide your name from shoppers."),
    }).el,
    emailField.el,
    trap.el,
    alert,
    h("div", { class: "ar-act" }, send, cancel),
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
    // The public endpoint accepts a single line. Keep the editable draft intact.
    const asked = question.value.trim().replace(/[\r\n]+/g, " ");
    const checks: [Field, string | null][] = [
      [
        questionField,
        !asked
          ? t("qa_required", "Write your question.")
          : asked.length < MIN_QUESTION_LENGTH
            ? t("qa_short", "Your question needs at least {min} characters.").replace(
                "{min}",
                String(MIN_QUESTION_LENGTH),
              )
            : null,
      ],
      [
        emailField,
        !email.value.trim() || isEmail(email.value.trim())
          ? null
          : t("qa_email_error", "Enter a valid email address."),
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
      await askQuestion(ctx.api, ctx.productId, {
        ...(submissionId ? { submissionId } : {}),
        body: asked,
        authorDisplayName: name.value.trim(),
        email: email.value.trim(),
        website: trap.input.value,
      });
    } catch (error) {
      setPending(false);
      const status = error instanceof Error && "status" in error ? error.status : null;
      alert.replaceChildren(
        h(
          "p",
          { class: "ar-err", role: "alert" },
          status === 422 || status === 400
            ? t(
                "qa_invalid",
                "Check your question and name. Remove any email addresses from these fields.",
              )
            : status === 409
              ? t(
                  "qa_conflict",
                  "This submission conflicts with a previous question. Check before starting another.",
                )
              : t("qa_retry", "We could not confirm your question. Try again in this form."),
        ),
      );
      return;
    }
    const restoreFocus = form.matches(":focus-within");
    toggle.disabled = false;
    const received = t(
      "qa_received",
      "Question received. The store checks it before it can appear.",
    );
    const split = received.indexOf(". ") + 1;
    slot.replaceChildren(
      h(
        "p",
        { class: "ar-empty", role: "status" },
        h("strong", null, received.slice(0, split)),
        received.slice(split),
      ),
    );
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus();
    ctx.onAsked();
  }

  slot.replaceChildren(form);
  question.focus();
}
