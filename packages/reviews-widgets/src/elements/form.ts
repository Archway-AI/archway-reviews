// Form pieces shared by the Write-a-Review modal and the Ask-a-Question form. Both ship in the
// forms chunk (see lazy-forms.ts), and each puts FORM_CSS into the shadow root with its form.

import { h } from "./dom.ts";

export const FORM_CSS = `
.ar-form{display:grid;gap:.9rem}
.ar-f{display:grid;gap:.3rem;margin:0;padding:0;border:0;min-width:0}
.ar-f label,.ar-f legend{font-size:13px;line-height:18px;font-weight:500;padding:0}
.ar-f:has(.ar-pick) legend,.ar-f:has(input[type=file]) label{font-size:14px;line-height:20px}
.ar-hint{font-size:13px;line-height:18px;color:var(--_dim)}
.ar-f:has(input[type=file]) .ar-hint{color:var(--_muted)}
.ar-hint:empty{position:absolute}
.ar-f output{font-size:13px;line-height:18px}
.ar-f output:empty{display:none}
textarea.ar-in{min-height:6rem;resize:vertical}
[aria-invalid=true].ar-in{border:2px solid var(--ar-error,var(--_accent))}
.ar-err{margin:0;font-size:.85rem;font-weight:600;color:var(--ar-error,var(--_text))}
.ar-ask{display:grid;gap:.9rem}
.ar-ask .ar-btn:not(.ar-btn-primary){color:var(--_muted)}
.ar-ask .ar-act{justify-content:start}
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
  if (!options.group && !control.id) control.id = id;
  const hintId = id + "-hint";
  const errorId = id + "-error";
  const el = h(
    options.group ? "fieldset" : "div",
    { class: "ar-f" },
    options.group ? h("legend", null, label) : h("label", { for: control.id }, label),
    control,
    options.hint ? h("span", { class: "ar-muted ar-hint", id: hintId }, options.hint) : null,
  );
  // Native choices use the fieldset. The star picker exposes its own radiogroup.
  const target = options.group && !control.hasAttribute("role") ? el : control;
  const originalInvalid = target.getAttribute("aria-invalid");
  const descriptions = [target.getAttribute("aria-describedby"), options.hint && hintId]
    .filter(Boolean)
    .join(" ");
  if (descriptions) target.setAttribute("aria-describedby", descriptions);
  let alert: HTMLElement | null = null;
  return {
    el,
    control,
    error(message) {
      alert?.remove();
      alert = null;
      if (message) {
        alert = h("p", { class: "ar-err", role: "alert", id: errorId }, message);
        el.append(alert);
      }
      const invalid = message ? "true" : originalInvalid;
      if (invalid === null) target.removeAttribute("aria-invalid");
      else target.setAttribute("aria-invalid", invalid);
      const ids = message ? [errorId, descriptions].filter(Boolean).join(" ") : descriptions;
      if (ids) target.setAttribute("aria-describedby", ids);
      else target.removeAttribute("aria-describedby");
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
