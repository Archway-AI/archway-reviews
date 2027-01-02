import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { SAMPLE_STORE, type StudioSession } from "../src/studio/session.ts";
import {
  TargetForm,
  buildTargetInput,
  canRunImport,
  createReadGate,
  memberRemovalNotice,
  type TargetFormState,
} from "../src/studio/views/CatalogView.tsx";

const FIXED_NOW = new Date("2026-11-24T12:00:00Z");

function runtime(client: ReviewsAdminClient): StudioRuntime {
  const session: StudioSession = {
    storeName: SAMPLE_STORE.name,
    storeDomain: SAMPLE_STORE.domain,
    timezone: SAMPLE_STORE.timezone,
    stores: [SAMPLE_STORE],
    peerApps: [],
    consoleUrl: null,
    mode: "sample",
    embedded: false,
    shopifyEmbedded: false,
    shopifyApiKey: null,
    operator: { name: "Alex Doe", initials: "AD" },
    publicKey: null,
    publicApiUrl: null,
    widgetApiUrl: null,
    playgroundUrl: null,
    oidc: null,
    checkoutAllowedOrigins: ["https://reviews.your-store.com"],
    customerAccountAllowedOrigins: ["https://reviews.your-store.com"],
    authMode: "none",
    signedIn: false,
    billingEnabled: true,
    brandName: "Archway Reviews",
    supportUrl: null,
    archwayIntegrationsEnabled: true,
  };
  return {
    client,
    session,
    location: { route: "catalog", tab: "syndication", focus: false, embedded: false },
    navigate: () => undefined,
    setTab: () => undefined,
    setFocus: () => undefined,
    notify: () => undefined,
    confirmedSteps: new Set(),
    setStepConfirmed: () => undefined,
    revision: 0,
    invalidate: () => undefined,
  };
}

const disabledEdit: TargetFormState = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "",
  savedEndpointUrl: "https://walmart.example.com/reviews?redacted",
  enabled: false,
  authHeaderName: "x-api-key",
  partnerAccountId: "acct-1",
  credential: "",
};

describe("P1 #3 delivery target edits", () => {
  it("never sends the redacted endpoint back and sends enabled explicitly", () => {
    const input = buildTargetInput(disabledEdit);
    expect(input).not.toHaveProperty("endpointUrl");
    expect(input.enabled).toBe(false);
    expect(
      buildTargetInput({ ...disabledEdit, endpointUrl: " https://new.example.com/r " }),
    ).toMatchObject({ endpointUrl: "https://new.example.com/r", enabled: false });
  });

  it("renders the Enabled toggle unchecked for a disabled target and keeps the endpoint out of inputs", () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const html = renderToStaticMarkup(
      <StudioProvider runtime={runtime(client)}>
        <TargetForm initial={disabledEdit} editing onDone={() => undefined} />
      </StudioProvider>,
    );
    expect(html).toMatch(/<button[^>]*role="checkbox"[^>]*aria-checked="false"[^>]*>/);
    expect(html).toContain("Leave blank to keep the saved endpoint");
    expect(html).not.toMatch(/<input[^>]*value="[^"]*redacted/);
  });

  it("locks the partner while editing, since the partner is the upsert key", () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const render = (editing: boolean) =>
      renderToStaticMarkup(
        <StudioProvider runtime={runtime(client)}>
          <TargetForm initial={disabledEdit} editing={editing} onDone={() => undefined} />
        </StudioProvider>,
      );
    const partnerSelect = /<select[^>]*>/.exec(render(true))?.[0] ?? "";
    expect(partnerSelect).toMatch(/disabled/);
    expect(/<select[^>]*>/.exec(render(false))?.[0] ?? "").not.toMatch(/disabled/);
  });

  it("the sample client keeps the saved endpoint when none is sent", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const [target] = await client.listSyndicationTargets();
    const saved = await client.upsertSyndicationTarget({
      partner: target!.partner,
      channel: target!.channel,
      transport: target!.transport,
      enabled: false,
    });
    expect(saved.endpointUrl).toBe(target!.endpointUrl);
    expect(saved.enabled).toBe(false);
  });
});

describe("P1 #4 product groups use groupKey", () => {
  it("sample client addresses groups by groupKey, not by row id", async () => {
    const client = createSampleReviewsAdminClient({ now: () => FIXED_NOW });
    const [group] = await client.listProductGroups();
    expect(group!.id).not.toBe(group!.groupKey);
    await expect(
      client.removeProductGroupMember(group!.id, group!.productIds[0]!),
    ).rejects.toMatchObject({ status: 404 });
    expect(await client.removeProductGroupMember(group!.groupKey, group!.productIds[0]!)).toEqual({
      removed: true,
    });
    expect(await client.removeProductGroupMember(group!.groupKey, "not-a-member")).toEqual({
      removed: false,
    });
  });

  it("turns { removed: false } into a visible warning", () => {
    expect(memberRemovalNotice({ removed: true })).toMatchObject({ tone: "ok" });
    expect(memberRemovalNotice({ removed: false })).toMatchObject({
      tone: "warn",
      title: "Product was not removed",
    });
  });
});

describe("P2 #10 import file reads", () => {
  it("only the newest read is current", () => {
    const gate = createReadGate();
    const first = gate.begin();
    const second = gate.begin();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    gate.supersede();
    expect(gate.isCurrent(second)).toBe(false);
  });

  it("disables Run import while reading or while a file error is shown", () => {
    const ready = { hasFormat: true, payload: "a,b", reading: false, fileError: null };
    expect(canRunImport(ready)).toBe(true);
    expect(canRunImport({ ...ready, reading: true })).toBe(false);
    expect(canRunImport({ ...ready, fileError: "larger than 5 MB" })).toBe(false);
    expect(canRunImport({ ...ready, payload: "  " })).toBe(false);
    expect(canRunImport({ ...ready, hasFormat: false })).toBe(false);
  });
});
