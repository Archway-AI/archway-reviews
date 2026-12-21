import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReviewsStudioHandler, startReviewsStudioServer } from "../src/studio/server.ts";

const ISSUER = "https://console.example.test";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const ENV = {
  REVIEWS_API_URL: "https://api.example.test",
  CONSOLE_OIDC_ISSUER: ISSUER,
  CONSOLE_OIDC_CLIENT_ID: "reviews-studio",
};

const noop = () => undefined;

function tokenBody(origin: string) {
  return JSON.stringify({
    code: "auth-code-1",
    codeVerifier: VERIFIER,
    redirectUri: `${origin}/auth/callback`,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  unhandled.length = 0;
});

describe("POST /api/auth/token and client disconnects", () => {
  it("passes the request signal to the upstream exchange", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      seen = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) =>
        seen?.addEventListener("abort", () => reject(seen?.reason)),
      );
    });
    const handler = createReviewsStudioHandler({ env: ENV, clientDir: "/nonexistent", fetchImpl });
    const origin = "https://studio.test";
    const pending = handler(
      new Request(`${origin}/api/auth/token`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
        body: tokenBody(origin),
        signal: controller.signal,
      }),
    );
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(seen?.aborted).toBe(false);
    controller.abort();
    expect(seen?.aborted).toBe(true);
    expect((await pending).status).toBe(502);
  });

  it("aborts the upstream call and stays healthy when the socket closes mid-exchange", async () => {
    process.on("unhandledRejection", onUnhandled);
    let seen: AbortSignal | undefined;
    const started = deferred<void>();
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      seen = init?.signal ?? undefined;
      started.resolve();
      return new Promise<Response>((_resolve, reject) =>
        seen?.addEventListener("abort", () => reject(seen?.reason)),
      );
    });
    const server = startReviewsStudioServer({
      env: ENV,
      fetchImpl,
      clientDir: "/nonexistent",
      port: 0,
    });
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const body = tokenBody(origin);
    const socket = connect(port, "127.0.0.1");
    socket.on("error", noop);
    socket.write(
      `POST /api/auth/token HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\n` +
        `Sec-Fetch-Site: same-origin\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    try {
      await started.promise;
      expect(seen?.aborted).toBe(false);
      socket.destroy();
      await vi.waitFor(() => expect(seen?.aborted).toBe(true), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
      const health = await fetch(`${origin}/api/health`);
      expect(health.status).toBe(200);
    } finally {
      socket.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
