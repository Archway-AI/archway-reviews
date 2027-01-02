// @vitest-environment happy-dom
import { act } from "react";
import { FeedTokenRevealDialog } from "../src/studio/views/CatalogView.tsx";
import { HELPDESK_FTC_REMINDER } from "../../../src/domain/ecosystem-integrations.ts";
import { WebhookSecretBanner } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AdminSaveIntegrationInput, ReviewsAdminApiError } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { IntegrationsPanel } from "../src/studio/views/settings/IntegrationsPanel.tsx";
import {
  byText,
  click,
  mount,
  chooseOption,
  optionLabels,
  runtimeFor,
  setValue,
  settle,
} from "./dom-harness.tsx";

function selectTab(root: ParentNode, name: string) {
  const tab = byText(root, '[role="tab"]', name);
  act(() => {
    tab.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
  });
}
const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const NOW = new Date("2026-03-04T12:00:00.000Z");

async function open(savedLoyalty?: AdminSaveIntegrationInput) {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  if (savedLoyalty) await client.saveIntegration("loyalty", savedLoyalty);
  const spies = {
    save: vi.spyOn(client, "saveIntegration"),
    remove: vi.spyOn(client, "deleteIntegration"),
    test: vi.spyOn(client, "testIntegration"),
    deliveries: vi.spyOn(client, "listIntegrationDeliveries"),
  };
  // Every card, the Archway suite's own targets included, as `STUDIO_ENABLE_ARCHWAY_INTEGRATIONS=true` shows them.
  const runtime = runtimeFor(client);
  const view = mount(<IntegrationsPanel />, {
    runtime: { ...runtime, session: { ...runtime.session, archwayIntegrationsEnabled: true } },
  });
  mounted.push(view);
  await settle();
  await settle();
  return { client, spies, view, root: document.body };
}

/** The card that holds `title`, found by climbing from its heading to the first ancestor with `inner`. */
function card(root: HTMLElement, title: string, inner: string): HTMLElement {
  const kind = (
    {
      "Klaviyo profile sync": "klaviyo",
      "Helpdesk routing": "gorgias",
      "Loyalty points hook": "loyalty",
    } as Record<string, string>
  )[title];
  if (kind && ![...root.querySelectorAll("h2,h3")].some((h) => h.textContent === title))
    click(root.querySelector<HTMLElement>(`[data-row-id="${kind}"] button`)!);
  let node: HTMLElement | null = byText(root, "h1,h2,h3,div,p,span", title);
  while (node && !node.querySelector(inner)) node = node.parentElement;
  if (!node) throw new Error(`No card titled ${title}`);
  return node;
}

function field<T extends HTMLElement>(scope: ParentNode, label: string): T {
  const found = [...scope.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const id = found?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`No field labelled ${label}`);
  return element as T;
}

const submit = (scope: ParentNode) =>
  click(scope.querySelector<HTMLButtonElement>("button[type=submit]") as HTMLButtonElement);

describe("W2-C Integrations panel", () => {
  it("renders every card and keeps the existing ones", async () => {
    const { root } = await open();
    expect(root.querySelector('[data-row-id="gorgias"]')?.textContent).toContain("Set up");
    expect(byText(root, "h2,h3", "Recent connector deliveries").closest("details")?.open).toBe(
      true,
    );
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("Trying again");
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(
      "1 delivery failed. 1 will try again.",
    );
    const failure = byText(root, "button", "View failed deliveries");
    expect(failure.closest("[hidden]")).toBeNull();
    click(failure);
    await settle();
    expect(byText(root, "h2,h3", "Recent connector deliveries").closest("[hidden]")).toBeNull();
    selectTab(root, "Apps");
    await settle();
    const text = [
      root.textContent,
      ...["Klaviyo profile sync", "Helpdesk routing", "Loyalty points hook"].map(
        (title) => card(root, title, "form").textContent,
      ),
    ].join(" ");
    for (const title of [
      "Klaviyo profile sync",
      "Helpdesk routing",
      "Loyalty points hook",
      "Recent connector deliveries",
      "Addresses",
      "Shopify Flow",
      "Recent runs",
      "For developers",
    ]) {
      expect(text, title).toContain(title);
    }
    expect(text).toContain("Review published");
    for (const copy of [
      "Schedules a review request for an order. Consent, unsubscribes and duplicate checks still apply.",
      "Gives a verified reviewer your thank-you reward. The reward is the same for every rating.",
      "Rebuilds a product's AI review summary.",
    ]) {
      expect(text).toContain(copy);
    }
    for (const name of [
      "Send review request",
      "Issue review incentive",
      "Refresh review summary",
    ]) {
      expect(text).toContain(name);
    }
    expect(text).toContain(HELPDESK_FTC_REMINDER);
    expect(text).toContain("Requests, then Thank-you codes");
    expect(text).toContain("Loyalty points");
    expect(text).toContain("the review shows the incentive disclosure");
    const loyalty = card(root, "Loyalty points hook", "form");
    const providers = optionLabels(field(loyalty, "Provider"));
    expect(providers).toEqual([
      "LoyaltyLion",
      "Smile",
      "Yotpo Loyalty",
      "Archway Loyalty",
      "Custom endpoint",
    ]);
  });

  it("shows a saved key as saved and never renders its value", async () => {
    const { root } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    expect(field<HTMLInputElement>(klaviyo, "Private API key").placeholder).toBe("Saved");
    const key = field<HTMLInputElement>(klaviyo, "Private API key");
    expect(key.type).toBe("password");
    expect(key.value).toBe("");
  });

  it("leaves the credential out of the request when the field is blank", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    submit(klaviyo);
    await settle();
    expect(spies.save).toHaveBeenCalledTimes(1);
    const [kind, input] = spies.save.mock.calls[0] ?? [];
    expect(kind).toBe("klaviyo");
    expect(input).toEqual({ enabled: true, settings: { syncProfileAttributes: true } });
    expect(input).not.toHaveProperty("credential");
  });

  it("sends a typed credential once and does not render it back", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    const secret = "pk_live_w2c_test_secret_123";
    setValue(field<HTMLInputElement>(klaviyo, "Private API key"), `  ${secret}  `);
    submit(klaviyo);
    await settle();
    expect(spies.save).toHaveBeenCalledTimes(1);
    expect(spies.save.mock.calls[0]?.[1]).toEqual({
      enabled: true,
      settings: { syncProfileAttributes: true },
      credential: secret,
    });
    expect(JSON.stringify(spies.save.mock.calls).split(secret)).toHaveLength(2);
    // The saved connector the server returns has no credential, and no markup repeats it.
    const saved = await spies.save.mock.results[0]?.value;
    expect(JSON.stringify(saved)).not.toContain(secret);
    const inputs = [...root.querySelectorAll("input")].map((input) => input.value);
    expect(inputs.some((value) => value.includes(secret))).toBe(false);
    expect(root.innerHTML).not.toContain(secret);
  });

  it("toggles profile sync and saves it", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    click(
      klaviyo.querySelector<HTMLElement>('[role="switch"][aria-checked="true"]') as HTMLElement,
    );
    const sync = [...klaviyo.querySelectorAll<HTMLElement>('[role="switch"]')].find(
      (el) => el.id === field<HTMLElement>(klaviyo, "Sync custom buyer attributes to profiles").id,
    );
    expect(sync).toBeDefined();
    submit(klaviyo);
    await settle();
    expect(spies.save.mock.calls[0]?.[1]).toMatchObject({ enabled: false });
  });

  it("shows the result of a connection test", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    click(byText(klaviyo, "button", "Test connection"));
    await settle();
    expect(spies.test).toHaveBeenCalledWith("klaviyo");
    expect(klaviyo.textContent).toContain("Connection test passed.");
    expect(klaviyo.textContent).toContain("Shadow mode is on");
    expect(klaviyo.textContent).not.toContain("The service answered");
    expect(
      klaviyo.querySelector("[data-integration-test]")?.firstElementChild?.textContent,
    ).toContain("did not send anything");
  });

  it("asks before removing a connector", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    click(byText(klaviyo, "button", "Disconnect"));
    expect(spies.remove).not.toHaveBeenCalled();
    expect(
      [...document.querySelectorAll('[role="dialog"]')].some((dialog) =>
        dialog.textContent?.includes("Disconnect Klaviyo?"),
      ),
    ).toBe(true);
    click(
      byText(
        [...document.body.querySelectorAll('[role="dialog"]')].find((el) =>
          el.textContent?.includes("Disconnect Klaviyo?"),
        )!,
        "button",
        "Disconnect",
      ),
    );
    await settle();
    expect(spies.remove).toHaveBeenCalledWith("klaviyo");
  });

  it("states that a low-rating ticket never holds publication", async () => {
    const { root } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    const trigger = field<HTMLButtonElement>(helpdesk, "Make a ticket for");
    expect(optionLabels(trigger)).toEqual([
      "All published reviews",
      "Published reviews rated 2★ or lower",
      "New questions",
    ]);
    expect(helpdesk.textContent).toContain("only after a review is published");
    expect(helpdesk.textContent).toContain("never hold, delay or change the review");
    chooseOption(trigger, "Published reviews rated 2★ or lower");
    expect(helpdesk.textContent).toContain("Publication never waits for the ticket");
  });

  it("checks helpdesk fields before it saves and shows field errors", async () => {
    const { root, spies } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    chooseOption(field<HTMLButtonElement>(helpdesk, "Help desk"), /^Gorgias/);
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    expect(field<HTMLInputElement>(fresh, "Key").type).toBe("password");
    setValue(field<HTMLInputElement>(fresh, "Subdomain"), "Not A Name");
    setValue(field<HTMLInputElement>(fresh, "Agent email"), "nope");
    submit(fresh);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(fresh.textContent).toContain('Use only letters, numbers and hyphens, like "acme".');
    expect(fresh.textContent).toContain("Enter one email address.");
    expect(fresh.textContent).toContain("Paste your Gorgias API key.");
  });

  it("saves a Zendesk connector with its fields and the key", async () => {
    const { root, spies } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    chooseOption(field<HTMLButtonElement>(helpdesk, "Help desk"), /^Zendesk/);
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    chooseOption(field<HTMLButtonElement>(fresh, "Make a ticket for"), "New questions");
    setValue(field<HTMLInputElement>(fresh, "Subdomain"), "Acme");
    setValue(field<HTMLInputElement>(fresh, "API user email"), "help@acme.com");
    setValue(field<HTMLInputElement>(fresh, "API token"), "zd-token-1");
    submit(fresh);
    await settle();
    expect(spies.save).toHaveBeenCalledWith("zendesk", {
      enabled: true,
      settings: { triggerOn: "new_question", subdomain: "acme", apiUserEmail: "help@acme.com" },
      credential: "zd-token-1",
    });
  });

  it.each([
    ["Smile", "fixture", "apiKey"],
    ["Smile", "archway-native:v1:{", "apiKey"],
    ["Smile", 'archway-native:v1:{"apiKey":" "}', "apiKey"],
    ["LoyaltyLion", "fixture", "token"],
    ["LoyaltyLion", 'archway-native:v1:{"token":"tok"}', "secret"],
    ["LoyaltyLion", 'archway-native:v1:{"secret":"key"}', "token"],
  ])(
    "blocks invalid native %s credentials without an address (case %#)",
    async (label, value, required) => {
      const { root, spies } = await open();
      const loyalty = card(root, "Loyalty points hook", "form");
      if (label === "Smile") chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), label);
      const input = loyalty.querySelector<HTMLInputElement>('input[type="password"]')!;
      setValue(input, value);
      submit(loyalty);
      await settle();
      expect(spies.save).not.toHaveBeenCalled();
      expect(input.getAttribute("aria-invalid")).toBe("true");
      const error = loyalty.querySelector('form [role="alert"]')?.textContent;
      expect(error).toContain("archway-native:v1:");
      expect(error).toContain(required);
      expect(error).toContain("https://");
    },
  );

  it.each([
    ["smile", 'archway-native:v1:{"apiKey":"sk_live"}'],
    ["loyaltylion", 'archway-native:v1:{"token":"tok","secret":"key"}'],
  ])("saves native %s credentials without an address", async (provider, credential) => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    if (provider === "smile") chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), "Smile");
    setValue(loyalty.querySelector<HTMLInputElement>('input[type="password"]')!, credential);
    submit(loyalty);
    await settle();
    expect(spies.save).toHaveBeenCalledWith("loyalty", {
      enabled: true,
      settings: { provider, endpointUrl: null },
      credential,
    });
  });

  it.each([
    ["endpoint_missing", "https:// delivery address"],
    ["native_credential_invalid", "Check the native API credentials"],
    ["credential_invalid", "Replace the invalid credential"],
  ])("explains %s inline when the server rejects a loyalty save", async (reason, message) => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    spies.save.mockRejectedValueOnce(
      new ReviewsAdminApiError(422, "invalid_content", "Invalid", { reason }),
    );
    setValue(
      field<HTMLInputElement>(loyalty, "Native API credential"),
      'archway-native:v1:{"token":"tok","secret":"key"}',
    );
    submit(loyalty);
    await settle();
    expect(loyalty.textContent).toContain(message);
  });

  it("requires a native credential when removing a saved webhook address", async () => {
    const { root, spies } = await open({
      enabled: true,
      settings: { provider: "loyaltylion", endpointUrl: "https://points.example.com/a" },
      credential: "whsec_fixture",
    });
    const loyalty = card(root, "Loyalty points hook", "form");
    setValue(field<HTMLInputElement>(loyalty, "Delivery address"), "");
    submit(loyalty);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(field(loyalty, "Native API credential").getAttribute("aria-invalid")).toBe("true");
  });

  it("keeps a saved native key only for the same provider and delivery method", async () => {
    const { root, spies } = await open({
      enabled: true,
      settings: { provider: "loyaltylion", endpointUrl: null },
      credential: 'archway-native:v1:{"token":"tok","secret":"key"}',
    });
    const loyalty = card(root, "Loyalty points hook", "form");
    submit(loyalty);
    await settle();
    expect(spies.save).toHaveBeenCalledTimes(1);
    expect(spies.save.mock.calls[0]?.[1]).not.toHaveProperty("credential");
    chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), "Smile");
    submit(loyalty);
    await settle();
    expect(spies.save).toHaveBeenCalledTimes(1);
    expect(field(loyalty, "Native API credential").getAttribute("aria-invalid")).toBe("true");
  });

  it("requires a webhook address for Yotpo and rejects native credentials there", async () => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), "Yotpo Loyalty");
    setValue(field<HTMLInputElement>(loyalty, "Signing key"), "whsec_fixture");
    submit(loyalty);
    await settle();
    expect(field(loyalty, "Delivery address").getAttribute("aria-invalid")).toBe("true");
    setValue(field<HTMLInputElement>(loyalty, "Delivery address"), "https://points.example.com/a");
    setValue(
      field<HTMLInputElement>(loyalty, "Signing key"),
      'archway-native:v1:{"apiKey":"sk_live"}',
    );
    submit(loyalty);
    await settle();
    expect(field(loyalty, "Signing key").getAttribute("aria-invalid")).toBe("true");
    expect(spies.save).not.toHaveBeenCalled();
  });

  it("refuses an http loyalty endpoint and saves a good one", async () => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), "Smile");
    setValue(field<HTMLInputElement>(loyalty, "Delivery address"), "http://points.example.com/a");
    expect(field(loyalty, "Signing key").closest("details")).toBeNull();
    expect(loyalty.textContent).toContain("For developers");
    setValue(field<HTMLInputElement>(loyalty, "Signing key"), "whsec_fixture");
    submit(loyalty);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(loyalty.textContent).toContain("Use a full public https:// address.");
    setValue(field<HTMLInputElement>(loyalty, "Delivery address"), "https://points.example.com/a");
    submit(loyalty);
    await settle();
    expect(spies.save).toHaveBeenCalledWith("loyalty", {
      enabled: true,
      settings: { provider: "smile", endpointUrl: "https://points.example.com/a" },
      credential: "whsec_fixture",
    });
  });

  it("does not save a new loyalty connector without its signing secret", async () => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    chooseOption(field<HTMLButtonElement>(loyalty, "Provider"), "Smile");
    setValue(field<HTMLInputElement>(loyalty, "Delivery address"), "https://points.example.com/a");
    submit(loyalty);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(field(loyalty, "Signing key").closest("details")).toBeNull();
    expect(field(loyalty, "Signing key").getAttribute("aria-invalid")).toBe("true");
    expect(loyalty.textContent).toContain("Paste your loyalty webhook signing secret.");
  });

  it("does not save a new helpdesk connector without its key", async () => {
    const { root, spies } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    chooseOption(field<HTMLButtonElement>(helpdesk, "Help desk"), /^Archway Helpdesk/);
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    setValue(field<HTMLInputElement>(fresh, "Endpoint URL"), "https://help.example.com/tickets");
    submit(fresh);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(fresh.textContent).toContain("Paste your Archway Helpdesk signing secret.");
  });

  it("surfaces failures beyond the first 25 attempts and states the window", async () => {
    const client = createSampleReviewsAdminClient();
    const list = await client.listIntegrationDeliveries();
    const rows = [
      ...Array.from({ length: 25 }, (_, i) => ({
        ...list.find((d) => d.status === "delivered")!,
        id: String(i),
      })),
      list.find((d) => d.status === "dead_letter")!,
    ];
    client.listIntegrationDeliveries = async (options) => rows.slice(0, options?.limit);
    const view = mount(<IntegrationsPanel />, { client });
    mounted.push(view);
    await settle();
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Failed deliveries");
    expect(alert?.textContent).toContain("Latest 200 attempts");
    click(byText(view.container, "button", "View failed deliveries"));
    await settle();
    const log = card(view.container, "Recent connector deliveries", "table");
    expect(log.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(log.querySelector("tbody")?.textContent).toContain("Klaviyo refused the key");
    chooseOption(field<HTMLButtonElement>(log, "Status"), "All statuses");
    await settle();
    expect(log.querySelectorAll("tbody tr")).toHaveLength(25);
    click(byText(log, "button", "Show more"));
    expect(log.querySelectorAll("tbody tr")).toHaveLength(26);
    expect(log.textContent).not.toContain("Show more");
    click(byText(view.container, "button", "View failed deliveries"));
    await settle();
    expect(
      card(view.container, "Recent connector deliveries", "table").querySelectorAll("tbody tr"),
    ).toHaveLength(1);
  });

  it("keeps connector deliveries in Apps and preserves the webhook form", async () => {
    const { root } = await open();
    selectTab(root, "Your own systems");
    await settle();
    expect(byText(root, "h2,h3", "Addresses").closest("[hidden]")).toBeNull();
    const deliveries = byText(root, "h2,h3", "Recent connector deliveries");
    expect(deliveries.closest("[hidden]")).not.toBeNull();
    expect(deliveries.closest("[hidden]")?.textContent).toContain("Klaviyo");
    const form = card(root, "Add an address", "form");
    expect(form.querySelector("label")?.textContent).toContain("Address");
    expect(form.querySelector("fieldset")?.textContent).not.toContain("review.published");
    expect(form.querySelectorAll('fieldset [role="checkbox"]')).toHaveLength(12);
    selectTab(root, "Apps");
    click(byText(root, "button", "View failed deliveries"));
    await settle();
    expect(byText(root, "h2,h3", "Recent connector deliveries").closest("[hidden]")).toBeNull();
    expect(card(root, "Add an address", "form")).toBe(form);
  });

  it("opens retrying deliveries when none failed", async () => {
    const client = createSampleReviewsAdminClient();
    const rows = await client.listIntegrationDeliveries();
    client.listIntegrationDeliveries = async () =>
      rows.filter((row) => row.status !== "dead_letter");
    const view = mount(<IntegrationsPanel />, { client });
    mounted.push(view);
    await settle();
    click(byText(view.container, "button", "View deliveries"));
    await settle();
    const log = card(view.container, "Recent connector deliveries", "table");
    expect(log.querySelector("tbody")?.textContent).toContain("Trying again");
    expect(log.querySelector("tbody")?.textContent).not.toContain("Delivered");
  });

  it("keeps a delivery-only refusal visible after the Apps list with retry", async () => {
    const client = createSampleReviewsAdminClient();
    vi.spyOn(client, "listIntegrationDeliveries").mockRejectedValueOnce(
      new ReviewsAdminApiError(403, "actor_not_allowed", "denied"),
    );
    const view = mount(<IntegrationsPanel />, { client });
    mounted.push(view);
    await settle();
    const alert = view.container.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain("access to connector deliveries");
    expect(alert.closest("[hidden]")).toBeNull();
    expect(
      view.container.querySelector('[data-row-id="gorgias"]')!.compareDocumentPosition(alert) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    click(byText(alert, "button", "Try again"));
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Failed deliveries",
    );
  });

  it("keeps a refused delivery read with the log and shows one services gate", async () => {
    const client = createSampleReviewsAdminClient();
    const denied = vi
      .fn()
      .mockRejectedValue(new ReviewsAdminApiError(403, "actor_not_allowed", "denied"));
    client.listIntegrations = denied;
    client.listIntegrationDeliveries = denied;
    const view = mount(<IntegrationsPanel />, { client });
    mounted.push(view);
    await settle();
    const alerts = [...view.container.querySelectorAll('[role="alert"]')].filter(
      (el) => !el.closest("[hidden]"),
    );
    expect(alerts.map((el) => el.textContent)).toEqual([
      expect.stringContaining("access to services"),
    ]);
    expect(view.container.textContent).toContain("access to connector deliveries");
    selectTab(view.container, "Your own systems");
    await settle();
    expect(byText(view.container, "h2,h3", "Addresses").closest("[hidden]")).toBeNull();
  });

  it("lists connector deliveries with their statuses and filters by connector", async () => {
    const { root, spies } = await open();
    click(byText(root, "button", "View failed deliveries"));
    await settle();
    const log = card(root, "Recent connector deliveries", "table");
    expect(log.querySelector("tbody")?.textContent).not.toContain("Delivered");
    const attempts = log.querySelector("tbody")!;
    expect(attempts.textContent).toContain("Failed");
    expect(attempts.textContent).toContain("Trying again");
    expect(attempts.textContent).not.toContain("Skipped");
    expect(field(log, "Status").textContent).toContain("Failed or Trying again");
    chooseOption(field<HTMLButtonElement>(log, "Status"), "All statuses");
    await settle();
    for (const label of ["Delivered", "Trying again", "Skipped", "Failed"]) {
      expect(log.textContent, label).toContain(label);
    }
    expect(log.textContent).toContain("Klaviyo profile");
    expect(log.textContent).toContain("Klaviyo refused the key");
    expect(spies.deliveries).toHaveBeenCalledWith({ limit: 200 });
    chooseOption(field<HTMLButtonElement>(log, "Provider"), /^Gorgias/);
    await settle();
    expect(spies.deliveries).toHaveBeenLastCalledWith({ limit: 200, kind: "gorgias" });
    expect(log.textContent).toContain("No deliveries yet");
  });

  it("lists Recent runs", async () => {
    const { root } = await open();
    const runs = card(root, "Recent runs", "table");
    expect(runs.textContent).toContain("Send review request");
    expect(runs.textContent).toContain("Completed");
    expect(runs.textContent).toContain("Rejected");
    expect(runs.textContent).toContain("Accepted");
    expect(runs.textContent).toContain("The review has not been published.");
    expect(runs.querySelector("details")?.textContent).toContain("review_not_published");
  });
});

it("reveals the signing secret once, with a copy field and a dismiss button", async () => {
  const view = mount(
    <WebhookSecretBanner
      url="https://hooks.fieldworkgoods.example.com/reviews"
      secret="whsec_demo_secret_value"
      onDismiss={() => undefined}
    />,
  );
  mounted.push(view);
  await settle();
  const html = document.body.textContent ?? "";
  expect(html.match(/whsec_demo_secret_value/g)).toHaveLength(1);
  expect(html).toContain("shown again");
  expect(html).toContain("New event address");
  expect(html).toContain("Copy signing key");
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  click(byText(dialog, "button", "Done"));
  expect(dialog.textContent).toContain("Close without copying?");
  click(byText(dialog, "button", "Keep open"));
  expect(dialog.textContent).toContain("Copy signing key");
  expect(html).toContain("Done");
});

it("keeps a new feed link available until copied or explicitly dismissed", async () => {
  const onClose = vi.fn();
  mounted.push(
    mount(
      <FeedTokenRevealDialog
        reveal={{ channel: "google_v2_4", url: "https://example.invalid/feed" }}
        onClose={onClose}
      />,
      { client: {} },
    ),
  );
  await settle();
  const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(panel.textContent).toContain("Copy link");
  click(byText(panel, "button", "Done"));
  expect(onClose).not.toHaveBeenCalled();
  click(byText(panel, "button", "Keep open"));
  expect(panel.textContent).toContain("https://example.invalid/feed");
  click(byText(panel, "button", "Done"));
  click(byText(panel, "button", "Close without copying"));
  expect(onClose).toHaveBeenCalledTimes(1);
});
