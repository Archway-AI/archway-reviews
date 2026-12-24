// The Write-a-Review modal for <archway-reviews>. It lives inside the hub's shadow root, so it
// shares the theme tokens. Esc, overlay click and the close button close it, Tab stays inside it,
// and focus goes back to the button that opened it. Also exports the small form helpers the
// Ask-a-Question form reuses.

import { MEDIA_LIMITS, type ReviewsApi } from "./api.ts";
import { h, icon, ICONS, stars, wrapTab } from "./dom.ts";
import {
  scaleTexts,
  type CustomAnswer,
  type CustomQuestion,
  type Star,
  type StarShape,
} from "./types.ts";

export const FORM_CSS = `
.ar-ov{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(0px,3vw,24px);background:var(--_overlay)}
dialog.ar-ov{width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;color:inherit}
dialog.ar-ov::backdrop{background:none}
.ar-dlg{position:relative;display:grid;gap:1rem;width:min(560px,100%);max-height:100%;overflow:auto;padding:1.25rem;border-radius:var(--_radius);background:var(--_bg);color:var(--_text);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.ar-dlg h2{margin:0;font-size:1.2rem;padding-right:2.5rem}
.ar-x{position:absolute;top:.6rem;right:.6rem}
.ar-form{display:grid;gap:.9rem}
.ar-f{display:grid;gap:.3rem;margin:0;padding:0;border:0;min-width:0}
.ar-f label,.ar-f legend{font-weight:600;padding:0}
.ar-in{width:100%;min-height:40px;padding:.5rem .7rem;border:1px solid var(--_border);border-radius:calc(var(--_radius) - 2px);background:var(--_bg)}
textarea.ar-in{min-height:6rem;resize:vertical}
[aria-invalid=true].ar-in{border:2px solid var(--ar-error,var(--_accent))}
.ar-hint{font-size:.82rem}
.ar-err{margin:0;font-size:.85rem;font-weight:600;color:var(--ar-error,var(--_text))}
.ar-pick{display:flex;gap:.15rem}
.ar-pick button{padding:.1rem;border:0;background:none;color:var(--_star-empty);line-height:0;border-radius:6px}
.ar-pick button.on{color:var(--_star)}
.ar-opts{display:flex;flex-wrap:wrap;gap:.4rem .9rem}
.ar-opts label{font-weight:400;display:inline-flex;gap:.35rem;align-items:center}
.ar-files{list-style:none;margin:0;padding:0;display:grid;gap:.4rem}
.ar-files li{display:flex;align-items:center;gap:.5rem;min-width:0;overflow-wrap:anywhere}
.ar-files img{width:44px;height:44px;object-fit:cover;border-radius:6px}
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

/** The focused element inside a shadow root. Some DOMs throw when the page focus is detached. */
export function activeIn(root: ShadowRoot): Element | null {
  try {
    return root.activeElement;
  } catch {
    return null;
  }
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

const RATING_LABELS = ["Poor", "Fair", "Good", "Very good", "Excellent"];

function picker(shape: StarShape, onPick: (n: number) => void) {
  let value = 0;
  const buttons = [1, 2, 3, 4, 5].map((n) => {
    const button = h(
      "button",
      {
        type: "button",
        role: "radio",
        "aria-label": `${n} star${n > 1 ? "s" : ""}: ${RATING_LABELS[n - 1]}`,
      },
      stars(5, { size: 30, shape }).querySelector<SVGElement>("svg"),
    );
    button.addEventListener("click", () => pick(n));
    button.addEventListener("keydown", (event) => {
      const step =
        event.key === "ArrowRight" || event.key === "ArrowUp"
          ? 1
          : event.key === "ArrowLeft" || event.key === "ArrowDown"
            ? -1
            : 0;
      if (!step) return;
      event.preventDefault();
      const next = ((n - 1 + step + 5) % 5) + 1;
      pick(next);
      buttons[next - 1]?.focus();
    });
    return button;
  });
  const el = h(
    "div",
    { class: "ar-pick", role: "radiogroup", "aria-label": "Your rating (required)" },
    buttons,
  );
  const paint = () =>
    buttons.forEach((button, i) => {
      const n = i + 1;
      button.setAttribute("aria-checked", String(value === n));
      button.setAttribute("tabindex", (value ? value === n : n === 1) ? "0" : "-1");
      button.classList.toggle("on", n <= value);
    });
  function pick(n: number) {
    value = n;
    paint();
    onPick(n);
  }
  paint();
  return { el, value: () => value };
}

interface AskedQuestion {
  readonly f: Field;
  readonly q: CustomQuestion;
  /** The answer in the API's type, or null when unanswered. */
  value(): CustomAnswer | null;
  /** Why the answer cannot be sent, or null. */
  problem(): string | null;
}

/**
 * One radio group (scale, single choice, profile attribute) or checkbox group (multi choice). A
 * scale's choices read as the API stores them, from the low label through the mid to the high.
 */
function customQuestion(q: CustomQuestion): AskedQuestion {
  const multi = q.kind === "multi_choice";
  const choices =
    q.kind === "scale_1_5" ? scaleTexts(q.lowLabel, q.midLabel, q.highLabel) : q.options;
  const inputs = choices.map((text, i) =>
    h("input", {
      type: multi ? "checkbox" : "radio",
      name: `cq-${q.attributeKey}`,
      value: q.kind === "scale_1_5" ? i + 1 : text,
    }),
  );
  const box = h(
    "div",
    { class: "ar-opts" },
    inputs.map((input, i) => h("label", null, input, choices[i])),
  );
  const picked = () => inputs.filter((input) => input.checked).map((input) => input.value);
  return {
    q,
    f: field(q.label + (q.required ? " (required)" : ""), box, {
      group: true,
      ...(q.helpText ? { hint: q.helpText } : {}),
    }),
    value() {
      const [first] = picked();
      if (first === undefined) return null;
      return multi ? picked() : q.kind === "scale_1_5" ? Number(first) : first;
    },
    problem() {
      const n = picked().length;
      if (!n) return q.required ? "Answer this question." : null;
      return q.kind === "multi_choice" && n > q.maxSelections
        ? `Choose up to ${q.maxSelections}.`
        : null;
    },
  };
}

export interface WriteReviewContext {
  readonly api: ReviewsApi;
  readonly productId: string;
  readonly productName: string | null;
  readonly shape: StarShape;
  /** Shadow root of the hub; the modal is appended here. */
  readonly host: ShadowRoot;
  /** Gets focus back when the modal closes. */
  readonly opener: HTMLElement;
  onSubmitted(detail: { state: "published" | "pending"; reviewId: string | null }): void;
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

/** Opens the modal and returns a function that closes it. */
export function openWriteReview(ctx: WriteReviewContext): (restoreFocus?: boolean) => void {
  const { api, productId, host } = ctx;
  let rating = 0;
  let files: File[] = [];
  const urls: string[] = [];

  const pick = picker(ctx.shape, (n) => {
    rating = n;
    ratingField.error(null);
  });
  const ratingField = field("Your rating (required)", pick.el, { group: true });
  const title = h("input", { type: "text", class: "ar-in", maxlength: "120" });
  const body = h("textarea", { class: "ar-in", maxlength: "5000" });
  const name = h("input", { type: "text", class: "ar-in", autocomplete: "name" });
  const email = h("input", { type: "email", class: "ar-in", autocomplete: "email" });
  const fileInput = h("input", {
    type: "file",
    class: "ar-in",
    accept: "image/*,video/*",
    multiple: true,
  });
  const fileList = h("ul", { class: "ar-files" });
  const bodyField = field("Your review (required)", body);
  const nameField = field("Display name (required)", name);
  const emailField = field("Email (required)", email, {
    hint: "Used to confirm your purchase. It is never shown.",
  });
  const mediaField = field(`Photos or videos (up to ${MEDIA_LIMITS.maxFiles})`, fileInput);
  const trap = honeypot();
  const questions = h("div", { class: "ar-form" });
  const custom: AskedQuestion[] = [];
  const formAlert = h("div");
  const send = h("button", { type: "submit", class: "ar-btn ar-btn-primary" }, "Submit review");

  const paintFiles = () => {
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    fileList.replaceChildren(
      ...files.map((file) => {
        const preview = file.type.startsWith("image/") && typeof URL.createObjectURL === "function";
        const img = preview ? h("img", { alt: "" }) : null;
        if (img) {
          // A blob URL we created from the shopper's own file; dom.ts guards cover remote URLs.
          const url = URL.createObjectURL(file);
          urls.push(url);
          img.setAttribute("src", url);
        }
        return h(
          "li",
          null,
          img,
          h("span", null, file.name),
          h(
            "button",
            {
              type: "button",
              class: "ar-link",
              "aria-label": `Remove ${file.name}`,
              onClick: () => {
                files = files.filter((f) => f !== file);
                paintFiles();
              },
            },
            "Remove",
          ),
        );
      }),
    );
  };
  fileInput.addEventListener("change", () => {
    const problems: string[] = [];
    files = [];
    for (const file of Array.from(fileInput.files ?? [])) {
      const video = file.type.startsWith("video/");
      const limit = video ? MEDIA_LIMITS.maxVideoBytes : MEDIA_LIMITS.maxImageBytes;
      if (!video && !file.type.startsWith("image/")) {
        problems.push(`${file.name} is not a photo or video.`);
      } else if (file.size > limit) {
        problems.push(`${file.name} is too large. The limit is ${megabytes(limit)}.`);
      } else if (files.length >= MEDIA_LIMITS.maxFiles) {
        problems.push(
          `You can add up to ${MEDIA_LIMITS.maxFiles} files. ${file.name} was skipped.`,
        );
      } else {
        files.push(file);
      }
    }
    mediaField.error(problems.length ? problems.join(" ") : null);
    paintFiles();
  });

  const heading = h("h2", { id: "ar-wr-h" }, "Write a review");
  // A native modal <dialog> sits in the top layer, so an ancestor with `transform` (a theme's
  // slide-in animation) cannot clip it and Esc arrives as `cancel`. Without `showModal`, the
  // same markup is a fixed overlay that we trap focus in ourselves.
  const native = typeof document.createElement("dialog").showModal === "function";
  const label = {
    part: "write-review-dialog",
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": "ar-wr-h",
  };
  const dialog = h("div", { class: "ar-dlg", ...(native ? {} : label) });
  const overlay: HTMLElement = h(
    native ? "dialog" : "div",
    { class: "ar-ov", ...(native ? label : {}) },
    dialog,
  );
  const closeButton = h(
    "button",
    { type: "button", class: "ar-icon-btn ar-x", "aria-label": "Close" },
    icon(ICONS.close, 20),
  );

  let closed = false;
  const close = (restoreFocus = true) => {
    if (closed) return;
    closed = true;
    overlay.remove();
    document.removeEventListener("keydown", onKey);
    for (const url of urls) URL.revokeObjectURL(url);
    if (restoreFocus) ctx.opener.focus();
  };

  let lastKey: Event | null = null;
  function onKey(event: KeyboardEvent) {
    if (lastKey === event) return; // heard on the overlay and again on the document
    lastKey = event;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Tab") {
      const nodes = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button,input,select,textarea,a[href]:not([tabindex="-1"])',
        ),
      ).filter((el) => !el.matches(':disabled,[tabindex="-1"][type=text],[hidden]'));
      const active = activeIn(host);
      wrapTab(
        event,
        nodes.filter((el) => el.getAttribute("tabindex") !== "-1"),
        active && dialog.contains(active) ? active : null,
      );
    }
  }
  overlay.addEventListener("keydown", onKey);
  overlay.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });
  closeButton.addEventListener("click", () => close());

  // Custom questions load once, when the modal opens. A failure just means none are asked.
  const questionsReady = api
    .customQuestions(productId)
    .then((list) => {
      for (const q of list) {
        const asked = customQuestion(q);
        custom.push(asked);
        questions.append(asked.f.el);
      }
    })
    .catch(() => undefined);

  let sending = false;
  async function submit() {
    if (sending) return;
    // Lock before the first await, so a second click or Enter cannot start another send.
    sending = true;
    send.disabled = true;
    // Wait briefly for the custom questions. If they failed or hang, the shopper still submits.
    await Promise.race([questionsReady, new Promise((resolve) => setTimeout(resolve, 3000))]);
    const checks: [Field, string | null][] = [
      [ratingField, rating ? null : "Choose a star rating."],
      [bodyField, body.value.trim() ? null : "Write your review."],
      [nameField, name.value.trim() ? null : "Enter a display name."],
      [
        emailField,
        !email.value.trim()
          ? "Enter your email."
          : isEmail(email.value.trim())
            ? null
            : "Enter a valid email address.",
      ],
      ...custom.map((asked): [Field, string | null] => [asked.f, asked.problem()]),
    ];
    let first: Field | null = null;
    for (const [f, message] of checks) {
      f.error(message);
      if (message && !first) first = f;
    }
    if (first) {
      sending = send.disabled = false;
      return focusFirst(first.control);
    }

    send.textContent = "Sending…";
    formAlert.replaceChildren();
    const customAnswers: Record<string, CustomAnswer> = {};
    for (const asked of custom) {
      const answer = asked.value();
      if (answer !== null) customAnswers[asked.q.attributeKey] = answer;
    }
    let result;
    try {
      result = await api.submitReview({
        productId,
        rating: rating as Star,
        title: title.value.trim() || null,
        body: body.value.trim(),
        authorDisplayName: name.value.trim(),
        email: email.value.trim(),
        customAnswers,
        website: trap.input.value,
      });
    } catch {
      sending = send.disabled = false;
      send.textContent = "Submit review";
      formAlert.replaceChildren(
        h(
          "p",
          { class: "ar-err", role: "alert" },
          "We could not send your review. Please try again.",
        ),
      );
      return;
    }
    let failed = 0;
    if (result.reviewId) {
      for (const file of files) {
        try {
          await api.uploadReviewMedia(result.reviewId, file, result.uploadToken);
        } catch {
          failed++;
        }
      }
    }
    ctx.onSubmitted({ state: result.state, reviewId: result.reviewId });
    const done = h("button", { type: "button", class: "ar-btn ar-btn-primary" }, "Close");
    done.addEventListener("click", () => close());
    dialog.replaceChildren(
      closeButton,
      h("h2", { id: "ar-wr-h" }, "Thank you! Your review was submitted."),
      h(
        "p",
        { class: "ar-muted", role: "status" },
        result.state === "published"
          ? "Your review is now live."
          : "Reviews are checked before they are published.",
      ),
      h(
        "p",
        { class: "ar-err", role: "alert", hidden: !failed },
        failed ? "Some photos or videos could not be uploaded." : null,
      ),
      h("div", { class: "ar-act" }, done),
    );
    done.focus();
  }

  const form = h(
    "form",
    { class: "ar-form", novalidate: true },
    ratingField.el,
    field("Headline", title).el,
    bodyField.el,
    nameField.el,
    emailField.el,
    mediaField.el,
    fileList,
    questions,
    trap.el,
    formAlert,
    h(
      "div",
      { class: "ar-act" },
      h("button", { type: "button", class: "ar-btn", onClick: () => close() }, "Cancel"),
      send,
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });

  dialog.append(
    closeButton,
    heading,
    h("p", { class: "ar-muted", hidden: !ctx.productName }, ctx.productName),
    form,
  );
  host.append(overlay);
  if (native) (overlay as HTMLDialogElement).showModal();
  focusFirst(pick.el);
  return close;
}
