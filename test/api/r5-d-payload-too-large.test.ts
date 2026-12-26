// R5 group D: a body stream that fails with PayloadTooLargeError leaves the admin moderation,
// admin profile, collection and config-v1 handlers, so the server answers 413 and not 400 or 500.
// An ordinary malformed JSON body keeps its current 400.
import { describe, expect, it, vi } from "vitest";
import { createAdminModerationHandler } from "../../src/api/admin-moderation.ts";
import { createAdminProfileHandler } from "../../src/api/admin-profile.ts";
import { createCollectionHandler } from "../../src/api/collection.ts";
import { createConfigV1HttpHandler } from "../../src/api/config-v1.ts";

const auth = { tenantId: "00000000-0000-4000-8000-000000000001", actor: personLead() };

function personLead() {
  return { kind: "person", id: "person-lead", role: "lead" } as const;
}

/** A service whose every method is a spy that fails the test if the handler reaches it. */
function untouchedService() {
  const calls: string[] = [];
  const service = new Proxy(
    {},
    {
      get: (_, name) =>
        vi.fn(async () => {
          calls.push(String(name));
          throw new Error(`unexpected call to ${String(name)}`);
        }),
    },
  );
  return { service: service as never, calls };
}

const tooLargeBody = () =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(
        Object.assign(new Error("payload_too_large"), { name: "PayloadTooLargeError" }),
      );
    },
  });

function post(url: string, body: string | ReadableStream<Uint8Array>) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.7" },
    body,
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
}

interface Case {
  readonly name: string;
  readonly url: string;
  readonly handler: () => {
    readonly run: (request: Request) => Promise<Response>;
    readonly calls: string[];
  };
  /** What a body that is not JSON answers today. */
  readonly malformed: { readonly status: number; readonly body: unknown };
}

const cases: Case[] = [
  {
    name: "admin moderation",
    url: "https://reviews.example.org/v1/admin/moderation/items/review-1/decide",
    handler: () => {
      const { service, calls } = untouchedService();
      const run = createAdminModerationHandler({
        core: service,
        requests: service,
        authenticate: async () => auth,
      });
      return { run, calls };
    },
    malformed: {
      status: 400,
      body: { error: "invalid_command", detail: { expected: "{ decision, commandId }" } },
    },
  },
  {
    name: "admin profile",
    url: "https://reviews.example.org/v1/admin/profile/diff",
    handler: () => {
      const { service, calls } = untouchedService();
      const run = createAdminProfileHandler({ core: service, authenticate: async () => auth });
      return { run, calls };
    },
    malformed: {
      status: 400,
      body: { error: "profile_invalid", detail: { issues: ["Expected { proposal }"] } },
    },
  },
  {
    name: "collection",
    url: "https://reviews.example.org/v1/pk_abcdefghijkl/reviews",
    handler: () => {
      const { service, calls } = untouchedService();
      const run = createCollectionHandler({ collection: service, requests: service });
      return { run, calls };
    },
    malformed: { status: 400, body: { error: "invalid_content" } },
  },
  {
    name: "config v1",
    url: "https://reviews.example.org/v1/config/validate",
    handler: () => {
      const { service, calls } = untouchedService();
      const run = createConfigV1HttpHandler({
        configV1: service,
        authenticate: async () => auth,
        listMcpTools: () => [],
      });
      return { run, calls };
    },
    malformed: {
      status: 400,
      body: { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
    },
  },
];

describe.each(cases)("$name POST failure mapping", (c) => {
  it("lets an oversized-payload error out of the handler so the server answers 413", async () => {
    const { run, calls } = c.handler();
    await expect(run(post(c.url, tooLargeBody()))).rejects.toMatchObject({
      name: "PayloadTooLargeError",
    });
    expect(calls).toEqual([]);
  });

  it("still answers 400 for a body that is not JSON", async () => {
    const { run, calls } = c.handler();
    const res = await run(post(c.url, "not json"));
    expect(res.status).toBe(c.malformed.status);
    expect(await res.json()).toEqual(c.malformed.body);
    expect(calls).toEqual([]);
  });
});
