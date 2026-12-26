import { REPORT_REASONS } from "./api.ts";
import { t } from "./i18n.ts";
import { h } from "./dom.ts";

export function openReport(wrap: HTMLElement, report: (reason: string) => Promise<void>): void {
  const select = h(
    "select",
    { "aria-label": t("report_prompt", "Why are you reporting this review?") },
    REPORT_REASONS.map(([value, label]) => h("option", { value }, t(`report_${value}`, label))),
  );
  const send = h(
    "button",
    { type: "button", class: "ar-link", part: "report-submit" },
    t("report_submit", "Send report"),
  );
  const form = h(
    "span",
    { class: "ar-report", role: "group", "aria-label": t("report_group", "Report review") },
    select,
    send,
  );
  send.addEventListener("click", async () => {
    send.disabled = true;
    try {
      await report(select.value);
      wrap.replaceChildren(
        h("span", { role: "status" }, t("report_sent", "Thanks. We will look at this review.")),
      );
    } catch {
      send.disabled = false;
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
