import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ModerationItem } from "../../../src/domain/views.ts";
import { ReviewsAdminApiError, type ReviewsAdminClient } from "../src/client.ts";
import {
  bindTenant,
  canMutate,
  SETUP_STATUS_KEY,
  StudioProvider,
  type StudioRuntime,
  tenantBlock,
  useAction,
  useReadAction,
} from "../src/studio/runtime.tsx";
import { parseStudioSession, sampleStudioSession } from "../src/studio/session.ts";
import type { StudioSession } from "../src/studio/session.ts";
import { ApplyApproval } from "../src/studio/ui.tsx";
import { activeAlertState, describeActivityEntry } from "../src/studio/views/ActivityView.tsx";
import {
  addablePartners,
  buildTargetInput,
  expectedUpdatedAtFor,
  GROUP_KEY_PATTERN,
  type TargetFormState,
  validateGroupKey,
} from "../src/studio/views/CatalogView.tsx";
import { BlindQueueList, dialogAfterConflict } from "../src/studio/views/reviews/QueueTab.tsx";
import { setupStatus } from "./setup-fixture.ts";

const TENANT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

const standalone = parseStudioSession({ mode: "live" });
const shopify = parseStudioSession({
  mode: "live",
  shopifyEmbedded: true,
  shopifyApiKey: "k",
  storeName: "A",
  storeDomain: "a.myshopify.com",
  timezone: "UTC",
});

const setup = (host: { shopDomain?: string | null; storefrontBaseUrl?: string | null }) =>
  setupStatus({
    tenantId: TENANT_ID,
    host: { kind: "shopify", shopDomain: null, storefrontBaseUrl: null, ...host },
  });

function runtimeFor(session: StudioSession, notify = vi.fn()): StudioRuntime {
  return {
    client: {} as ReviewsAdminClient,
    session,
    location: { route: "reviews", tab: null, focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify,
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}

function renderIn(
  session: StudioSession,
  setupData: unknown,
  node: React.ReactNode,
  notify = vi.fn(),
) {
  const preload = new Map<string, unknown>(setupData ? [[SETUP_STATUS_KEY, setupData]] : []);
  return renderToStaticMarkup(
    <StudioProvider runtime={runtimeFor(session, notify)} preload={preload}>
      {node}
    </StudioProvider>,
  );
}

/** Renders once and hands back the mutation and read helpers the hooks produced. */
function captureActions(session: StudioSession, setupData: unknown, notify = vi.fn()) {
  const mutation = vi.fn(async () => "done");
  const read = vi.fn(async () => "read");
  const captured: {
    action?: ReturnType<typeof useAction<[], string>>;
    reader?: ReturnType<typeof useReadAction<[], string>>;
  } = {};
  function Probe() {
    captured.action = useAction(mutation, { invalidate: false });
    captured.reader = useReadAction(read);
    return null;
  }
  renderIn(session, setupData, <Probe />, notify);
  return { mutation, read, notify, action: captured.action!, reader: captured.reader! };
}

describe("P1 #1 mutations wait for a verified store", () => {
  it("never runs a mutation while the store is verifying", async () => {
    const { mutation, notify, action } = captureActions(standalone, null);
    expect(action.blocked).toBe(true);
    expect(action.disabled).toBe(true);
    expect(await action.run()).toBeUndefined();
    expect(mutation).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ tone: "err", title: "Checking which store you're signed in to" }),
    );
  });

  it("never runs a mutation on a store mismatch", async () => {
    const { mutation, action } = captureActions(shopify, setup({ shopDomain: "b.myshopify.com" }));
    expect(action.blocked).toBe(true);
    await action.run();
    expect(mutation).not.toHaveBeenCalled();
  });

  it("runs the mutation once the store is verified, and in sample mode", async () => {
    const verified = captureActions(standalone, setup({ shopDomain: "b.myshopify.com" }));
    expect(verified.action.blocked).toBe(false);
    expect(await verified.action.run()).toBe("done");
    expect(verified.mutation).toHaveBeenCalledOnce();

    const sample = captureActions(sampleStudioSession(), null);
    expect(sample.action.disabled).toBe(false);
    expect(await sample.action.run()).toBe("done");
  });

  it("lets read-only helpers run while the store is still verifying", async () => {
    const { read, reader } = captureActions(standalone, null);
    expect(await reader.run()).toBe("read");
    expect(read).toHaveBeenCalledOnce();
  });

  it("blocks unverified stores with retry copy", () => {
    const unverified = {
      state: "unverified",
      store: { name: "", domain: "", timezone: "UTC" },
      error: 1,
    } as const;
    expect(canMutate(unverified)).toBe(false);
    expect(tenantBlock(unverified)?.title).toBe("We couldn't confirm your store");
  });

  it("disables queue Publish, Reject and media decisions when no handlers are wired", () => {
    const html = renderToStaticMarkup(<BlindQueueList items={[queueItem(1, true)]} />);
    for (const label of ["Publish", "Reject…", "Reject media"])
      expect(html).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*>${label}<`));
  });
});

describe("P1 #2 an authenticated tenant with no shop or storefront", () => {
  it("calls it the merchant's store rather than showing an internal ID as its name", () => {
    expect(bindTenant(standalone, { status: "ready", data: setup({}) } as never)).toEqual({
      state: "verified",
      tenantId: TENANT_ID,
      store: { name: "Your store", domain: "", timezone: "UTC" },
    });
  });

  it("never shows 'Not confirmed yet' while approval is enabled", () => {
    const html = renderIn(
      standalone,
      setup({}),
      <ApplyApproval summary="Apply" onApprove={vi.fn()} />,
    );
    expect(html).not.toContain("Not confirmed yet");
    expect(html).toMatch(/data-apply-store=""[^>]*>Your store</);
    expect(html).toContain(`No address yet. Store ID ${TENANT_ID}`);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Approve and apply/);
  });

  it("keeps a Shopify frame blocked when the tenant has no shop domain", () => {
    expect(bindTenant(shopify, { status: "ready", data: setup({}) } as never).state).toBe(
      "mismatch",
    );
    // A storefront URL is not proof of the Shopify shop the frame belongs to.
    expect(
      bindTenant(shopify, {
        status: "ready",
        data: setup({ storefrontBaseUrl: "https://a.myshopify.com" }),
      } as never).state,
    ).toBe("mismatch");
    const html = renderIn(
      shopify,
      setup({}),
      <ApplyApproval summary="Apply" onApprove={vi.fn()} />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve and apply/);
  });
});

const newForm: TargetFormState = {
  partner: "target",
  channel: "retail_syndication",
  transport: "https_push",
  endpointUrl: "https://partner.example.com/r",
  savedEndpointUrl: null,
  enabled: true,
  authHeaderName: "",
  partnerAccountId: "",
  credential: "",
};

describe("P1 #3 and P2 #1 delivery target locking in Studio", () => {
  it("sends createOnly from the Add form and a version from Edit", () => {
    expect(buildTargetInput(newForm)).toMatchObject({ createOnly: true });
    const edit = buildTargetInput({ ...newForm, expectedUpdatedAt: "2026-01-01T00:00:00.000Z" });
    expect(edit).toMatchObject({ expectedUpdatedAt: "2026-01-01T00:00:00.000Z" });
    expect(edit).not.toHaveProperty("createOnly");
  });

  it("offers only partners without a target in the Add form", () => {
    const options = addablePartners([{ partner: "walmart" }, { partner: "target" }]);
    expect(options.map((o) => o.value)).not.toContain("walmart");
    expect(options.map((o) => o.value)).not.toContain("target");
    expect(options.length).toBeGreaterThan(0);
  });

  it("sends the listed updatedAt with Disable", () => {
    expect(expectedUpdatedAtFor({ updatedAt: new Date("2026-03-04T05:06:07.089Z") })).toBe(
      "2026-03-04T05:06:07.089Z",
    );
  });
});

function queueItem(n: number, withMedia = false): ModerationItem {
  return {
    review: {
      id: "r1",
      authorDisplayName: "Sam",
      pending: { n, title: "t", body: "b", screening: "clean", flags: [] },
      media: withMedia ? [{ id: "m1", kind: "image", status: "visible" }] : [],
    },
    published: null,
  } as unknown as ModerationItem;
}

describe("P2 #6 decision conflicts revalidate the open review", () => {
  const conflict = new ReviewsAdminApiError(409, "stale_revision", "stale");

  it("closes the evidence dialog when the review was decided", async () => {
    const client = { getModerationItem: vi.fn(async () => Promise.reject(conflict)) };
    expect(await dialogAfterConflict(client, queueItem(2))).toBe("close");
  });

  it("closes the dialog when a newer revision replaced the pending one", async () => {
    const client = { getModerationItem: vi.fn(async () => queueItem(3)) };
    expect(await dialogAfterConflict(client, queueItem(2))).toBe("close");
  });

  it("keeps the dialog while the same revision is still pending", async () => {
    const client = { getModerationItem: vi.fn(async () => queueItem(2)) };
    expect(await dialogAfterConflict(client, queueItem(2))).toBe("keep");
  });

  it("reports a reload failure instead of swallowing it", async () => {
    const client = {
      getModerationItem: vi.fn(async () => Promise.reject(new ReviewsAdminApiError(500, "x", "x"))),
    };
    expect(await dialogAfterConflict(client, queueItem(2))).toBe("error");
  });
});

describe("P2 #7 a failed active-alert refresh is never 'Resolved'", () => {
  const alert = {
    kind: "alert",
    id: "a1",
    alert: { kind: "decision_sla", active: false },
  } as const;

  it("reads stale active-alert data as unavailable", () => {
    const state = activeAlertState({
      status: "ready",
      refreshing: false,
      refreshError: new Error("down"),
    });
    expect(state).toBe("error");
    const copy = describeActivityEntry({ ...alert, activeState: state } as never);
    expect(copy.status).toBe("Status unavailable");
  });

  it("still says Resolved when fresh data marks the alert inactive", () => {
    const state = activeAlertState({
      status: "ready",
      refreshing: false,
      refreshError: null,
    });
    expect(state).toBe("ready");
    expect(describeActivityEntry({ ...alert, activeState: state } as never).status).toBe(
      "Resolved",
    );
    expect(activeAlertState({ status: "error" })).toBe("error");
  });
});

describe("P2 #11 group keys match the API's safe-key rule", () => {
  it("accepts slash-containing keys like season/winter", () => {
    expect(validateGroupKey("season/winter")).toBeNull();
    expect(validateGroupKey("Brand:Acme.v2")).toBeNull();
    expect(validateGroupKey("has space")).not.toBeNull();
    expect(validateGroupKey("x".repeat(129))).not.toBeNull();
  });

  it("mirrors isSafeKey from the domain", async () => {
    const { isSafeKey } = await import("../../../src/domain/content.ts");
    for (const key of [
      "season/winter",
      "a",
      "A_b-c:d.e/f",
      "bad key",
      "émoji",
      "",
      "x".repeat(128),
      "x".repeat(129),
    ])
      expect(GROUP_KEY_PATTERN.test(key)).toBe(isSafeKey(key));
  });
});
