// Form pieces shared by the Write-a-Review modal and the Ask-a-Question form. Both ship in the
// forms chunk (see lazy-forms.ts), and each puts FORM_CSS into the shadow root with its form.

import { h } from "./dom.ts";

export const FORM_CSS = `
.ar-form{display:grid;gap:.9rem}
.ar-f{display:grid;gap:.3rem;margin:0;padding:0;border:0;min-width:0}
.ar-f label,.ar-f legend{font-weight:600;padding:0}
textarea.ar-in{min-height:6rem;resize:vertical}
[aria-invalid=true].ar-in{border:2px solid var(--ar-error,var(--_accent))}
.ar-err{margin:0;font-size:.85rem;font-weight:600;color:var(--ar-error,var(--_text))}
.ar-act{display:flex;flex-wrap:wrap;gap:.5rem;justify-content:flex-end}
`;

export const isEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

export interface Field {
  readonly el: HTMLElement;
  readonly control: HTMLElement;
  /** Shows an inline `role=alert` message under the field, or clears it with null. */
  error(message: string | null): void;
}

let uid = 0;

/** A labelled control (or a fieldset with a legend for a group) with inline error support. */
export function field(
  label: string,
  control: HTMLElement,
  options: { hint?: string; group?: boolean } = {},
): Field {
  const id = `ar-f${++uid}`;
  if (!options.group) control.id = id;
  const el = h(
    options.group ? "fieldset" : "div",
    { class: "ar-f" },
    options.group ? h("legend", null, label) : h("label", { for: id }, label),
    control,
    options.hint ? h("span", { class: "ar-muted ar-hint" }, options.hint) : null,
  );
  let alert: HTMLElement | null = null;
  return {
    el,
    control,
    error(message) {
      alert?.remove();
      alert = null;
      control.removeAttribute("aria-invalid");
      if (message) {
        alert = h("p", { class: "ar-err", role: "alert" }, message);
        control.setAttribute("aria-invalid", "true");
        el.append(alert);
      }
    },
  };
}

export function focusFirst(control: HTMLElement): void {
  const target = control.matches("input,select,textarea,button")
    ? control
    : control.querySelector<HTMLElement>("input,select,textarea,button");
  target?.focus();
}

/** Visually hidden trap field. Real shoppers never reach or fill it; bots usually do. */
export function honeypot(): { el: HTMLElement; input: HTMLInputElement } {
  const input = h("input", {
    type: "text",
    name: "website",
    tabindex: "-1",
    autocomplete: "off",
    "aria-hidden": "true",
  });
  return { el: h("div", { class: "ar-sr", "aria-hidden": "true" }, input), input };
}
