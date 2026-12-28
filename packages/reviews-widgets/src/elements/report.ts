import { REPORT_REASONS } from "./api.ts";
import { t } from "./i18n.ts";
import { h } from "./dom.ts";

export function openReport(wrap: HTMLElement, report: (reason: string) => Promise<void>): void {
  const prompt = t("report_prompt", "Why are you reporting this?");
  const select = h(
    "select",
    { "aria-label": prompt },
    REPORT_REASONS.map(([value, label]) => h("option", { value }, t(`report_${value}`, label))),
  );
  const send = h(
    "button",
    { type: "button", class: "ar-btn ar-btn-primary", part: "report-submit" },
    t("report_submit", "Send report"),
  );
  const opener = wrap.querySelector("button")!;
  const cancel = h(
    "button",
    {
      type: "button",
      class: "ar-link",
      part: "report-cancel",
      onClick: () => {
        opener.removeAttribute("aria-busy");
        wrap.replaceChildren(opener);
        opener.focus();
      },
    },
    t("qa_cancel", "Cancel"),
  );
  const form = h(
    "span",
    { class: "ar-report", role: "group", "aria-label": t("report_group", "Report review") },
    h(
      "style",
      null,
      `.ar-card-foot>span:has(.ar-report){flex-basis:100%;min-width:0}
      .ar-report{display:flex;flex-wrap:wrap;align-items:center;gap:12px;color:var(--_text)}
      .ar-report label{width:100%;display:grid;gap:6px;font-size:13px;line-height:18px;font-weight:500}
      .ar-report select{width:100%;min-width:0;height:36px;font-size:14px;font-weight:400;border:1px solid var(--_border);border-radius:6px;background:var(--_bg)}
      .ar-report .ar-btn{min-height:32px;padding:6px 12px;font-size:13px;line-height:18px;font-weight:500}`,
    ),
    h("label", null, prompt, select),
    send,
    cancel,
  );
  send.addEventListener("click", async () => {
    send.disabled = cancel.disabled = true;
    try {
      await report(select.value);
      wrap.replaceChildren(
        h("span", { role: "status", class: "ar-reported" }, t("report_sent", "Report received")),
      );
    } catch {
      send.disabled = cancel.disabled = false;
      wrap.replaceChildren(
        form,
        h("span", { role: "alert" }, t("report_error", "Could not send. Try again.")),
      );
    }
  });
  const focused = wrap.matches(":focus-within");
  wrap.replaceChildren(form);
  if (focused) select.focus();
}
