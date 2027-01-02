import { EventEmitter } from "node:events";
import type { LookupAddress } from "node:dns";
import type { RequestOptions, request as nodeHttpsRequest } from "node:https";
import { describe, expect, it } from "vitest";
import {
  createPinnedHttpsTransport,
  pinnedLookup,
  selectPinnedIp,
  selectPinnedIps,
} from "../../src/service/pinned-https.ts";

const V6 = "2606:2800:220:1::1";
const V4 = "93.184.216.34";

type Lookup = NonNullable<RequestOptions["lookup"]>;

/** Drives the transport and returns the `lookup` the HTTPS request receives. */
async function capturedLookup(pinnedIp: string, pinnedIps?: readonly string[]): Promise<Lookup> {
  let captured: Lookup | undefined;
  const fake = ((options: RequestOptions) => {
    captured = options.lookup;
    const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    req.end = () => {};
    req.destroy = () => {};
    return req;
  }) as unknown as typeof nodeHttpsRequest;
  const transport = createPinnedHttpsTransport(fake);
  void transport({
    url: new URL("https://hooks.example.com/x"),
    pinnedIp,
    ...(pinnedIps ? { pinnedIps } : {}),
    headers: {},
    body: "{}",
    timeoutMs: 1000,
  }).catch(() => {});
  if (!captured) throw new Error("lookup not passed to request");
  return captured;
}

function callAll(lookup: Lookup, options: Record<string, unknown>) {
  return new Promise<{ err: unknown; result: unknown; family: number | undefined }>((resolve) => {
    (lookup as (h: string, o: unknown, cb: (...a: unknown[]) => void) => void)(
      "hooks.example.com",
      options,
      (err, result, family) => resolve({ err, result, family: family as number | undefined }),
    );
  });
}

describe("pinned HTTPS lookup", () => {
  const pins = selectPinnedIps([V6, V4])!;

  it("returns every validated address for { all: true } so IPv6 can fall back to IPv4", async () => {
    const lookup = await capturedLookup(selectPinnedIp([V6, V4])!, pins);
    const { err, result } = await callAll(lookup, { all: true });
    expect(err).toBeNull();
    expect(result as LookupAddress[]).toEqual([
      { address: V6, family: 6 },
      { address: V4, family: 4 },
    ]);
  });

  it("returns only the first address without { all: true }", async () => {
    const lookup = await capturedLookup(V6, pins);
    expect(await callAll(lookup, {})).toEqual({ err: null, result: V6, family: 6 });
  });

  it("keeps the single pinned address when no set is given", async () => {
    const lookup = await capturedLookup(V4);
    expect((await callAll(lookup, { all: true })).result).toEqual([{ address: V4, family: 4 }]);
  });

  it("honours options.family", async () => {
    const lookup = await capturedLookup(V6, pins);
    expect((await callAll(lookup, { all: true, family: 4 })).result).toEqual([
      { address: V4, family: 4 },
    ]);
    expect(await callAll(lookup, { family: 6 })).toEqual({ err: null, result: V6, family: 6 });
  });

  it("fails with ENOTFOUND when no address matches the requested family", async () => {
    const lookup = await capturedLookup(V4, [V4]);
    const { err } = await callAll(lookup, { family: 6 });
    expect(err).toMatchObject({ code: "ENOTFOUND", hostname: "hooks.example.com" });
  });

  it("never returns a blocked address, even from a bad pin set", async () => {
    const lookup = pinnedLookup(["127.0.0.1", "::1", "10.0.0.5", V4]);
    expect((await callAll(lookup, { all: true })).result).toEqual([{ address: V4, family: 4 }]);
    const blockedOnly = pinnedLookup(["169.254.169.254"]);
    expect((await callAll(blockedOnly, {})).err).toMatchObject({ code: "ENOTFOUND" });
  });

  it("refuses a resolved set that contains any private address", () => {
    expect(selectPinnedIps([V4, "fe80::1"])).toBeUndefined();
    expect(selectPinnedIps([])).toBeUndefined();
  });
});
