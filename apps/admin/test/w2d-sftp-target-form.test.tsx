import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SyndicationTargetView } from "../../../src/service/retail-syndication-delivery.ts";
import type { AdminSyndicationAnalytics, ReviewsAdminClient } from "../src/client.ts";
import { StudioProvider, type StudioRuntime } from "../src/studio/runtime.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { sampleStudioSession } from "../src/studio/session.ts";
import {
  CATALOG_RESOURCE_KEYS,
  SyndicationAnalyticsTables,
  TargetForm,
  buildTargetInput,
  formatSuccessRate,
  targetFormFor,
  validateSftpForm,
  type TargetFormState,
} from "../src/studio/views/CatalogView.tsx";

function runtime(): StudioRuntime {
  return {
    client: new Proxy({}, { get: () => () => Promise.resolve(undefined) }) as ReviewsAdminClient,
    session: sampleStudioSession({ publicApiUrl: "https://reviews.example.com" }),
    location: { route: "catalog", tab: "syndication", focus: false, embedded: false },
    navigate: vi.fn(),
    setTab: vi.fn(),
    setFocus: vi.fn(),
    notify: vi.fn(),
    confirmedSteps: new Set(),
    setStepConfirmed: vi.fn(),
    revision: 0,
    invalidate: vi.fn(),
  };
}
const render = (node: ReactNode) =>
  renderToStaticMarkup(<StudioProvider runtime={runtime()}>{node}</StudioProvider>);

const FAKE_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-TEST-KEY\n-----END OPENSSH PRIVATE KEY-----\n";

const sftpForm: TargetFormState = {
  partner: "walmart",
  channel: "retail_syndication",
  transport: "sftp_direct",
  endpointUrl: "https://ignored.example.com",
  savedEndpointUrl: null,
  enabled: true,
  authHeaderName: "x-ignored",
  partnerAccountId: "",
  credential: FAKE_KEY,
  sftpHost: " sftp.partner.example.com ",
  sftpPort: "2222",
  sftpUsername: "archway",
  sftpRemotePath: "/inbound",
  sftpHostPublicKey: "ssh-ed25519 AAAAFAKE",
  sftpHostKeySha256: "SHA256:fake",
};

describe("sftp_direct target form", () => {
  it("builds the sftp fields, and drops the URL and header an sftp target does not have", () => {
    expect(buildTargetInput(sftpForm)).toEqual({
      partner: "walmart",
      channel: "retail_syndication",
      transport: "sftp_direct",
      enabled: true,
      credential: FAKE_KEY,
      sftpHost: "sftp.partner.example.com",
      sftpPort: 2222,
      sftpUsername: "archway",
      sftpRemotePath: "/inbound",
      sftpHostKeySha256: "SHA256:fake",
      sftpHostPublicKey: "ssh-ed25519 AAAAFAKE",
      createOnly: true,
    });
  });

  it("omits an empty port so the server default applies, and sends no sftp field for https", () => {
    expect(buildTargetInput({ ...sftpForm, sftpPort: "" })).not.toHaveProperty("sftpPort");
    const https = buildTargetInput({ ...sftpForm, transport: "https_push" });
    expect(https).toMatchObject({ endpointUrl: "https://ignored.example.com" });
    for (const key of Object.keys(https)) expect(key.startsWith("sftp")).toBe(false);
  });

  it("asks for each required sftp field and for the key on a new target only", () => {
    expect(validateSftpForm(sftpForm, false)).toBeNull();
    expect(
      validateSftpForm({ ...sftpForm, transport: "https_push", sftpHost: "" }, false),
    ).toBeNull();
    for (const key of [
      "sftpHost",
      "sftpUsername",
      "sftpRemotePath",
      "sftpHostPublicKey",
      "sftpHostKeySha256",
    ] as const) {
      expect(validateSftpForm({ ...sftpForm, [key]: " " }, false)).toEqual(expect.any(String));
    }
    expect(validateSftpForm({ ...sftpForm, sftpPort: "22a" }, false)).toMatch(/port/);
    expect(validateSftpForm({ ...sftpForm, credential: "" }, false)).toMatch(/private key/);
    expect(validateSftpForm({ ...sftpForm, credential: "" }, true)).toBeNull();
  });

  it("fills an edit from the view and leaves the host key line for the user to paste again", () => {
    const view: SyndicationTargetView = {
      id: "t",
      partner: "walmart",
      channel: "retail_syndication",
      transport: "sftp_direct",
      endpointUrl: "sftp://sftp.partner.example.com:22/inbound",
      partnerAccountId: null,
      authHeaderName: "authorization",
      hasCredential: true,
      sftp: {
        host: "sftp.partner.example.com",
        port: 22,
        username: "archway",
        remotePath: "/inbound",
        hostKeySha256: "SHA256:fake",
      },
      enabled: true,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-03-04T05:06:07.089Z"),
    };
    expect(targetFormFor(view)).toMatchObject({
      transport: "sftp_direct",
      sftpHost: "sftp.partner.example.com",
      sftpPort: "22",
      sftpUsername: "archway",
      sftpRemotePath: "/inbound",
      sftpHostKeySha256: "SHA256:fake",
      sftpHostPublicKey: "",
      credential: "",
    });
  });

  it("shows the sftp fields and hides the endpoint URL and header name for sftp_direct only", () => {
    const sftp = render(<TargetForm initial={sftpForm} editing={false} onDone={() => {}} />);
    expect(sftp).toContain("Secure file transfer");
    for (const label of [
      "Server address",
      "Username",
      "Host key",
      "Host key fingerprint",
      "Private key",
    ]) {
      expect(sftp).toContain(label);
    }
    expect(sftp).not.toContain("Delivery address");
    expect(sftp).not.toContain("Credential header name");
    expect(sftp).toContain("<textarea");

    const https = render(
      <TargetForm
        initial={{ ...sftpForm, transport: "https_push" }}
        editing={false}
        onDone={() => {}}
      />,
    );
    expect(https).toContain("Delivery address");
    for (const form of [sftp, https]) {
      expect(form).toContain("Save partner");
      expect(form).not.toMatch(/<details[^>]*>.*For developers/s);
      expect(form).toMatch(/For developers.*(Host key|Credential header name)/s);
    }
    expect(https).not.toContain("Server address");
  });
});

const analytics: AdminSyndicationAnalytics = {
  windowDays: 30,
  generatedAt: new Date("2026-12-24T00:00:00Z"),
  partners: [
    {
      targetId: "t1",
      partner: "walmart",
      channel: "retail_syndication",
      transport: "sftp_direct",
      enabled: true,
      deliveries: { delivered: 3, failed: 1, deadLetter: 1, pending: 0 },
      successRate: 0.6,
      reviewsSyndicated: 9,
      removalBatchesDelivered: 1,
      lastSuccessfulSyncAt: new Date("2026-12-23T00:00:00Z"),
    },
    {
      targetId: "t2",
      partner: "target",
      channel: "retail_syndication",
      transport: "https_push",
      enabled: false,
      deliveries: { delivered: 0, failed: 0, deadLetter: 0, pending: 0 },
      successRate: null,
      reviewsSyndicated: null,
      removalBatchesDelivered: 0,
      lastSuccessfulSyncAt: null,
    },
  ],
  feeds: [
    {
      channel: "google_v2_4",
      pullCount: 4,
      reviewsLastPull: 12,
      lastPulledAt: new Date("2026-12-22T00:00:00Z"),
    },
    { channel: "tiktok_shop", pullCount: 0, reviewsLastPull: null, lastPulledAt: null },
  ],
};

describe("Reach & health tables", () => {
  it("renders partner health and feed pulls", () => {
    const html = render(<SyndicationAnalyticsTables analytics={analytics} />);
    expect(html).toContain("Walmart");
    expect(html).toContain("60%");
    expect(html).toContain("1 failed · 1 dead-lettered");
    expect(html).toContain("(disabled)");
    expect(html).toContain("Never");
    expect(html).toContain("Google Product Reviews");
    expect(html).toContain("TikTok Shop");
  });

  it("formats an empty success rate as a dash", () => {
    expect(formatSuccessRate(null)).toBe("-");
    expect(formatSuccessRate(0.666)).toBe("67%");
  });

  it("has its own resource key and a sample client answer that matches the shape", async () => {
    expect(CATALOG_RESOURCE_KEYS.syndicationAnalytics).toBe("getSyndicationAnalytics");
    const client = createSampleReviewsAdminClient();
    const report = await client.getSyndicationAnalytics(30);
    expect(report.windowDays).toBe(30);
    expect(report.feeds.map((f) => f.channel)).toEqual([
      "google_v2_4",
      "meta_commerce",
      "tiktok_shop",
      "retail_syndication",
    ]);
    await expect(client.getSyndicationAnalytics(0)).rejects.toMatchObject({ status: 400 });
  });
});
