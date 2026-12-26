import { REPORT_REASONS } from "./api.ts";
import { h } from "./dom.ts";

export function openReport(wrap: HTMLElement, report: (reason: string) => Promise<void>): void {
  const select = h(
    "select",
    { "aria-label": "Why are you reporting this review?" },
    REPORT_REASONS.map(([value, label]) => h("option", { value }, label)),
  );
  const send = h(
    "button",
    { type: "button", class: "ar-link", part: "report-submit" },
    "Send report",
  );
  const form = h(
    "span",
    { class: "ar-report", role: "group", "aria-label": "Report review" },
    select,
    send,
  );
  send.addEventListener("click", async () => {
    send.disabled = true;
    try {
      await report(select.value);
      wrap.replaceChildren(h("span", { role: "status" }, "Thanks. We will look at this review."));
    } catch {
      send.disabled = false;
      wrap.replaceChildren(form, h("span", { role: "alert" }, "Could not send. Try again."));
    }
  });
  const focused = wrap.matches(":focus-within");
  wrap.replaceChildren(form);
  if (focused) select.focus();
}
