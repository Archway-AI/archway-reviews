// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EMAIL_TEMPLATE,
  type EmailTemplateConfig,
} from "../../../src/domain/email-template.ts";
import {
  DEFAULT_REVIEWS_PROFILE,
  exportProfile,
  type ProfileExport,
  type ProfilePlan,
} from "../../../src/domain/reviews-profile.ts";
import {
  type AdminIncentiveProgram,
  createReviewsAdminClient,
  ReviewsAdminApiError,
  type ReviewsAdminClient,
  type RequestEmailTestSendResult,
} from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  CollectView,
  RATING_GATED_COPY,
  SAME_FORM_NOTICE,
  validateEmailTemplate,
} from "../src/studio/views/CollectView.tsx";
import {
  byText,
  click,
  deferred,
  mount,
  runtimeFor,
  selectValue,
  settle,
  setValue,
} from "./dom-harness.tsx";

const TENANT = "00000000-0000-4000-8000-000000000001";
const STORE = "Fieldwork Goods";
const exported: ProfileExport = exportProfile(TENANT, 3, {
  ...DEFAULT_REVIEWS_PROFILE,
  requestPolicy: {
    ...DEFAULT_REVIEWS_PROFILE.requestPolicy,
    senderName: STORE,
    postalAddress: "100 Prairie Way, Chicago, IL 60601",
  },
});
const policy = exported.profile.requestPolicy;

const program: AdminIncentiveProgram = {
  tenantId: TENANT,
  enabled: false,
  rewardType: "percentage_off",
  rewardValue: 10,
  currencyCode: null,
  minOrderCents: null,
  codePrefix: "THANKS",
  expiresInDays: 30,
  requireMedia: false,
  disclosureText: "Reviewers get 10% off their next order, whatever their rating.",
  updatedAt: new Date("2026-12-01T12:00:00Z"),
};

const mounted: (() => void)[] = [];
afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

async function openEmailTab(client: Partial<ReviewsAdminClient>) {
  const runtime = {
    ...runtimeFor(client),
    session: sampleStudioSession(),
    location: { route: "collect", tab: "email", focus: false, embedded: false } as const,
  };
  const view = mount(<CollectView />, { runtime });
  mounted.push(view.unmount);
  await settle();
  return view.container;
}

function fakeClient(overrides: Partial<ReviewsAdminClient> = {}): Partial<ReviewsAdminClient> {
  return {
    exportProfile: async () => exported,
    getIncentiveProgram: async () => program,
    getBillingSubscription: async () => createSampleReviewsAdminClient().getBillingSubscription(),
    ...overrides,
  };
}

function field(root: ParentNode, label: string): HTMLInputElement | HTMLTextAreaElement {
  const id = byText(root, "label", label).getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement))
    throw new Error(`No field labelled ${label}`);
  return element;
}

const frame = (root: ParentNode) => root.querySelector<HTMLIFrameElement>("iframe")!;
const srcdoc = (root: ParentNode) => frame(root).getAttribute("srcdoc") ?? "";
const subject = (root: ParentNode) =>
  root.querySelector("[data-email-subject]")?.textContent?.trim();
const button = (root: ParentNode, text: string) => byText<HTMLButtonElement>(root, "button", text);
const alerts = (root: ParentNode) =>
  [...root.querySelectorAll('[role="alert"]')].map((node) => node.textContent?.trim());

describe("Email template tab", () => {
  it("opens with the default template and renders it with the store's name", async () => {
    const root = await openEmailTab(fakeClient());
    expect(byText(root, '[role="tab"]', "Email").getAttribute("aria-selected")).toBe("true");
    expect(field(root, "Heading").value).toBe(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(field(root, "Subject").value).toBe(DEFAULT_EMAIL_TEMPLATE.subjectTemplate);
    expect(subject(root)).toBe(`How was your order from ${STORE}?`);
    expect(srcdoc(root)).toContain(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(srcdoc(root)).toContain("100 Prairie Way, Chicago, IL 60601");
    // The sample session knows the API origin, so the stars link to its preview form.
    expect(srcdoc(root)).toContain(
      "https://reviews.fieldworkgoods.example.com/v1/collect/preview?lang=en&amp;productId=sample-1&amp;rating=1",
    );
    expect(root.textContent).toContain(SAME_FORM_NOTICE);
  });

  it("loads a saved template instead of the defaults", async () => {
    const saved: EmailTemplateConfig = { ...DEFAULT_EMAIL_TEMPLATE, heading: "Tell us more" };
    const withTemplate = exportProfile(TENANT, 4, {
      ...exported.profile,
      requestPolicy: { ...policy, emailTemplate: saved },
    });
    const root = await openEmailTab(fakeClient({ exportProfile: async () => withTemplate }));
    expect(field(root, "Heading").value).toBe("Tell us more");
    expect(srcdoc(root)).toContain("Tell us more");
  });

  it("re-renders the preview and subject line as the merchant types", async () => {
    const root = await openEmailTab(fakeClient());
    setValue(field(root, "Heading"), "Thanks for shopping with {{storeName}}");
    expect(srcdoc(root)).toContain(`Thanks for shopping with ${STORE}`);
    setValue(field(root, "Subject"), "Your {{productTitle}} from {{storeName}}");
    expect(subject(root)).toBe(`Your Sample product from ${STORE}`);
    click(button(root, "Reminder"));
    expect(field(root, "Subject").value).toBe("A quick reminder from {{storeName}}");
    expect(subject(root)).toBe(`A quick reminder from ${STORE}`);
    setValue(field(root, "Subject"), "Only a reminder");
    expect(subject(root)).toBe("Only a reminder");
    click(button(root, "First"));
    expect(subject(root)).toBe(`Your Sample product from ${STORE}`);
  });

  it("previews the saved store language and keeps temporary overrides out of the template", async () => {
    const french = exportProfile(TENANT, 4, {
      ...exported.profile,
      widgets: { ...exported.profile.widgets, defaultLocale: "fr" },
    });
    const sendTestRequestEmail = vi.fn<ReviewsAdminClient["sendTestRequestEmail"]>();
    const root = await openEmailTab(
      fakeClient({ exportProfile: async () => french, sendTestRequestEmail }),
    );
    expect(srcdoc(root)).toContain('<html lang="fr" dir="ltr">');
    const original = subject(root);
    const choice = root.querySelector<HTMLSelectElement>("select[data-preview-language]")!;
    expect(choice.value).toBe("");
    expect(choice.options.length).toBe(19);
    expect(choice.options[0]?.textContent).toContain("French");
    setValue(field(root, "Heading"), "Keep this heading");
    selectValue(choice, "ar");
    expect(srcdoc(root)).toContain('<html lang="ar" dir="rtl">');
    expect(subject(root)).not.toBe(original);
    expect(srcdoc(root)).toContain("Keep this heading");
    const first = subject(root);
    click(button(root, "Reminder"));
    expect(subject(root)).not.toBe(first);
    click(button(root, "Last reminder"));
    expect(subject(root)).toBe(`تذكير أخير: كيف كان طلبك من ${STORE}؟`);
    expect(srcdoc(root)).toContain('<html lang="ar" dir="rtl">');
    selectValue(choice, "");
    click(button(root, "First"));
    expect(subject(root)).toBe(original);
    expect(srcdoc(root)).toContain("Keep this heading");
    expect(french.profile.widgets.defaultLocale).toBe("fr");
    expect(sendTestRequestEmail).not.toHaveBeenCalled();
  });

  it("switches the frame between desktop and mobile widths", async () => {
    const root = await openEmailTab(fakeClient());
    expect(frame(root).dataset.previewDevice).toBe("desktop");
    expect(frame(root).className).toContain("w-[600px]");
    click(button(root, "Phone"));
    expect(frame(root).dataset.previewDevice).toBe("mobile");
    expect(frame(root).className).toContain("w-[375px]");
  });

  it("previews in a fully sandboxed frame", async () => {
    const root = await openEmailTab(fakeClient());
    const preview = frame(root);
    expect(preview.getAttribute("title")).toBe("Email preview");
    expect(preview.hasAttribute("sandbox")).toBe(true);
    expect(preview.getAttribute("sandbox")).toBe("");
  });

  it("shows the incentive disclosure only while the coupon program is on", async () => {
    const off = await openEmailTab(fakeClient());
    expect(srcdoc(off)).not.toContain(program.disclosureText);
    const on = await openEmailTab(
      fakeClient({ getIncentiveProgram: async () => ({ ...program, enabled: true }) }),
    );
    expect(srcdoc(on)).toContain("About our thank-you reward");
    expect(srcdoc(on)).toContain(program.disclosureText);
  });

  it.each(["inactive", "downgraded", "unavailable"])(
    "withholds enabled coupon copy when billing is %s",
    async (reason) => {
      const snapshot = await createSampleReviewsAdminClient().getBillingSubscription();
      const root = await openEmailTab(
        fakeClient({
          getIncentiveProgram: async () => ({ ...program, enabled: true }),
          getBillingSubscription: async () => {
            if (reason === "unavailable") throw new Error("offline");
            return {
              ...snapshot,
              entitlements: {
                ...snapshot.entitlements,
                active: reason !== "inactive",
                capabilities: {
                  ...snapshot.entitlements.capabilities,
                  incentiveCoupons: reason !== "downgraded",
                },
              },
            };
          },
        }),
      );
      expect(srcdoc(root)).not.toContain(program.disclosureText);
      expect(srcdoc(root)).toContain(DEFAULT_EMAIL_TEMPLATE.heading);
    },
  );

  it("describes an event-based test without promising the final email body", async () => {
    const profile = exportProfile(TENANT, 5, {
      ...exported.profile,
      requestPolicy: { ...policy, senderAdapter: "klaviyo_event" },
    });
    const root = await openEmailTab(fakeClient({ exportProfile: async () => profile }));
    expect(root.textContent).toContain("The Klaviyo flow controls the final email and language.");
    expect(root.textContent).not.toContain("The subject starts with [Test].");
  });

  it("still previews when the coupon program cannot load", async () => {
    const root = await openEmailTab(
      fakeClient({
        getIncentiveProgram: async () => {
          throw new ReviewsAdminApiError(402, "plan_required", "no");
        },
      }),
    );
    expect(srcdoc(root)).toContain(DEFAULT_EMAIL_TEMPLATE.heading);
    expect(srcdoc(root)).not.toContain("About our thank-you reward");
  });

  it("blocks rating-gated wording with a plain explanation", async () => {
    const planProfile = vi.fn<ReviewsAdminClient["planProfile"]>();
    const root = await openEmailTab(fakeClient({ planProfile }));
    setValue(field(root, "Heading"), "Loved it? Leave us a 5-star review");
    expect(alerts(root)).toContain(RATING_GATED_COPY);
    expect(RATING_GATED_COPY).toContain("same review form");
    expect(button(root, "Review changes").disabled).toBe(true);
    setValue(field(root, "Send to"), "owner@fieldworkgoods.example.com");
    expect(button(root, "Send test").disabled).toBe(true);
    expect(planProfile).not.toHaveBeenCalled();
  });

  it("rejects a logo that is not https and a malformed accent color", async () => {
    const root = await openEmailTab(fakeClient());
    setValue(field(root, "Logo address"), "http://fieldworkgoods.example.com/logo.png");
    expect(alerts(root).join(" ")).toContain("https://");
    setValue(field(root, "Accent color"), "#12");
    expect(alerts(root).join(" ")).toContain("hex color");
    expect(button(root, "Review changes").disabled).toBe(true);
    setValue(field(root, "Logo address"), "https://fieldworkgoods.example.com/logo.png");
    setValue(field(root, "Accent color"), "1a2b3c");
    expect(field(root, "Accent color").value).toBe("#1A2B3C");
    expect(alerts(root)).toEqual([]);
    expect(srcdoc(root)).toContain('src="https://fieldworkgoods.example.com/logo.png"');
    expect(srcdoc(root)).toContain("#1A2B3C");
  });

  it("reviews a requestPolicy proposal that carries the edited template", async () => {
    const plan: ProfilePlan = {
      tenantId: TENANT,
      baseVersion: 3,
      planHash: "hash-1",
      changes: [
        {
          path: "requestPolicy.emailTemplate",
          op: "add",
          before: undefined,
          after: { ...DEFAULT_EMAIL_TEMPLATE, heading: "How was it?" },
        },
      ],
      desired: exported.profile,
    };
    const planProfile = vi.fn<ReviewsAdminClient["planProfile"]>(async () => plan);
    const root = await openEmailTab(fakeClient({ planProfile }));
    expect(button(root, "Review changes").disabled).toBe(true);
    setValue(field(root, "Heading"), "How was it?");
    click(button(root, "Review changes"));
    await settle();
    expect(planProfile).toHaveBeenCalledWith({
      schemaVersion: exported.profile.schemaVersion,
      requestPolicy: {
        ...policy,
        emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, heading: "How was it?" },
      },
    });
    expect(document.body.querySelector("[data-plan-changes]")?.textContent).toContain(
      "Email template",
    );
  });

  it("resets the draft to the defaults", async () => {
    const saved: EmailTemplateConfig = { ...DEFAULT_EMAIL_TEMPLATE, ctaLabel: "Review now" };
    const withTemplate = exportProfile(TENANT, 4, {
      ...exported.profile,
      requestPolicy: { ...policy, emailTemplate: saved },
    });
    const root = await openEmailTab(fakeClient({ exportProfile: async () => withTemplate }));
    expect(field(root, "Button").value).toBe("Review now");
    click(button(root, "Use defaults"));
    expect(field(root, "Button").value).toBe(DEFAULT_EMAIL_TEMPLATE.ctaLabel);
    expect(button(root, "Review changes").disabled).toBe(false);
  });

  it("flags split-field and sender-name rating solicitation in the email editor", () => {
    expect(
      validateEmailTemplate({
        ...DEFAULT_EMAIL_TEMPLATE,
        heading: "Your rating must be",
        introBody: "5 to get the coupon.",
      }).introBody,
    ).toBe(RATING_GATED_COPY);
    expect(
      validateEmailTemplate(
        {
          ...DEFAULT_EMAIL_TEMPLATE,
          subjectTemplate: "Tell us about your order",
          reminderSubjectTemplate: "Tell us about your order",
          heading: "5 for a coupon.",
        },
        "Rate us",
      ).introBody,
    ).toBe(RATING_GATED_COPY);
    expect(
      validateEmailTemplate(
        {
          ...DEFAULT_EMAIL_TEMPLATE,
          subjectTemplate: "Tell us about your order",
          reminderSubjectTemplate: "Tell us about your order",
          heading: "for a negative",
          introBody: "review.",
        },
        "No coupon",
      ).introBody,
    ).toBe(RATING_GATED_COPY);
    expect(
      validateEmailTemplate(
        {
          ...DEFAULT_EMAIL_TEMPLATE,
          subjectTemplate: "Tell us about your order",
          reminderSubjectTemplate: "Tell us about your order",
          heading: "not post",
          introBody: "negative reviews.",
        },
        "Please do",
      ).introBody,
    ).toBe(RATING_GATED_COPY);
  });

  it("saves through plan and approval in sample mode", async () => {
    const client = createSampleReviewsAdminClient();
    const root = await openEmailTab(client);
    setValue(field(root, "Heading"), "How was your order?");
    click(button(root, "Review changes"));
    await settle();
    const changes = document.body.querySelector("[data-plan-changes]")?.textContent ?? "";
    expect(changes).toContain("Email template");
    expect(document.body.textContent).toContain("Your live store will not change");
    expect(document.body.textContent).not.toContain("They go live");
    click(button(document.body, "Apply changes"));
    await settle();
    const after = await client.exportProfile();
    expect(after.profile.requestPolicy.emailTemplate?.heading).toBe("How was your order?");
  });
});

async function sendWith(reply: () => Promise<RequestEmailTestSendResult>) {
  const sendTestRequestEmail = vi.fn<ReviewsAdminClient["sendTestRequestEmail"]>(reply);
  const root = await openEmailTab(fakeClient({ sendTestRequestEmail }));
  return { root, sendTestRequestEmail };
}

describe("Send test", () => {
  const ADDRESS = "owner@fieldworkgoods.example.com";

  it("captures the displayed language at the explicit test action, even if preview changes", async () => {
    const pending = deferred<RequestEmailTestSendResult>();
    const { root, sendTestRequestEmail } = await sendWith(() => pending.promise);
    const choice = root.querySelector<HTMLSelectElement>("select[data-preview-language]")!;
    selectValue(choice, "de");
    setValue(field(root, "Send to"), ADDRESS);
    expect(sendTestRequestEmail).not.toHaveBeenCalled();
    click(button(root, "Send test"));
    selectValue(choice, "ja");
    expect(button(root, "Sending…").disabled).toBe(true);
    pending.resolve({ sent: true, status: "sent", provider: "capture", subject: "[Test] Hallo" });
    await settle();
    expect(sendTestRequestEmail).toHaveBeenCalledTimes(1);
    expect(sendTestRequestEmail).toHaveBeenCalledWith(
      expect.objectContaining({ locale: "de", to: ADDRESS }),
    );
    expect(srcdoc(root)).toContain('<html lang="ja" dir="ltr">');
    expect(root.querySelector("[data-test-send-result]")?.textContent).toContain("German");
  });

  it("sends the on-screen draft and step, then says where it went", async () => {
    const { root, sendTestRequestEmail } = await sendWith(async () => ({
      sent: true,
      status: "sent",
      provider: "resend",
      subject: "[Test] Hi",
    }));
    expect(button(root, "Send test").disabled).toBe(true);
    setValue(field(root, "Heading"), "Quick question");
    click(button(root, "Reminder"));
    setValue(field(root, "Send to"), ` ${ADDRESS} `);
    click(button(root, "Send test"));
    await settle();
    expect(sendTestRequestEmail).toHaveBeenCalledWith({
      to: ADDRESS,
      emailTemplate: { ...DEFAULT_EMAIL_TEMPLATE, heading: "Quick question" },
      step: "reminder",
      locale: "en",
    });
    expect(root.querySelector('[role="status"][data-test-send-result]')?.textContent).toContain(
      `Sent to ${ADDRESS} through Resend.`,
    );
  });

  it("distinguishes the Campaigns queue from a sent message", async () => {
    const { root } = await sendWith(async () => ({
      sent: true,
      status: "queued",
      provider: "campaigns",
      subject: "[Test] Hi",
    }));
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    await settle();
    const receipt = root.querySelector("[data-test-send-result]");
    expect(receipt?.getAttribute("data-test-send-result")).toBe("queued");
    expect(receipt?.textContent).toContain(`Queued for ${ADDRESS} through Archway Campaigns.`);
    expect(receipt?.textContent).not.toContain("Sent to");
    expect(receipt?.textContent).not.toContain("[Test]");
  });

  it("reports a Klaviyo event separately from delivery of an email", async () => {
    const { root } = await sendWith(async () => ({
      sent: true,
      status: "sent",
      provider: "klaviyo_event",
      subject: "[Test] Hi",
    }));
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    await settle();
    const message = root.querySelector("[data-test-send-result]")?.textContent;
    expect(message).toContain(`Klaviyo accepted the test event for ${ADDRESS}.`);
    expect(message).not.toContain("[Test]");
    expect(message).not.toContain("Resend");
  });

  it("says plainly that Test mode captures instead of delivering", async () => {
    const { root } = await sendWith(async () => ({
      sent: true,
      status: "sent",
      provider: "capture",
      subject: "[Test] Hi",
    }));
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    await settle();
    const message = root.querySelector("[data-test-send-result]")?.textContent ?? "";
    expect(message).toContain("Test email captured");
    expect(message).toContain("No email was sent.");
  });

  it("names the reason when the provider refuses", async () => {
    const { root } = await sendWith(async () => ({
      sent: false,
      status: "suppressed",
      provider: "ses_tenant",
      subject: "[Test] Hi",
      suppressReason: "missing_postal_address",
    }));
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    await settle();
    expect(root.querySelector('[data-test-send-result="refused"]')?.textContent).toBe(
      "English · Not sent. Amazon SES refused it: missing postal address.",
    );
  });

  it.each([
    [401, "unauthorized", "Your session expired. Reload the page to sign in again."],
    [403, "actor_not_allowed", "Only leads and moderators can send test emails."],
    [429, "rate_limited", "Wait a minute before sending another test."],
    [400, "invalid_content", "Check the email address and the template, then try again."],
  ])("explains a %i refusal", async (status, code, copy) => {
    const { root } = await sendWith(async () => {
      throw new ReviewsAdminApiError(status, code, "refused");
    });
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    await settle();
    expect(root.querySelector('[data-test-send-result="error"]')?.textContent).toBe(copy);
  });

  it("disables the button while a send is in flight", async () => {
    const pending = deferred<RequestEmailTestSendResult>();
    const { root, sendTestRequestEmail } = await sendWith(() => pending.promise);
    setValue(field(root, "Send to"), ADDRESS);
    click(button(root, "Send test"));
    expect(button(root, "Sending…").disabled).toBe(true);
    click(button(root, "Sending…"));
    expect(sendTestRequestEmail).toHaveBeenCalledTimes(1);
    pending.resolve({ sent: true, status: "sent", provider: "resend", subject: "[Test] Hi" });
    await settle();
    expect(button(root, "Send test").disabled).toBe(false);
  });
});

describe("email client methods", () => {
  const BASE = "https://reviews.example.test";

  function recording(payload: unknown) {
    const calls: { method: string; url: string; body: unknown }[] = [];
    const client = createReviewsAdminClient({
      baseUrl: BASE,
      fetchImpl: async (input, init) => {
        calls.push({
          method: init?.method ?? "GET",
          url: String(input),
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify(payload), { status: 200 });
      },
    });
    return { calls, client };
  }

  it("previews with POST /v1/admin/requests/email-preview", async () => {
    const rendered = { subject: "S", html: "<p>H</p>", text: "T" };
    const { calls, client } = recording(rendered);
    const input = { emailTemplate: DEFAULT_EMAIL_TEMPLATE, step: "reminder" } as const;
    await expect(client.previewRequestEmail(input)).resolves.toEqual(rendered);
    expect(calls).toEqual([
      { method: "POST", url: `${BASE}/v1/admin/requests/email-preview`, body: input },
    ]);
  });

  it("sends a test with POST /v1/admin/requests/test-send", async () => {
    const result = { sent: false, status: "suppressed", provider: "resend", subject: "[Test] S" };
    const { calls, client } = recording(result);
    const input = { to: "a@b.test", emailTemplate: null, step: "first" } as const;
    await expect(client.sendTestRequestEmail(input)).resolves.toEqual(result);
    expect(calls).toEqual([
      { method: "POST", url: `${BASE}/v1/admin/requests/test-send`, body: input },
    ]);
  });

  it("rejects responses that do not match the declared shape", async () => {
    const preview = recording({ subject: "S", html: 1, text: "T" }).client;
    await expect(preview.previewRequestEmail({})).rejects.toMatchObject({
      code: "invalid_response",
    });
    const send = recording({
      sent: "yes",
      status: "sent",
      provider: "resend",
      subject: "S",
    }).client;
    await expect(send.sendTestRequestEmail({ to: "a@b.test" })).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});
