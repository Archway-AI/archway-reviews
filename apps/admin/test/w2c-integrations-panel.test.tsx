// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import {
  DeliveryLog,
  IntegrationDeliveryLog,
  IntegrationsPanel,
} from "../src/studio/views/settings/IntegrationsPanel.tsx";
import { byText, click, mount, runtimeFor, selectValue, setValue, settle } from "./dom-harness.tsx";

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const view of mounted.splice(0)) view.unmount();
});

const NOW = new Date("2026-03-04T12:00:00.000Z");

async function open() {
  const client = createSampleReviewsAdminClient({ now: () => NOW });
  const spies = {
    save: vi.spyOn(client, "saveIntegration"),
    remove: vi.spyOn(client, "deleteIntegration"),
    test: vi.spyOn(client, "testIntegration"),
    deliveries: vi.spyOn(client, "listIntegrationDeliveries"),
  };
  const view = mount(<IntegrationsPanel />, { client: client as Partial<ReviewsAdminClient> });
  mounted.push(view);
  await settle();
  await settle();
  return { client, spies, view, root: view.container };
}

/** The card that holds `title`, found by climbing from its heading to the first ancestor with `inner`. */
function card(root: HTMLElement, title: string, inner: string): HTMLElement {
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
    const text = root.textContent ?? "";
    for (const title of [
      "Klaviyo profile sync",
      "Helpdesk routing",
      "Loyalty points hook",
      "Connector delivery log",
      "Outbound webhooks",
      "Shopify Flow",
      "Flow action runs",
      "MCP server",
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
    for (const name of ["Send review request", "Issue review incentive", "Refresh AI summary"]) {
      expect(text).toContain(name);
    }
    expect(text).toContain("FTC 16 CFR 465 reminder: Do not offer incentives");
    expect(text).toContain("Requests, then Coupons");
    expect(text).toContain("Loyalty points");
    expect(text).toContain("the review shows the incentive disclosure");
    const loyalty = card(root, "Loyalty points hook", "form");
    const providers = [...field<HTMLSelectElement>(loyalty, "Provider").options].map(
      (option) => option.textContent,
    );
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
    expect(klaviyo.textContent).toContain("Key saved");
    const key = field<HTMLInputElement>(klaviyo, "Klaviyo private API key");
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
    setValue(field<HTMLInputElement>(klaviyo, "Klaviyo private API key"), `  ${secret}  `);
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
    expect(klaviyo.textContent).toContain("Connection works.");
    expect(klaviyo.textContent).toContain("Shadow mode is on");
  });

  it("asks before removing a connector", async () => {
    const { root, spies } = await open();
    const klaviyo = card(root, "Klaviyo profile sync", "form");
    click(byText(klaviyo, "button", "Remove"));
    expect(spies.remove).not.toHaveBeenCalled();
    expect(klaviyo.textContent).toContain("Remove Klaviyo?");
    expect(klaviyo.textContent).toContain("does not revoke the provider key");
    expect(klaviyo.textContent).toContain("select Klaviyo in the connector delivery log");
    click(byText(klaviyo, "button", "Remove Klaviyo"));
    await settle();
    expect(spies.remove).toHaveBeenCalledWith("klaviyo");
  });

  it("states that a low-rating ticket never holds publication", async () => {
    const { root } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    const trigger = field<HTMLSelectElement>(helpdesk, "Create a ticket for");
    expect([...trigger.options].map((option) => option.textContent)).toEqual([
      "All published reviews",
      "Published reviews rated 2★ or lower",
      "New questions",
    ]);
    expect(helpdesk.textContent).toContain("only after a review is published");
    expect(helpdesk.textContent).toContain("never hold, delay or change the review");
    selectValue(trigger, "low_rating_published");
    expect(helpdesk.textContent).toContain("Publication never waits for the ticket");
  });

  it("checks helpdesk fields before it saves and shows field errors", async () => {
    const { root, spies } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    selectValue(field<HTMLSelectElement>(helpdesk, "Provider"), "gorgias");
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    setValue(field<HTMLInputElement>(fresh, "Gorgias account"), "Not A Name");
    setValue(field<HTMLInputElement>(fresh, "API user email"), "nope");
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
    selectValue(field<HTMLSelectElement>(helpdesk, "Provider"), "zendesk");
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    selectValue(field<HTMLSelectElement>(fresh, "Create a ticket for"), "new_question");
    setValue(field<HTMLInputElement>(fresh, "Zendesk subdomain"), "Acme");
    setValue(field<HTMLInputElement>(fresh, "API user email"), "help@acme.com");
    setValue(field<HTMLInputElement>(fresh, "Zendesk API token"), "zd-token-1");
    submit(fresh);
    await settle();
    expect(spies.save).toHaveBeenCalledWith("zendesk", {
      enabled: true,
      settings: { triggerOn: "new_question", subdomain: "acme", apiUserEmail: "help@acme.com" },
      credential: "zd-token-1",
    });
  });

  it("refuses an http loyalty endpoint and saves a good one", async () => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    selectValue(field<HTMLSelectElement>(loyalty, "Provider"), "smile");
    setValue(field<HTMLInputElement>(loyalty, "Endpoint URL"), "http://points.example.com/a");
    setValue(field<HTMLInputElement>(loyalty, "Loyalty webhook signing secret"), "whsec-1");
    submit(loyalty);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(loyalty.textContent).toContain("Use a full public https:// address.");
    setValue(field<HTMLInputElement>(loyalty, "Endpoint URL"), "https://points.example.com/a");
    submit(loyalty);
    await settle();
    expect(spies.save).toHaveBeenCalledWith("loyalty", {
      enabled: true,
      settings: { provider: "smile", endpointUrl: "https://points.example.com/a" },
      credential: "whsec-1",
    });
  });

  it("does not save a new loyalty connector without its signing secret", async () => {
    const { root, spies } = await open();
    const loyalty = card(root, "Loyalty points hook", "form");
    selectValue(field<HTMLSelectElement>(loyalty, "Provider"), "smile");
    setValue(field<HTMLInputElement>(loyalty, "Endpoint URL"), "https://points.example.com/a");
    submit(loyalty);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(loyalty.textContent).toContain("Paste your loyalty webhook signing secret.");
  });

  it("does not save a new helpdesk connector without its key", async () => {
    const { root, spies } = await open();
    const helpdesk = card(root, "Helpdesk routing", "form");
    selectValue(field<HTMLSelectElement>(helpdesk, "Provider"), "archway_helpdesk");
    await settle();
    const fresh = card(root, "Helpdesk routing", "form");
    setValue(field<HTMLInputElement>(fresh, "Endpoint URL"), "https://help.example.com/tickets");
    submit(fresh);
    await settle();
    expect(spies.save).not.toHaveBeenCalled();
    expect(fresh.textContent).toContain("Paste your Archway Helpdesk signing secret.");
  });

  it("lists connector deliveries with their statuses and filters by connector", async () => {
    const { root, spies } = await open();
    const log = card(root, "Connector delivery log", "table");
    for (const label of ["Delivered", "Pending", "Skipped", "Failed", "Eligible to retry from"]) {
      expect(log.textContent, label).toContain(label);
    }
    expect(log.textContent).toContain("Klaviyo profile");
    expect(log.textContent).toContain("Klaviyo refused the key");
    expect(spies.deliveries).toHaveBeenCalledWith({ limit: 25 });
    selectValue(field<HTMLSelectElement>(log, "Connector"), "gorgias");
    await settle();
    expect(spies.deliveries).toHaveBeenLastCalledWith({ limit: 25, kind: "gorgias" });
    expect(card(root, "Connector delivery log", "select").textContent).toContain(
      "No deliveries yet",
    );
  });

  it("shows creation and delivery separately and only marks eligible connector retries", async () => {
    const runtime = runtimeFor({});
    const createdAt = new Date("2026-03-04T05:15:00Z");
    const retryAt = new Date("2026-03-04T06:00:15Z");
    const pending = {
      connectorKind: "klaviyo" as const,
      action: "klaviyo.event" as const,
      eventId: "event-1",
      reviewId: null,
      questionId: null,
      lastStatusCode: null,
      lastError: null,
      status: "pending" as const,
      attempts: 1,
      createdAt,
      deliveredAt: null,
    };
    const view = mount(
      <IntegrationDeliveryLog
        deliveries={[
          { ...pending, id: "queued", attempts: 0, retryAt },
          { ...pending, id: "legacy" },
          { ...pending, id: "leased", retryAt: null },
          { ...pending, id: "eligible", retryAt },
          { ...pending, id: "skipped", status: "skipped", retryAt },
          { ...pending, id: "failed", status: "dead_letter", retryAt },
          { ...pending, id: "delivered", status: "delivered", deliveredAt: NOW, retryAt },
        ]}
      />,
      { runtime: { ...runtime, session: { ...runtime.session, timezone: "America/Chicago" } } },
    );
    mounted.push(view);
    await settle();
    const rows = [...view.container.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    expect(rows.map((row) => row.cells[1]?.textContent)).toEqual([
      "Queued",
      "Pending",
      "Pending",
      "Pending",
      "Skipped",
      "Failed",
      "Delivered",
    ]);
    for (const [i, row] of rows.entries()) {
      const times = row.querySelectorAll("time");
      expect(times[0]?.dateTime).toBe(createdAt.toISOString());
      expect(times[0]?.textContent).toContain("Mar 3, 2026");
      expect(times.length).toBe(i === 3 || i === 6 ? 2 : 1);
      if (i === 3) {
        expect(times[1]?.dateTime).toBe(retryAt.toISOString());
        expect(times[1]?.textContent).toContain("12:00:15 AM");
      }
      if (i === 6) expect(times[1]?.dateTime).toBe(NOW.toISOString());
    }
  });

  it("never presents a webhook lease deadline as retry eligibility or a send time", async () => {
    const client = createSampleReviewsAdminClient({ now: () => NOW });
    const [webhook] = await client.listWebhookDeliveries();
    const pending = {
      ...webhook!,
      status: "pending" as const,
      deliveredAt: null,
      nextAttemptAt: NOW,
    };
    const view = mount(
      <DeliveryLog
        deliveries={[
          { ...pending, id: "queued", attempts: 0 },
          { ...pending, id: "in-flight", attempts: 2 },
        ]}
      />,
    );
    mounted.push(view);
    await settle();
    expect(view.container.textContent).toContain("Queued");
    expect(view.container.textContent).toContain("Pending");
    expect(view.container.textContent).toContain("Created");
    expect(view.container.textContent).not.toMatch(/Sent|Eligible to retry|Delivered/);
    expect(view.container.querySelectorAll("time")).toHaveLength(2);
  });

  it("lists Flow action runs", async () => {
    const { root } = await open();
    const runs = card(root, "Flow action runs", "table");
    expect(runs.textContent).toContain("Send review request");
    expect(runs.textContent).toContain("Completed");
    expect(runs.textContent).toContain("Rejected");
    expect(runs.textContent).toContain("Accepted");
    expect(runs.textContent).toContain("review_not_published");
  });
});
