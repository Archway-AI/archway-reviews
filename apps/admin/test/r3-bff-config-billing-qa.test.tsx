import { connect, type AddressInfo } from "node:net";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { startReviewsStudioServer } from "../src/studio/server.ts";
import {
  runSubscribe,
  type PendingConfirmation,
  type SubscribeFlow,
} from "../src/studio/views/settings/BillingPanel.tsx";
import { ConfigTextarea, editedAfterApply } from "../src/studio/views/settings/ConfigPanel.tsx";
import { OffsetRecovery } from "../src/studio/views/reviews/OffsetRecovery.tsx";
import { QA_MAX_OFFSET, QA_PAGE_SIZE, QaPagination } from "../src/studio/views/reviews/QaTab.tsx";

const noop = () => undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("BFF aborts upstream work when the client disconnects", () => {
  it("aborts the signal passed to fetchImpl promptly", async () => {
    let seen: AbortSignal | undefined;
    const started = deferred<void>();
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
      seen = init?.signal ?? undefined;
      started.resolve();
      return new Promise<Response>(() => undefined); // never resolves
    });
    const server = startReviewsStudioServer({
      env: { REVIEWS_API_URL: "https://api.example.test" },
      fetchImpl,
      clientDir: "/nonexistent",
      port: 0,
    });
    await new Promise((r) => server.once("listening", r));
    const { port } = server.address() as AddressInfo;
    const socket = connect(port, "127.0.0.1");
    socket.on("error", noop);
    socket.write(
      "GET /api/v1/admin/reviews HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer t\r\n\r\n",
    );
    try {
      await started.promise;
      expect(seen?.aborted).toBe(false);
      const t0 = Date.now();
      socket.destroy();
      await vi.waitFor(() => expect(seen?.aborted).toBe(true), { timeout: 2_000 });
      expect(Date.now() - t0).toBeLessThan(2_000);
    } finally {
      socket.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

const renderTextarea = (applying: boolean) =>
  renderToStaticMarkup(
    <ConfigTextarea
      id="x"
      value="{}"
      applying={applying}
      focus={false}
      invalid={false}
      onChange={noop}
    />,
  );

const selection = (tier: "growth" | "scale") => ({
  planTier: tier,
  billingInterval: "monthly" as const,
  trialDays: null,
});

const subscribeInput = (tier: "growth" | "scale") =>
  ({ planTier: tier, billingInterval: "monthly", returnUrl: "https://x.test" }) as never;

const markup = (node: React.ReactElement) => renderToStaticMarkup(node);

describe("Config apply keeps newer edits", () => {
  it("clears the draft only when it still equals what was applied", () => {
    expect(editedAfterApply("{}", "{}", "{}")).toBeNull();
    expect(editedAfterApply('{"a":1}', '{"a":2}', '{"a":1}')).toBe('{"a":1}');
  });

  it("makes the textarea read-only while Apply is in flight", () => {
    expect(renderTextarea(true)).toContain('readOnly=""');
    expect(renderTextarea(false)).not.toContain("readOnly");
  });
});

describe("Billing subscribe ignores superseded requests", () => {
  it("shows only the second confirmation and clears the old one at the second submit", async () => {
    const shown: (PendingConfirmation | null)[] = [];
    const flow: SubscribeFlow = {
      counter: { current: 0 },
      setConfirmation: (c) => shown.push(c),
      create: vi.fn(),
    };
    const first = deferred<{ confirmationUrl: string }>();
    const second = deferred<{ confirmationUrl: string }>();
    const create = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const f = { ...flow, create };

    const p1 = runSubscribe(f, subscribeInput("growth"), selection("growth"));
    expect(shown).toEqual([null]);
    const p2 = runSubscribe(f, subscribeInput("scale"), selection("scale"));
    expect(shown).toEqual([null, null]); // cleared as the second submit starts
    second.resolve({ confirmationUrl: "https://shop.test/second" });
    await p2;
    first.resolve({ confirmationUrl: "https://shop.test/first" });
    await p1;
    expect(shown).toHaveLength(3);
    expect(shown[2]?.url).toBe("https://shop.test/second");
  });

  it("drops errors from a superseded request but surfaces the latest one", async () => {
    const setConfirmation = vi.fn();
    const first = deferred<{ confirmationUrl: string }>();
    const create = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ confirmationUrl: "https://shop.test/ok" });
    const f: SubscribeFlow = { counter: { current: 0 }, setConfirmation, create };
    const sel = { planTier: "growth", billingInterval: "monthly", trialDays: null } as const;
    const p1 = runSubscribe(f, {} as never, sel);
    await runSubscribe(f, {} as never, sel);
    first.reject(new Error("stale"));
    await expect(p1).resolves.toBeUndefined();
    const failing: SubscribeFlow = {
      counter: { current: 0 },
      setConfirmation,
      create: () => Promise.reject(new Error("latest")),
    };
    await expect(runSubscribe(failing, {} as never, sel)).rejects.toThrow("latest");
  });
});

describe("QA pagination cap", () => {
  it("disables Next and shows the filter hint at the backend cap", () => {
    const html = markup(
      <QaPagination
        offset={QA_MAX_OFFSET - QA_PAGE_SIZE + QA_PAGE_SIZE}
        count={QA_PAGE_SIZE}
        onPrevious={noop}
        onNext={noop}
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Next/);
    expect(html).toContain("Narrow your filters to browse beyond the first 10,000 results.");
  });

  it("still allows Next just below the cap, with no hint", () => {
    const html = markup(
      <QaPagination
        offset={QA_MAX_OFFSET - QA_PAGE_SIZE}
        count={QA_PAGE_SIZE}
        onPrevious={noop}
        onNext={noop}
      />,
    );
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Next/);
    expect(html).not.toContain("Narrow your filters");
  });

  it("offers Previous and Back to page 1 when a later page errors", () => {
    const html = markup(<OffsetRecovery offset={100} onPrevious={noop} onFirstPage={noop} />);
    expect(html).toContain("Previous");
    expect(html).toContain("Back to page 1");
    expect(markup(<OffsetRecovery offset={0} onPrevious={noop} onFirstPage={noop} />)).toBe("");
  });
});
