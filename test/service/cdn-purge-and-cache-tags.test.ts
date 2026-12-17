import { expect, it, vi } from "vitest";
import { createCdnPurgeAdapter } from "../../src/service/cdn-purge.ts";

const cloudflare = { provider: "cloudflare", zoneId: "zone_1", apiToken: "private-token" } as const;
const fastly = { provider: "fastly", serviceId: "service-2", apiKey: "private-key" } as const;
const keys = Array.from({ length: 257 }, (_, i) => "review:" + i);

it("filters unsafe and duplicate tags and purges Cloudflare in batches of 30", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
  const purge = createCdnPurgeAdapter({ ...cloudflare, fetchImpl }).toPurgeCdnCallback();
  await purge(["", "bad tag", "bad\n", "bad,tag", "bad\0"]);
  expect(fetchImpl).not.toHaveBeenCalled();
  await purge([...keys.slice(0, 31), "review:0"]);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [i, [url, init]] of fetchImpl.mock.calls.entries()) {
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone_1/purge_cache");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer private-token");
    expect(JSON.parse(String(init?.body))).toEqual({ tags: keys.slice(i * 30, i ? 31 : 30) });
  }
});
it("purges Fastly in batches of 256 with no response body required", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  await createCdnPurgeAdapter({ ...fastly, fetchImpl }).toPurgeCdnCallback()(keys);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [i, [url, init]] of fetchImpl.mock.calls.entries()) {
    expect(url).toBe("https://api.fastly.com/service/service-2/purge");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    const headers = new Headers(init?.headers);
    expect(headers.get("fastly-key")).toBe("private-key");
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("surrogate-key")).toBe(keys.slice(i * 256, (i + 1) * 256).join(" "));
  }
});
it.each([
  "http://example.org",
  "https://u:p@example.org",
  "https://example.org?q",
  "https://example.org#fragment",
  "invalid",
])("rejects endpoint %s", (endpoint) => {
  expect(() => createCdnPurgeAdapter({ ...fastly, endpoint })).toThrow();
});
it("rejects invalid identifiers", () => {
  expect(() => createCdnPurgeAdapter({ ...cloudflare, zoneId: "../zone" })).toThrow();
  expect(() => createCdnPurgeAdapter({ ...fastly, serviceId: "a".repeat(129) })).toThrow();
});
it.each([cloudflare, fastly])(
  "fails closed without leaking credentials for $provider",
  async (config) => {
    for (const fetchImpl of [
      async () => new Response("private-token", { status: 503 }),
      async () => {
        throw new Error("private-key private-token");
      },
    ]) {
      await expect(
        createCdnPurgeAdapter({ ...config, fetchImpl }).toPurgeCdnCallback()(keys),
      ).rejects.toThrow(/^(?!.*private-).+$/);
    }
  },
);
it.each(["invalid", "null", "{}", '{"success":false}', '{"success":"true"}'])(
  "requires explicit Cloudflare success for %s",
  async (body) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body));
    await expect(
      createCdnPurgeAdapter({
        ...cloudflare,
        endpoint: "http://[::1]:8000/v4/",
        fetchImpl,
      }).toPurgeCdnCallback()(keys),
    ).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "http://[::1]:8000/v4/zones/zone_1/purge_cache",
      expect.anything(),
    );
  },
);
