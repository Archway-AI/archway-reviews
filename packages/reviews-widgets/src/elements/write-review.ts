// The Write-a-Review modal for <archway-reviews>. It lives inside the hub's shadow root, so it
// shares the theme tokens. Esc, overlay click and the close button close it, Tab stays inside it,
// and focus goes back to the button that opened it. The storefront build ships it in the forms
// chunk that loads on first use (see lazy-forms.ts).

import { customQuestions, submitReview, uploadReviewMedia, type StorefrontApi } from "./api.ts";
import { activeIn, h, icon, ICONS, stars, wrapTab } from "./dom.ts";
import { t } from "./i18n.ts";
import { FORM_CSS, field, focusFirst, honeypot, isEmail, type Field } from "./form.ts";
import {
  scaleTexts,
  type CustomAnswer,
  type CustomQuestion,
  type Star,
  type StarShape,
} from "./types.ts";

/** Modal-only styles. They ship with this chunk and go into the shadow root with the modal. */
const WRITER_CSS = `
.ar-ov{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(0px,3vw,24px);background:var(--_overlay)}
dialog.ar-ov{width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;color:inherit}
dialog.ar-ov::backdrop{background:none}
.ar-dlg{font-size:14px;line-height:20px;position:relative;display:grid;gap:.75rem;width:min(560px,100%);max-height:100%;overflow:auto;padding:1.25rem;border-radius:var(--_radius);background:var(--_bg);color:var(--_text);box-shadow:0 12px 40px rgba(0,0,0,.35)}
.ar-dlg .ar-btn{min-height:32px;padding:6px 12px;font-size:13px;line-height:18px;font-weight:500}
.ar-dlg .ar-empty{font-size:13px;line-height:18px}
.ar-dlg .ar-empty strong{font-weight:600;color:var(--_text)}
.ar-dlg .ar-act{padding:1rem 1.25rem;margin:0 -1.25rem -1.25rem;background:var(--_surface);border-top:1px solid var(--_border)}
.ar-dlg .ar-empty::before{content:"⚠";color:var(--ar-error,#df3939);margin-inline-end:.5rem}
.ar-dlg>p{margin:0}
.ar-dlg h2{margin:0;font-size:18px;line-height:24px;font-weight:600;padding-inline-end:2.5rem}
.ar-x{position:absolute;top:.6rem;inset-inline-end:.6rem}
.ar-pick{display:flex;gap:.15rem}
.ar-pick button{padding:.1rem;border:0;background:none;color:var(--_star-empty);line-height:0;border-radius:6px}
.ar-pick button.on{color:var(--_star)}
.ar-opts{display:flex;flex-wrap:wrap;gap:.4rem .9rem}
.ar-opts label{font-weight:400;display:inline-flex;gap:.35rem;align-items:center}
.ar-files{list-style:none;margin:0;padding:0;display:grid;gap:.4rem}
.ar-files li{font-size:13px;line-height:18px;color:var(--_muted);display:flex;align-items:center;gap:.5rem;min-width:0;overflow-wrap:anywhere}
.ar-files img{width:44px;height:44px;object-fit:cover;border-radius:6px}
`;

const RATING_LABELS = ["Poor", "Fair", "Okay", "Good", "Excellent"];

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
    { class: "ar-pick", role: "radiogroup", "aria-label": t("wr_rating", "Your rating") },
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
  if (q.kind === "profile_attribute") {
    const menu = h(
      "select",
      { class: "ar-in", name: "cq-" + q.attributeKey, "aria-required": String(q.required) },
      h("option", { value: "" }, "Choose…"),
      q.options.map((text) => h("option", { value: text }, text)),
    );
    return {
      q,
      f: field(q.label + (q.required ? "" : " (optional)"), menu, { hint: q.helpText ?? "" }),
      value: () => menu.value || null,
      problem: () =>
        q.required && !menu.value ? t("wr_need_answer", "Answer this question.") : null,
    };
  }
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
    f: field(q.label + (q.required ? "" : " (optional)"), box, {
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
      if (!n) return q.required ? t("wr_need_answer", "Answer this question.") : null;
      return q.kind === "multi_choice" && n > q.maxSelections
        ? `Choose up to ${q.maxSelections}.`
        : null;
    },
  };
}

export interface WriteReviewContext {
  readonly api: StorefrontApi;
  readonly productId: string;
  readonly productName: string | null;
  readonly shape: StarShape;
  /** Shadow root of the hub; the modal is appended here. */
  readonly host: ShadowRoot;
  /** Gets focus back when the modal closes. */
  readonly opener: HTMLElement;
  /** Offer video uploads (`allow-video` on the hub). Photos only otherwise. */
  readonly allowVideo?: boolean;
  onSubmitted(detail: { state: "published" | "pending"; reviewId: string | null }): void;
}

/** Upload limits the form enforces before sending. The API enforces its own. */
const MEDIA_LIMITS = {
  maxPhotos: 5,
  maxVideos: 1,
  maxImageBytes: 10 * 1024 * 1024,
  maxVideoBytes: 50 * 1024 * 1024,
} as const;

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

// The types the API stores. Naming them (not `image/*`) makes iOS convert HEIC photos to JPEG.
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const VIDEO_TYPES = ["video/mp4", "video/quicktime", "video/webm"];

/** Opens the modal and returns a function that closes it. */
export function openWriteReview(ctx: WriteReviewContext): (restoreFocus?: boolean) => void {
  const { api, productId, host } = ctx;
  let rating = 0;
  let files: File[] = [];
  const urls: string[] = [];

  const word = h("output", { class: "ar-muted" });
  const pick = picker(ctx.shape, (n) => {
    word.textContent = RATING_LABELS[n - 1] ?? "";
    rating = n;
    ratingField.error(null);
  });
  pick.el.setAttribute("aria-required", "true");
  const ratingField = field(t("wr_rating", "Your rating"), pick.el, { group: true });
  pick.el.after(word);
  const title = h("input", { type: "text", class: "ar-in", maxlength: "120" });
  const body = h("textarea", { class: "ar-in", maxlength: "5000" });
  const name = h("input", { type: "text", class: "ar-in", autocomplete: "name" });
  const email = h("input", { type: "email", class: "ar-in", autocomplete: "email" });
  const fileInput = h("input", {
    type: "file",
    hidden: true,
    accept: [...IMAGE_TYPES, ...(ctx.allowVideo ? VIDEO_TYPES : [])].join(),
    multiple: true,
  });
  const fileList = h("ul", { class: "ar-files" });
  body.setAttribute("aria-required", "true");
  const bodyField = field(t("wr_body", "Your review"), body);
  name.setAttribute("aria-required", "true");
  const nameField = field(t("wr_name", "Display name (required)"), name);
  email.setAttribute("aria-required", "true");
  // Honest about what the address does: it stays private, and it alone verifies nothing.
  const emailField = field(t("wr_email", "Email (required)"), email, {
    hint: t(
      "wr_email_hint",
      "Kept private and never shown. Adding it does not by itself mark your review as verified.",
    ),
  });
  const mediaField = field(
    ctx.allowVideo ? t("wr_media", "Photos or video (optional)") : "Photos (optional)",
    fileInput,
    {
      hint: `JPEG, PNG or WebP. Up to ${MEDIA_LIMITS.maxPhotos} photos, ${megabytes(MEDIA_LIMITS.maxImageBytes)} each${ctx.allowVideo ? `, and ${MEDIA_LIMITS.maxVideos} video (MP4, MOV or WebM), ${megabytes(MEDIA_LIMITS.maxVideoBytes)}` : ""}.`,
    },
  );
  const trap = honeypot();
  const questions = h("div", { class: "ar-form" });
  const custom: AskedQuestion[] = [];
  const formAlert = h("div");
  const submitLabel = t("wr_submit", "Submit review");
  const send = h("button", { type: "submit", class: "ar-btn ar-btn-primary" }, submitLabel);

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
            "span",
            { class: "ar-muted", style: "margin-inline-start:auto" },
            h("span", { "aria-hidden": "true" }, "● "),
            "Ready",
          ),
          h(
            "button",
            {
              type: "button",
              class: "ar-link",
              "aria-label": `${t("wr_remove", "Remove")} ${file.name}`,
              onClick: () => {
                files = files.filter((f) => f !== file);
                paintFiles();
              },
            },
            t("wr_remove", "Remove"),
          ),
        );
      }),
    );
  };
  // Each pick adds to the files already chosen, up to the limits; "Remove" takes one away.
  fileInput.addEventListener("change", () => {
    const problems: string[] = [];
    for (const file of Array.from(fileInput.files ?? [])) {
      const video = VIDEO_TYPES.includes(file.type);
      const limit = video ? MEDIA_LIMITS.maxVideoBytes : MEDIA_LIMITS.maxImageBytes;
      if (files.some((f) => f.name === file.name && f.size === file.size)) continue;
      if (video ? !ctx.allowVideo : !IMAGE_TYPES.includes(file.type)) {
        problems.push(
          `${file.name} is not a supported ${ctx.allowVideo ? "photo or video" : "photo"} type.`,
        );
      } else if (file.size > limit) {
        problems.push(`${file.name} is too large. The limit is ${megabytes(limit)}.`);
      } else if (
        files.filter((f) => f.type.startsWith("video/") === video).length >=
        (video ? MEDIA_LIMITS.maxVideos : MEDIA_LIMITS.maxPhotos)
      ) {
        problems.push(
          `You can add up to ${video ? MEDIA_LIMITS.maxVideos + " video" : MEDIA_LIMITS.maxPhotos + " photos"}. ${file.name} was skipped.`,
        );
      } else {
        files.push(file);
      }
    }
    // Clear the picker so choosing the same file again fires `change`.
    fileInput.value = "";
    mediaField.error(problems.length ? problems.join(" ") : null);
    paintFiles();
  });

  const heading = h("h2", { id: "ar-wr-h" }, t("write_review", "Write a review"));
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
  const subject = [ctx.productName, ctx.host.host.getAttribute("store-name")]
    .filter(Boolean)
    .join(" · ");
  const dialog = h("div", { class: "ar-dlg", ...(native ? {} : label) });
  const overlay: HTMLElement = h(
    native ? "dialog" : "div",
    { class: "ar-ov", ...(native ? label : {}) },
    dialog,
  );
  const closeButton = h(
    "button",
    { type: "button", class: "ar-icon-btn ar-x", "aria-label": t("close", "Close") },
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
  const questionsReady = customQuestions(api, productId)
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
      [ratingField, rating ? null : t("wr_need_rating", "Choose a star rating.")],
      [bodyField, body.value.trim() ? null : t("wr_need_body", "Write your review.")],
      [nameField, name.value.trim() ? null : t("wr_need_name", "Enter a display name.")],
      [
        emailField,
        !email.value.trim()
          ? t("wr_need_email", "Enter your email.")
          : isEmail(email.value.trim())
            ? null
            : t("qa_email_error", "Enter a valid email address."),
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
      result = await submitReview(api, {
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
      send.textContent = submitLabel;
      formAlert.replaceChildren(
        h(
          "p",
          { class: "ar-err", role: "alert" },
          t("wr_error", "We could not send your review. Please try again."),
        ),
      );
      return;
    }
    let failed = 0;
    if (result.reviewId) {
      for (const file of files) {
        try {
          await uploadReviewMedia(api, result.reviewId, file, result.uploadToken);
        } catch {
          failed++;
        }
      }
    }
    ctx.onSubmitted({ state: result.state, reviewId: result.reviewId });
    const done = h(
      "button",
      { type: "button", class: "ar-btn ar-btn-primary" },
      t("close", "Close"),
    );
    done.addEventListener("click", () => close());
    dialog.replaceChildren(
      closeButton,
      h("h2", { id: "ar-wr-h" }, t("wr_thanks", "Thank you. We received your review.")),
      h("p", { class: "ar-muted" }, subject),
      h(
        "p",
        { class: "ar-muted", role: "status" },
        result.state === "published"
          ? t("wr_live", "Your review is now live.")
          : t("wr_pending", "Reviews are checked before they are published."),
      ),
      h(
        "p",
        { class: "ar-empty", role: "alert", hidden: !failed },
        failed
          ? h(
              "strong",
              null,
              failed === 1
                ? "One attachment could not be added."
                : "Some attachments could not be added.",
            )
          : null,
        failed ? " Your review is already saved." : null,
      ),
      h("div", { class: "ar-act" }, done),
    );
    done.focus();
  }

  const form = h(
    "form",
    { class: "ar-form", novalidate: true },
    ratingField.el,
    field(t("wr_headline", "Headline (optional)"), title, { hint: "Up to 120 characters." }).el,
    bodyField.el,
    nameField.el,
    emailField.el,
    questions,
    mediaField.el,
    fileList,
    h(
      "div",
      null,
      h(
        "button",
        { type: "button", class: "ar-btn", onClick: () => fileInput.click() },
        t("wr_choose", "Choose files"),
      ),
    ),
    trap.el,
    formAlert,
    h(
      "div",
      { class: "ar-act" },
      h(
        "button",
        { type: "button", class: "ar-btn", onClick: () => close() },
        t("qa_cancel", "Cancel"),
      ),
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
    h("p", { class: "ar-muted", hidden: !subject }, subject),
    form,
  );
  overlay.prepend(h("style", null, FORM_CSS + WRITER_CSS));
  host.append(overlay);
  if (native) (overlay as HTMLDialogElement).showModal();
  focusFirst(pick.el);
  return close;
}
