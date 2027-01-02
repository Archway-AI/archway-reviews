// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SMS_SETTINGS, type SmsRequestSettings } from "../../../src/domain/sms-settings.ts";
import { resolveStudioLocation, STUDIO_ROUTES } from "../src/studio/routes.ts";
import { SmsPolicyForm } from "../src/studio/views/CollectView.tsx";
import { mount, runtimeFor, settle, setValue } from "./dom-harness.tsx";

const tabs = (route: keyof typeof STUDIO_ROUTES) => STUDIO_ROUTES[route].tabs.map((t) => t.label);

describe("Studio information architecture (wave 2)", () => {
  it("groups the tabs as the merchant navigates them", () => {
    expect(tabs("reviews")).toEqual(["All reviews", "Waiting", "Questions"]);
    expect(tabs("widgets")).toEqual(["Widgets", "Look", "Add to your store"]);
    expect(tabs("collect")).toEqual([
      "Schedule",
      "Email",
      "Text messages",
      "Thank-you codes",
      "QR codes",
      "Questions for buyers",
    ]);
    expect(tabs("catalog")).toEqual(["Import", "Product groups", "Feeds", "Samples"]);
    expect(tabs("settings")).toEqual([
      "Setup",
      "Review rules",
      "Services",
      "Billing",
      "Privacy requests",
      "Import and export",
    ]);
    expect(STUDIO_ROUTES.catalog.label).toBe("Catalog and feeds");
    expect(STUDIO_ROUTES.activity.label).toBe("Activity");
  });

  it("opens the new tabs from links and keeps old links working", () => {
    expect(resolveStudioLocation("/widgets", "?tab=theme")).toMatchObject({
      route: "widgets",
      tab: "theme",
    });
    expect(resolveStudioLocation("/collect", "?tab=sms")).toMatchObject({
      route: "collect",
      tab: "sms",
    });
    expect(resolveStudioLocation("/sms")).toMatchObject({ route: "collect", tab: "sms" });
    expect(resolveStudioLocation("/theme")).toMatchObject({ route: "widgets", tab: "theme" });
    expect(resolveStudioLocation("/settings", "?tab=billing")).toMatchObject({
      route: "settings",
      tab: "billing",
    });
  });
});

describe("SMS tab", () => {
  const mounted: (() => void)[] = [];
  afterEach(() => mounted.splice(0).forEach((unmount) => unmount()));

  function Harness(props: { readonly initial: SmsRequestSettings }) {
    const [sms, setSms] = useState(props.initial);
    return <SmsPolicyForm sms={sms} onChange={setSms} />;
  }

  function show(initial: SmsRequestSettings = DEFAULT_SMS_SETTINGS) {
    const view = mount(<Harness initial={initial} />, { runtime: runtimeFor({}) });
    mounted.push(view.unmount);
    return view.container;
  }

  const labelled = <T extends HTMLElement>(root: ParentNode, label: string): T => {
    const target = Array.from(root.querySelectorAll("label")).find(
      (l) => l.textContent?.trim() === label,
    );
    const id = target?.getAttribute("for");
    const el = id ? (root.querySelector(`[id="${id}"]`) as T | null) : null;
    if (!el) throw new Error(`No control labelled ${label}`);
    return el;
  };

  it("previews the text with the fixed opt-out line", () => {
    const root = show();
    expect(root.textContent).toContain("Share your honest review: https://r.example/abc123");
    expect(root.textContent).toContain("Reply STOP to opt out.");
  });

  it("flags a rating-gated message, a missing link and a bad sender number", async () => {
    const root = show();
    setValue(
      labelled<HTMLTextAreaElement>(root, "Message"),
      "Loved it? Leave us 5 stars! {{link}}",
    );
    await settle();
    expect(root.textContent).toContain("never ask for or reward a particular rating");
    setValue(labelled<HTMLTextAreaElement>(root, "Message"), "Tell us how it went");
    await settle();
    expect(root.textContent).toContain("Add the review link using {{link}}.");
    setValue(labelled<HTMLInputElement>(root, "Sender number"), "555-1234");
    await settle();
    expect(root.textContent).toContain("E.164");
  });

  it("refuses quiet hours that leave the TCPA window open", async () => {
    const root = show();
    setValue(labelled<HTMLInputElement>(root, "Quiet hours start"), "22:00");
    await settle();
    expect(root.textContent).toContain("from 18:00 to 21:00");
  });
});
