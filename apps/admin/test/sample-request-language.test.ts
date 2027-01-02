import { describe, expect, it } from "vitest";
import { DEFAULT_EMAIL_TEMPLATE } from "../../../src/domain/email-template.ts";
import { SUPPORTED_LOCALES } from "../../../src/domain/locales.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";

describe("Studio sample request email language", () => {
  it("uses English for a profile without a default language", async () => {
    const client = createSampleReviewsAdminClient();
    const email = await client.previewRequestEmail({});
    expect(email.subject).toBe("How was your order from Fieldwork Goods?");
    expect(email.html).toContain('<html lang="en" dir="ltr">');
  });

  it.each(["shopify", "commerce"])(
    "previews a reminder in another language without changing the saved %s profile",
    async (kind) => {
      const client = createSampleReviewsAdminClient();
      const { profile, version } = await client.exportProfile();
      const proposal = {
        ...profile,
        host:
          kind === "shopify"
            ? profile.host
            : {
                ...profile.host,
                kind,
                shopDomain: null,
                deployment: "fieldwork-goods",
              },
        widgets: { ...profile.widgets, defaultLocale: "es" },
        requestPolicy: {
          ...profile.requestPolicy,
          emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, heading: "A note from {{storeName}}" },
        },
      };
      const { planHash } = await client.planProfile(proposal);
      await client.applyProfile({ profile: proposal, expectedVersion: version, planHash });
      const saved = await client.exportProfile();
      expect(saved.profile.host.kind).toBe(kind);
      const { config } = await client.exportConfigV1();
      expect(config.resources.widgets.default_locale).toBe("es");
      expect((await client.diffConfigV1(config)).has_changes).toBe(false);

      // With the incentive program turned off, custom draft fields render alongside localized defaults.
      const program = await client.getIncentiveProgram();
      await client.updateIncentiveProgram({ ...program, enabled: false });

      const reminder = await client.previewRequestEmail({ step: "reminder", locale: "ar" });
      expect(reminder.subject).toBe("تذكير سريع: شارك مراجعتك مع Fieldwork Goods");
      expect(reminder.html).toContain('<html lang="ar" dir="rtl">');
      expect(reminder.text).toContain("A note from Fieldwork Goods");
      expect(reminder.text).toContain("اكتب مراجعة");
      expect(reminder.html).toContain("/v1/collect/preview?lang=ar&amp;productId=sample-1");
      const last = await client.previewRequestEmail({ step: "reminder_2", locale: "ar" });
      expect(last.subject).toBe("تذكير أخير: كيف كان طلبك من Fieldwork Goods؟");

      const fallback = await client.previewRequestEmail({ emailTemplate: null });
      expect(fallback.subject).toBe("¿Qué tal tu pedido de Fieldwork Goods?");
      expect(fallback.text).toContain("¿Qué tal lo hemos hecho?");
      expect(await client.exportProfile()).toEqual(saved);
    },
  );

  it("enforces vetted localized copy when an incentive program is enabled", async () => {
    const client = createSampleReviewsAdminClient();
    const email = await client.previewRequestEmail({
      locale: "es",
      emailTemplate: {
        ...DEFAULT_EMAIL_TEMPLATE,
        subjectTemplate: "Tell us about your order",
        ctaLabel: "Share your thoughts",
      },
    });
    expect(email.subject).toBe("¿Qué tal tu pedido de Fieldwork Goods?");
    expect(email.text).not.toContain("Share your thoughts");
    expect(email.text).toContain("Tu opinión sincera sobre tu pedido reciente");
    expect(email.text).toContain("Escribir una reseña");
  });

  it("keeps draft copy while localizing untouched fields when no incentive is offered", async () => {
    const client = createSampleReviewsAdminClient();
    const program = await client.getIncentiveProgram();
    await client.updateIncentiveProgram({ ...program, enabled: false });
    const email = await client.previewRequestEmail({
      locale: "es",
      emailTemplate: {
        ...DEFAULT_EMAIL_TEMPLATE,
        subjectTemplate: "Tell us about your order",
        ctaLabel: "Share your thoughts",
      },
    });
    expect(email.subject).toBe("Tell us about your order");
    expect(email.text).toContain("Share your thoughts");
    expect(email.text).toContain("Comparte tu opinión sincera sobre tu pedido reciente.");
  });

  it.each(["de-DE", "", null, 123])("rejects an invalid locale %j", async (locale) => {
    const client = createSampleReviewsAdminClient();
    // @ts-expect-error Exercise invalid input received at runtime.
    await expect(client.previewRequestEmail({ locale })).rejects.toMatchObject({
      status: 400,
      code: "invalid_content",
      detail: { issues: [`locale must be one of ${SUPPORTED_LOCALES.join(", ")}`] },
    });
  });

  it("rejects an invalid saved default", async () => {
    const client = createSampleReviewsAdminClient();
    await expect(client.planProfile({ widgets: { defaultLocale: "xx" } })).rejects.toMatchObject({
      status: 422,
      code: "profile_invalid",
      detail: { issues: [expect.stringContaining("widgets.defaultLocale")] },
    });
  });
});
