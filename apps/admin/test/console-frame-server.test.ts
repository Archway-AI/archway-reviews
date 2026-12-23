import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createReviewsStudioHandler } from "../src/studio/server.ts";
import { CONSOLE_URL, FRAME_ANSWER } from "./console-frame-fixture.ts";

const BEARER = { authorization: "Bearer person-token" };

async function ask(
  fetchImpl: typeof fetch,
  init: RequestInit = { headers: BEARER },
  env: Record<string, string> = { ARCHWAY_CONSOLE_URL: CONSOLE_URL },
) {
  const handler = createReviewsStudioHandler({ env, clientDir: "/nonexistent", fetchImpl });
  return handler(new Request("http://studio.example.test/api/console/frame", init));
}

const answering = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

describe("Console frame route", () => {
  it("asks Console as the person, sends nothing else and passes on only the frame's fields", async () => {
    const consoleFetch = answering({ ...FRAME_ANSWER, internal: "not for the browser" });
    const res = await ask(consoleFetch, { headers: { ...BEARER, cookie: "sid=1" } });
    expect(await res.json()).toEqual({ frame: FRAME_ANSWER });
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(consoleFetch).toHaveBeenCalledTimes(1);
    const [url, init] = consoleFetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(`${CONSOLE_URL}/api/apps/v1/frame`);
    expect(Object.keys(init?.headers ?? {}).toSorted()).toEqual(["accept", "authorization"]);
  });

  it.each([
    ["no Authorization header", {}, { ARCHWAY_CONSOLE_URL: CONSOLE_URL }],
    [
      "a non-bearer credential",
      { authorization: "Basic abc" },
      { ARCHWAY_CONSOLE_URL: CONSOLE_URL },
    ],
    ["no Console", BEARER, {}],
    ["a Console that is not https", BEARER, { ARCHWAY_CONSOLE_URL: "http://console.example.test" }],
  ])("does not call Console with %s", async (_name, headers, env) => {
    const consoleFetch = answering(FRAME_ANSWER);
    const res = await ask(consoleFetch, { headers }, env);
    expect(await res.json()).toEqual({ frame: null });
    expect(consoleFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["refuses the person", answering({ error: "unauthorized" }, 401)],
    ["is unavailable", answering({ error: "unavailable" }, 503)],
    ["cannot be reached", vi.fn<typeof fetch>(async () => Promise.reject(new Error("down")))],
    ["answers with a page", vi.fn<typeof fetch>(async () => new Response("<!doctype html>"))],
    ["answers another schema", answering({ ...FRAME_ANSWER, schema: "archway.console-frame.v2" })],
    [
      "names another host in a link",
      answering({ ...FRAME_ANSWER, links: { ...FRAME_ANSWER.links, home: "//evil.example.test" } }),
    ],
    [
      "gives an app a plain http address",
      answering({
        ...FRAME_ANSWER,
        apps: [{ ...FRAME_ANSWER.apps[0], url: "http://reviews.example.test/" }],
      }),
    ],
  ])("answers no frame when Console %s", async (_name, consoleFetch) => {
    const res = await ask(consoleFetch);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ frame: null });
  });

  it("only answers GET", async () => {
    const consoleFetch = answering(FRAME_ANSWER);
    expect((await ask(consoleFetch, { method: "POST", headers: BEARER })).status).toBe(405);
    expect(consoleFetch).not.toHaveBeenCalled();
  });

  describe("a Console that redirects", () => {
    let server: Server;
    let origin = "";
    const reached: string[] = [];
    beforeAll(async () => {
      server = createServer((req, res) => {
        reached.push(req.url ?? "");
        if (req.url === "/api/apps/v1/frame") res.writeHead(302, { location: "/elsewhere" }).end();
        else res.writeHead(200).end(JSON.stringify(FRAME_ANSWER));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    });
    afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

    it("is not followed, so the person's token goes nowhere else", async () => {
      const res = await ask((input, init) =>
        fetch(String(input).replace(CONSOLE_URL, origin), init),
      );
      expect(await res.json()).toEqual({ frame: null });
      expect(reached).toEqual(["/api/apps/v1/frame"]);
    });
  });
});
