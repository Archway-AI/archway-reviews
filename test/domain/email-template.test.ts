import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReviewsConfigV1,
  createDefaultReviewsConfigV1,
  fromReviewsProfileV1,
  toReviewsProfileV1,
  validateReviewsConfigV1,
} from "../../src/domain/config-v1.ts";
import {
  DEFAULT_EMAIL_TEMPLATE,
  emailCopyProblem,
  itemReviewUrl,
  renderReviewRequestEmail,
  resolveEmailTemplate,
  type EmailTemplateConfig,
  type ReviewRequestEmailInput,
} from "../../src/domain/email-template.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  diffProfile,
  exportProfile,
  parseProfile,
  profileSha256,
} from "../../src/domain/reviews-profile.ts";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const COLLECT = "https://reviews.example.com/v1/collect/tok_abc";

function input(overrides: Partial<ReviewRequestEmailInput> = {}): ReviewRequestEmailInput {
  return {
    template: undefined,
    step: "first",
    storeName: "Fieldwork Goods",
    collectUrl: COLLECT,
    items: [
      { productId: "mug/1", title: "Stoneware Mug", imageUrl: "https://cdn.example.com/mug.jpg" },
      { productId: "tray-2", title: "Walnut Tray", imageUrl: null },
    ],
    incentiveDisclosure: null,
    postalAddress: "100 Sample Way, Austin, TX 78701",
    unsubscribeUrl: "https://reviews.example.com/v1/unsubscribe/one-click?token=u1",
    ...overrides,
  };
}

function readSchema(name: string) {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "schemas", name), "utf8"));
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
}

describe("renderReviewRequestEmail", () => {
  it("puts the invitation below every product in both requests", () => {
    for (const step of ["first", "reminder"] as const) {
      const { html, text } = renderReviewRequestEmail(input({ step }));
      for (const part of [html, text])
        expect(part.indexOf("Write a review")).toBeGreaterThan(part.indexOf("Walnut Tray"));
    }
  });
  it("links every star 1..5 to the same hosted form, differing only in the rating (FTC 465)", () => {
    const { html } = renderReviewRequestEmail(input());
    for (const item of ["mug/1", "tray-2"]) {
      const base = itemReviewUrl(COLLECT, item);
      const stars = hrefs(html).filter((h) => h.startsWith(`${base}&rating=`));
      expect(stars).toEqual([1, 2, 3, 4, 5].map((n) => `${base}&rating=${n}`));
    }
    expect(itemReviewUrl(COLLECT, "mug/1", 1)).toBe(`${COLLECT}?productId=mug%2F1&rating=1`);
    // No other destination: every link is the hosted form or the unsubscribe page.
    for (const href of hrefs(html)) {
      expect(href.startsWith(COLLECT) || href.includes("/v1/unsubscribe/")).toBe(true);
    }
  });

  it("keeps the order link after the individual product links", () => {
    const { html } = renderReviewRequestEmail(input());
    expect(
      hrefs(html)
        .filter((h) => h.startsWith(COLLECT))
        .at(-1),
    ).toBe(COLLECT);
  });

  it("uses default copy, fills placeholders, and picks the reminder subject", () => {
    expect(renderReviewRequestEmail(input()).subject).toBe(
      "How was your order from Fieldwork Goods?",
    );
    expect(renderReviewRequestEmail(input({ step: "reminder" })).subject).toBe(
      "A quick reminder from Fieldwork Goods",
    );
    const subject = (subjectTemplate: string) =>
      renderReviewRequestEmail(input({ template: { ...DEFAULT_EMAIL_TEMPLATE, subjectTemplate } }))
        .subject;
    expect(subject("{{productTitle}} from {{ storeName }}")).toBe(
      "Stoneware Mug from Fieldwork Goods",
    );
    // An unknown placeholder never passes the copy lint, so a stored one falls back to the default.
    expect(subject("Hi {{customerEmail}}")).toBe("How was your order from Fieldwork Goods?");
  });

  it("escapes every merchant and product string and never emits a script", () => {
    const evil = "<script>alert(1)</script>\"'&";
    const { html, subject, text } = renderReviewRequestEmail(
      input({
        storeName: `${evil}\r\nBcc: x@example.com`,
        items: [{ productId: '"><img onerror=1>', title: evil, imageUrl: null }],
        incentiveDisclosure: evil,
        postalAddress: evil,
      }),
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img onerror");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;");
    expect(subject).not.toMatch(/[\r\n]/);
    expect(text).toContain("<script>alert(1)</script>");
  });

  it("drops non-https or credentialed image and logo URLs, and inert-links bad hrefs", () => {
    const template: EmailTemplateConfig = {
      ...DEFAULT_EMAIL_TEMPLATE,
      logoUrl: "javascript:alert(1)",
    };
    const { html } = renderReviewRequestEmail(
      input({
        template,
        collectUrl: "javascript:alert(1)",
        items: [
          { productId: "p1", title: "A", imageUrl: "http://cdn.example.com/a.jpg" },
          { productId: "p2", title: "B", imageUrl: "https://u:p@cdn.example.com/b.jpg" },
        ],
      }),
    );
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("http://cdn.example.com");
    expect(html).not.toContain("u:p@");
    expect(html).not.toMatch(/<img /);
  });

  it("shows thumbnails, logo, disclosure, unsubscribe link and postal address", () => {
    const { html, text } = renderReviewRequestEmail(
      input({
        template: {
          ...DEFAULT_EMAIL_TEMPLATE,
          logoUrl: "https://cdn.example.com/logo.png",
          accentColor: "#FDE68A",
        },
        incentiveDisclosure: "Reviewers receive a 10% coupon for any honest review.",
      }),
    );
    expect(html).toContain('src="https://cdn.example.com/mug.jpg"');
    expect(html).toContain('src="https://cdn.example.com/logo.png"');
    expect(html).toContain("Reviewers receive a 10% coupon for any honest review.");
    expect(html).toContain('href="https://reviews.example.com/v1/unsubscribe/one-click?token=u1"');
    expect(html).toContain("100 Sample Way, Austin, TX 78701");
    // A light accent gets dark button text.
    expect(html).toContain("color:#111827;text-decoration:none;border-radius:8px");
    expect(text).toContain("Write a review: https://reviews.example.com/v1/collect/tok_abc");
    expect(text).toContain("Unsubscribe: https://reviews.example.com/v1/unsubscribe/");
  });

  it("hides thumbnails and star links when turned off", () => {
    const { html } = renderReviewRequestEmail(
      input({
        template: {
          ...DEFAULT_EMAIL_TEMPLATE,
          showProductThumbnails: false,
          showQuickStarLinks: false,
        },
      }),
    );
    expect(html).not.toContain("mug.jpg");
    expect(html).not.toContain("rating=");
    expect(html).toContain("Review this item");
  });

  it("re-checks stored values before use", () => {
    expect(
      resolveEmailTemplate({
        heading: "<b>x</b>",
        accentColor: "red",
        logoUrl: "http://x.example.com/l.png",
        showQuickStarLinks: "yes",
        ctaLabel: "Review now",
      }),
    ).toEqual({ ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Review now" });
  });
});

describe("emailCopyProblem", () => {
  it.each([
    ["Leave us a 5-star review", "rating_gated"],
    ["Give us five stars!", "rating_gated"],
    ["Write a positive review for 10% off", "rating_gated"],
    ["Coupon only if you loved it", "rating_gated"],
    ["Hi <a href=x>there</a>", "markup"],
    ["Hello {{customerName}}", "placeholder"],
    ["Hello {{store_name}}", "placeholder"],
    ["Your {{order1}} awaits", "placeholder"],
    ["Leave a 4-star review", "rating_gated"],
    ["Leave a 4+ star review", "rating_gated"],
    ["Leave a 5 star review", "rating_gated"],
    ["Leave a 5–star review", "rating_gated"],
    ["Leave a 5—star review", "rating_gated"],
    ["", "length"],
  ] as const)("flags %j as %s", (text, problem) => {
    expect(emailCopyProblem("heading", text)).toBe(problem);
  });

  it("accepts honest, unconditional copy and newlines only in the body", () => {
    expect(emailCopyProblem("heading", "Tell {{storeName}} what you think")).toBeNull();
    expect(
      emailCopyProblem("introBody", "Every honest review gets 10% off.\nGood or bad."),
    ).toBeNull();
    expect(emailCopyProblem("heading", "Two\nlines")).toBe("control");
  });

  it("accepts neutral range copy like 1-5 stars", () => {
    for (const text of ["Rate us 1-5 stars", "Rate us 1–5 stars", "Rate us 1—5 stars"]) {
      expect(emailCopyProblem("heading", text), text).toBeNull();
    }
  });
});

describe("emailTemplate in the profile and config v1", () => {
  const template: EmailTemplateConfig = {
    ...DEFAULT_EMAIL_TEMPLATE,
    heading: "How was {{productTitle}}?",
    logoUrl: "https://cdn.example.com/logo.png",
    accentColor: "#0F766E",
    showQuickStarLinks: false,
  };

  it("keeps existing profiles byte-identical: no template key unless one is set", () => {
    const parsed = parseProfile(DEFAULT_REVIEWS_PROFILE);
    expect("emailTemplate" in parsed.requestPolicy).toBe(false);
    expect(profileSha256(parsed)).toBe(profileSha256(DEFAULT_REVIEWS_PROFILE));
    const pilot = JSON.parse(
      readFileSync(
        join(import.meta.dirname, "..", "..", "examples", "magic-story-pilot.reviews-profile.json"),
        "utf8",
      ),
    ) as unknown;
    expect(parseProfile(pilot)).toEqual(pilot);
    expect(createDefaultReviewsConfigV1().resources.request_policy).not.toHaveProperty(
      "email_template",
    );
  });

  it("round-trips profile -> config v1 -> profile and through canonicalization", () => {
    const profile = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, emailTemplate: template },
    });
    expect(profile.requestPolicy.emailTemplate).toEqual(template);
    const doc = fromReviewsProfileV1(profile);
    expect(doc.resources.request_policy.email_template).toMatchObject({
      heading: "How was {{productTitle}}?",
      accent_color: "#0F766E",
      show_quick_star_links: false,
    });
    expect(toReviewsProfileV1(doc)).toEqual(profile);
    const again = canonicalizeReviewsConfigV1(JSON.parse(JSON.stringify(doc)));
    expect(again.content_sha256).toBe(doc.content_sha256);
    expect(toReviewsProfileV1(again)).toEqual(profile);
  });

  it("merges a partial template onto the defaults and clears it with null", () => {
    const partial = parseProfile({
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { emailTemplate: { ctaLabel: "Review now", accentColor: "#0f766e" } },
    });
    expect(partial.requestPolicy.emailTemplate).toEqual({
      ...DEFAULT_EMAIL_TEMPLATE,
      ctaLabel: "Review now",
      accentColor: "#0F766E",
    });
    const cleared = parseProfile(
      { requestPolicy: { emailTemplate: null }, schemaVersion: partial.schemaVersion },
      partial,
    );
    expect(cleared.requestPolicy).not.toHaveProperty("emailTemplate");
  });

  it("plans template edits as named per-field changes", () => {
    const current = exportProfile(TENANT_ID, 1, {
      ...DEFAULT_REVIEWS_PROFILE,
      requestPolicy: { ...DEFAULT_REVIEWS_PROFILE.requestPolicy, emailTemplate: template },
    });
    const plan = diffProfile(current, {
      schemaVersion: DEFAULT_REVIEWS_PROFILE.schemaVersion,
      requestPolicy: { emailTemplate: { ctaLabel: "Share your thoughts" } },
    });
    expect(plan.changes).toEqual([
      {
        path: "requestPolicy.emailTemplate.ctaLabel",
        op: "change",
        before: "Write a review",
        after: "Share your thoughts",
      },
    ]);
  });

  it.each([
    [{ heading: "Leave a 5-star review!" }, /emailTemplate\.heading must invite honest reviews/],
    [{ logoUrl: "javascript:alert(1)" }, /emailTemplate\.logoUrl must be null or an https/],
    [{ logoUrl: "http://cdn.example.com/l.png" }, /emailTemplate\.logoUrl/],
    [{ accentColor: "red" }, /emailTemplate\.accentColor/],
    [{ ratingRules: true }, /emailTemplate\.unknown key: ratingRules/],
  ])("refuses %j in the profile", (emailTemplate, message) => {
    expect(() =>
      parseProfile({ ...DEFAULT_REVIEWS_PROFILE, requestPolicy: { emailTemplate } }),
    ).toThrow(
      expect.objectContaining({
        code: "profile_invalid",
        detail: { issues: expect.arrayContaining([expect.stringMatching(message)]) },
      }),
    );
  });

  it("still refuses forbidden signals elsewhere in the request policy", () => {
    expect(() =>
      parseProfile({
        ...DEFAULT_REVIEWS_PROFILE,
        requestPolicy: { emailTemplate: template, skipRefundedOrders: true },
      }),
    ).toThrow(expect.objectContaining({ code: "policy_names_forbidden_signal" }));
  });

  it("validates snake_case email_template in config v1, unknown keys included", () => {
    const base = createDefaultReviewsConfigV1();
    const withTemplate = (email_template: unknown) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: { ...base.resources.request_policy, email_template },
      },
    });
    const ok = validateReviewsConfigV1(withTemplate({ cta_label: "Review now" }));
    expect(ok.valid).toBe(true);
    expect(ok.canonical?.resources.request_policy.email_template).toEqual({
      subject_template: DEFAULT_EMAIL_TEMPLATE.subjectTemplate,
      reminder_subject_template: DEFAULT_EMAIL_TEMPLATE.reminderSubjectTemplate,
      heading: DEFAULT_EMAIL_TEMPLATE.heading,
      intro_body: DEFAULT_EMAIL_TEMPLATE.introBody,
      cta_label: "Review now",
      logo_url: null,
      accent_color: "#111827",
      show_product_thumbnails: true,
      show_quick_star_links: true,
    });
    for (const bad of [{ heading: "Give us 5 stars" }, { logo_url: "javascript:x" }, { nope: 1 }]) {
      expect(validateReviewsConfigV1(withTemplate(bad)).valid).toBe(false);
    }
  });

  it("refuses camelCase email_template keys, alone or beside their snake_case twin", () => {
    const base = createDefaultReviewsConfigV1();
    const withTemplate = (email_template: unknown) => ({
      ...base,
      resources: {
        ...base.resources,
        request_policy: { ...base.resources.request_policy, email_template },
      },
    });
    for (const bad of [
      { ctaLabel: "Review now" },
      { subjectTemplate: "Hi {{storeName}}" },
      { cta_label: "Review now", ctaLabel: "Review later" },
    ]) {
      const result = validateReviewsConfigV1(withTemplate(bad));
      expect(result.valid).toBe(false);
      expect(result.issues).toContainEqual(
        expect.objectContaining({
          code: "UNKNOWN_KEY",
          path: expect.stringMatching(/^resources\.request_policy\.email_template\.[a-z]+[A-Z]/),
        }),
      );
    }
  });

  it("publishes matching JSON schemas for both documents", () => {
    const profileSchema = readSchema("reviews-profile.v1.schema.json");
    const configSchema = readSchema("reviews-config.v1.schema.json");
    const camel = Object.keys(
      profileSchema.properties.requestPolicy.properties.emailTemplate.properties,
    );
    const snake = Object.keys(
      configSchema.properties.resources.properties.request_policy.properties.email_template
        .properties,
    );
    expect(camel.toSorted()).toEqual(Object.keys(DEFAULT_EMAIL_TEMPLATE).toSorted());
    expect(snake).toEqual(camel.map((key) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)));
  });
});
