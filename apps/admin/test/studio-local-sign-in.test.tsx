// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalStudioAuth } from "../src/studio/auth.ts";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { parseStudioSession } from "../src/studio/session.ts";
import { StudioApp, authGate, type StudioViews } from "../src/studio/StudioApp.tsx";
import { setValue } from "./dom-harness.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://studio.example.test";

function View() {
  return <p data-view="">The store's reviews</p>;
}
const VIEWS = new Proxy({}, { get: () => View }) as StudioViews;

const session = (signedIn: boolean) =>
  parseStudioSession({ mode: "live", authMode: "local", signedIn, brandName: "Acme Reviews" });

let cleanup = () => {};
afterEach(() => {
  cleanup();
  cleanup = () => {};
});

function render(signedIn: boolean, answers: Response[]) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    calls.push({ url: String(input), init });
    return answers.shift() ?? Response.json({ signedIn: false });
  });
  const auth = createLocalStudioAuth({
    signedIn,
    origin: ORIGIN,
    basePath: "/modules/reviews",
    fetchImpl,
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <StudioApp
        session={{ ...session(signedIn), basePath: "/modules/reviews" }}
        client={createSampleReviewsAdminClient()}
        views={VIEWS}
        auth={auth}
      />,
    ),
  );
  cleanup = () => {
    act(() => root.unmount());
    host.remove();
  };
  return { host, auth, calls };
}

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

async function submit(host: HTMLElement, password: string) {
  setValue(host.querySelector<HTMLInputElement>('input[type="password"]')!, password);
  act(() => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe("local admin sign-in form", () => {
  it("gates a local session on the sign-in state", () => {
    expect(authGate(session(false), "signed-out")).toBe("local-sign-in");
    expect(authGate(session(true), "unauthorized")).toBe("local-sign-in");
    expect(authGate(session(true), "signed-in")).toBe("studio");
  });

  it("posts the password, shows each error, then opens the Studio", async () => {
    const { host, calls } = render(false, [
      Response.json({ error: "invalid_password" }, { status: 401 }),
      Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "42" } }),
      new Response("down", { status: 502 }),
      Response.json({ signedIn: true }),
    ]);
    expect(host.querySelector("h1")?.textContent).toBe("Sign in to Acme Reviews");
    expect(host.querySelector("label")?.textContent).toBe("Admin password");
    expect(host.querySelector("[data-view]")).toBeNull();

    await submit(host, "wrong");
    expect(calls[0]?.url).toBe(`${ORIGIN}/modules/reviews/api/auth/local/login`);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ password: "wrong" });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "That password didn't work. Try again.",
    );

    await submit(host, "again");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Too many tries. Wait 42 seconds, then try again.",
    );

    await submit(host, "again");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Sign-in didn't finish. Try again.",
    );

    await submit(host, "right");
    expect(host.querySelector("[data-view]")?.textContent).toBe("The store's reviews");
    expect(host.querySelector('input[type="password"]')).toBeNull();
  });

  it("explains a secret mismatch between the API and Studio instead of looping", async () => {
    const { host } = render(false, [
      Response.json({ error: "api_secret_mismatch" }, { status: 502 }),
    ]);
    await submit(host, "right");
    const alert = host.querySelector('[role="alert"]')?.textContent ?? "";
    expect(alert).toContain("the Reviews API refused Studio");
    expect(alert).toContain("ADMIN_HMAC_SECRET");
    expect(host.querySelector("h1")?.textContent).toBe("Sign in to Acme Reviews");
    expect(host.querySelector("[data-view]")).toBeNull();
  });

  it("returns to the form after a 401, and after sign out", async () => {
    const { host, auth, calls } = render(true, []);
    expect(host.querySelector("[data-view]")).not.toBeNull();

    act(() => auth.markUnauthorized());
    expect(host.querySelector("h1")?.textContent).toBe("Your session ended");
    expect(host.querySelector('input[type="password"]')).not.toBeNull();

    cleanup();
    const second = render(true, []);
    act(() => second.auth.signOut());
    await settle();
    expect(second.calls[0]?.url).toBe(`${ORIGIN}/modules/reviews/api/auth/local/logout`);
    expect(second.calls[0]?.init?.method).toBe("POST");
    expect(second.host.querySelector("h1")?.textContent).toBe("Sign in to Acme Reviews");
    expect(calls).toHaveLength(0);
  });
});
