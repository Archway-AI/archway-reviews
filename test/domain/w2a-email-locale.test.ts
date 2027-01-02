import { describe, expect, it } from "vitest";
import {
  DEFAULT_EMAIL_TEMPLATE,
  VETTED_SOLICITATION_TEMPLATES,
  renderReviewRequestEmail,
  type ReviewRequestEmailInput,
} from "../../src/domain/email-template.ts";
import { EMAIL_STRINGS, SUPPORTED_LOCALES, localeDirection } from "../../src/domain/locales.ts";

function input(overrides: Partial<ReviewRequestEmailInput> = {}): ReviewRequestEmailInput {
  return {
    template: undefined,
    step: "first",
    storeName: "Fieldwork Goods",
    collectUrl: "https://reviews.example.com/v1/collect/tok_abc",
    items: [
      { productId: "mug-1", title: "Stoneware Mug", imageUrl: null },
      { productId: "tray-2", title: "Walnut Tray", imageUrl: null },
    ],
    incentiveDisclosure: "We send a thank-you coupon to every reviewer.",
    postalAddress: null,
    unsubscribeUrl: "https://reviews.example.com/v1/unsubscribe/one-click?token=u1",
    ...overrides,
  };
}

describe("review request email locale", () => {
  it("localizes the former default without rewriting a custom reminder", () => {
    // Without a reward: beside one, custom copy is replaced by the vetted preset (R43).
    const order = input({ incentiveDisclosure: null });
    const render = (reminderSubjectTemplate: string) =>
      renderReviewRequestEmail({
        ...order,
        template: { ...DEFAULT_EMAIL_TEMPLATE, reminderSubjectTemplate },
        step: "reminder",
        locale: "de",
      }).subject;
    expect(render("Quick reminder: share your review with {{storeName}}")).toBe(
      EMAIL_STRINGS.de.reminderSubject.replace("{{storeName}}", "Fieldwork Goods"),
    );
    expect(render("A personal note")).toBe("A personal note");
  });

  it("keeps English output when no locale is given, and for an explicit en", () => {
    const base = renderReviewRequestEmail(input());
    expect(base.subject).toBe("How was your order from Fieldwork Goods?");
    expect(base.html).toContain('<html lang="en" dir="ltr">');
    for (const text of [
      "How did we do?",
      "Share your honest feedback on your recent order.",
      "Write a review",
      "&#9734;",
      "About our thank-you reward",
      "You are receiving this because you ordered from Fieldwork Goods.",
      "Unsubscribe",
      "Postal address not set",
      'title="3 of 5"',
    ]) {
      expect(base.html, text).toContain(text);
    }
    expect(base.text).toContain("Unsubscribe: https://reviews.example.com/v1/unsubscribe");
    expect(renderReviewRequestEmail(input({ locale: "en" }))).toEqual(base);

    const reminder = renderReviewRequestEmail(input({ step: "reminder_2" }));
    expect(reminder.subject).toBe("Last reminder: how was your order from Fieldwork Goods?");
  });

  it("shows the German defaults while the merchant copy is still the English default", () => {
    const de = EMAIL_STRINGS.de;
    const mail = renderReviewRequestEmail(
      input({ locale: "de", template: DEFAULT_EMAIL_TEMPLATE }),
    );
    expect(mail.subject).toBe(de.subject.replace("{{storeName}}", "Fieldwork Goods"));
    expect(mail.subject).not.toBe("How was your order from Fieldwork Goods?");
    expect(mail.html).toContain('<html lang="de" dir="ltr">');
    for (const text of [de.heading, de.intro, de.cta, de.rewardTitle, de.unsubscribe]) {
      expect(mail.html, text).toContain(text);
    }
    expect(mail.html).not.toContain("Tap a star to start your review.");
    expect(mail.html).not.toContain("Write a review");
    expect(mail.html).toContain(de.postalMissing);
    expect(mail.text).toContain(`${de.unsubscribe}: https://reviews.example.com`);

    const last = renderReviewRequestEmail(input({ locale: "de", step: "reminder_2" }));
    expect(last.subject).toBe(de.lastReminderSubject.replace("{{storeName}}", "Fieldwork Goods"));
    const first = renderReviewRequestEmail(input({ locale: "de", step: "reminder" }));
    expect(first.subject).toBe(de.reminderSubject.replace("{{storeName}}", "Fieldwork Goods"));
  });

  it("sends merchant-written copy as written, in any locale", () => {
    const template = {
      ...DEFAULT_EMAIL_TEMPLATE,
      subjectTemplate: "Your {{storeName}} order: how did it go?",
      heading: "Tell us about your order",
    };
    const mail = renderReviewRequestEmail(
      input({ locale: "de", template, incentiveDisclosure: null }),
    );
    expect(mail.subject).toBe("Your Fieldwork Goods order: how did it go?");
    expect(mail.html).toContain("Tell us about your order");
    expect(mail.html).not.toContain(EMAIL_STRINGS.de.heading);
    // Copy the merchant left alone is still localized.
    expect(mail.html).toContain(EMAIL_STRINGS.de.cta);
  });

  it("sends the vetted preset in the email's language beside a reward (R43)", () => {
    const template = {
      ...DEFAULT_EMAIL_TEMPLATE,
      subjectTemplate: "Your {{storeName}} order: how did it go?",
      heading: "Tell us about your order",
    };
    const vetted = VETTED_SOLICITATION_TEMPLATES.de.honest_feedback;
    const mail = renderReviewRequestEmail(input({ locale: "de", template }));
    expect(mail.subject).toBe(vetted.subjectTemplate.replace("{{storeName}}", "Fieldwork Goods"));
    expect(mail.html).not.toContain("Tell us about your order");
    expect(mail.html).toContain(vetted.heading);
    expect(mail.html).toContain(vetted.ctaLabel);
    expect(mail.html).toContain(EMAIL_STRINGS.de.rewardTitle);
  });

  it("renders Arabic and Hebrew right to left, and every other locale left to right", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const html = renderReviewRequestEmail(input({ locale })).html;
      const dir = locale === "ar" || locale === "he" ? "rtl" : "ltr";
      expect(localeDirection(locale)).toBe(dir);
      expect(html).toContain(`<html lang="${locale}" dir="${dir}">`);
    }
  });

  it("puts the star gap and thumbnail padding on the reading side in right-to-left mail", () => {
    const withThumb = {
      items: [{ productId: "p", title: "Mug", imageUrl: "https://cdn.example.com/a.jpg" }],
    };
    const ltr = renderReviewRequestEmail(input(withThumb)).html;
    const rtl = renderReviewRequestEmail(input({ ...withThumb, locale: "ar" })).html;
    expect(ltr).toContain("padding:10px 0 10px 12px");
    expect(ltr).toContain("padding:0 2px 0 0");
    expect(rtl).toContain("padding:10px 12px 10px 0");
    expect(rtl).toContain("padding:0 0 0 2px");
  });

  it("escapes translated text and the store name in the footer", () => {
    const mail = renderReviewRequestEmail(input({ locale: "fr", storeName: `<b>"Café"</b>` }));
    expect(mail.html).not.toContain("<b>");
    expect(mail.html).toContain("&lt;b&gt;");
  });
});
