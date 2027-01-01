// @vitest-environment happy-dom
import { act, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useConsoleFrame } from "../src/studio/console-frame.ts";
import type { StudioAuth } from "../src/studio/auth.ts";
import { CONSOLE_URL, FRAME_ANSWER } from "./console-frame-fixture.ts";
import { DraftGuard } from "../src/studio/DraftGuard.tsx";
import { StudioApp } from "../src/studio/StudioApp.tsx";
import { createSampleReviewsAdminClient } from "../src/studio/sample-data.ts";
import { parseStudioSession } from "../src/studio/session.ts";
import { byText, click, mount, setValue, settle } from "./dom-harness.tsx";

vi.mock("../src/studio/console-frame.ts", async (load) => {
  const actual = await load<typeof import("../src/studio/console-frame.ts")>();
  return { ...actual, useConsoleFrame: vi.fn(actual.useConsoleFrame) };
});

const destination = "https://console.example.invalid/stores?source=reviews";
let view: ReturnType<typeof mount>;
afterEach(() => {
  view?.unmount();
  vi.mocked(useConsoleFrame).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function OtherPage() {
  return <p>Other page</p>;
}

async function workspace(
  embedded: boolean,
  consoleUrl: string | null,
  options: { auth?: StudioAuth; two?: boolean; unverified?: boolean } = {},
) {
  vi.useFakeTimers();
  const assign = vi.spyOn(window.location, "assign").mockImplementation(() => {});
  const discard = vi.fn();
  const discardOther = vi.fn();
  function Field({ other = false }: { other?: boolean }) {
    const [text, setText] = useState("");
    return (
      <>
        <input
          aria-label={other ? "Other draft" : "Draft"}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        <DraftGuard
          dirty={!!text}
          discard={() => {
            if (other) discardOther();
            else discard();
            setText("");
          }}
        />
      </>
    );
  }
  function Editor() {
    return (
      <>
        <Field />
        {options.two && <Field other />}
      </>
    );
  }
  const client = createSampleReviewsAdminClient();
  if (options.unverified)
    vi.spyOn(client, "getSetupStatus").mockRejectedValue(new Error("Setup unavailable"));
  view = mount(
    <StudioApp
      client={client}
      session={parseStudioSession({
        embedded,
        consoleUrl,
        ...(options.auth ? { mode: "live", storeName: "Previous shop" } : {}),
      })}
      {...(options.auth ? { auth: options.auth } : {})}
      initialLocation={{ route: "reviews", tab: null, focus: false, embedded }}
      views={{
        overview: OtherPage,
        reviews: Editor,
        widgets: OtherPage,
        collect: OtherPage,
        cro: OtherPage,
        catalog: OtherPage,
        analytics: OtherPage,
        activity: OtherPage,
        settings: OtherPage,
      }}
    />,
  );
  await settle();
  return {
    client,
    assign,
    discard,
    discardOther,
    input: view.container.querySelector<HTMLInputElement>('input[aria-label="Draft"]')!,
  };
}

async function openAccount() {
  const trigger = view.container.querySelector('button[aria-label^="Account,"]')!;
  act(() => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle();
}

async function accountReturn(ctrlKey = false) {
  await openAccount();
  const link = byText<HTMLAnchorElement>(document.body, 'a[role="menuitem"]', "Archway Console");
  expect(link.href).toBe(destination);
  return followLink(link, { ctrlKey });
}

async function followLink(link: HTMLAnchorElement, options: MouseEventInit = {}) {
  // Observe the app's decision, then stop native navigation inside this DOM fixture.
  let intercepted: boolean | undefined;
  const observe = (event: MouseEvent) => {
    intercepted = event.defaultPrevented;
    event.preventDefault();
  };
  document.addEventListener("click", observe, { once: true });
  act(() => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...options });
    link.dispatchEvent(event);
    document.removeEventListener("click", observe);
    // The package may have stopped propagation during same-origin capture.
    intercepted ??= event.defaultPrevented;
  });
  await settle();
  return intercepted;
}

async function chooseReturn(query: string) {
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  if (query) {
    setValue(
      document.querySelector<HTMLInputElement>('input[aria-label="Search Reviews"]')!,
      query,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
  }
  click(byText(document.body, '[role="option"]', /Return to Archway Console/));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
}

it.each([
  { source: "Account", embedded: false, query: null },
  { source: "embedded dialog", embedded: true, query: "" },
  { source: "frame actions", embedded: false, query: "" },
  { source: "frame matches", embedded: false, query: "return to archway" },
])("protects a draft on Console return from $source", async ({ embedded, query }) => {
  const { input, assign, discard } = await workspace(embedded, destination);
  const choose = async () => {
    if (query === null) expect(await accountReturn()).toBe(true);
    else await chooseReturn(query);
  };
  setValue(input, "Keep this edit");
  await choose();
  expect(assign).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Stay"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(discard).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
  expect(input.isConnected).toBe(true);
  expect(input.value).toBe("Keep this edit");

  await choose();
  expect(assign).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(discard).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(destination);
});

it("labels search actions and checks records only for 1 to 120 characters", async () => {
  const { client } = await workspace(false, null);
  const reviews = vi.spyOn(client, "listDecidedReviews");
  const products = vi.spyOn(client, "listProducts");
  const questions = vi.spyOn(client, "listQaQueue");
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Reviews"]')!;
  const group = document.querySelector('[role="listbox"] [role="group"]')!;
  const heading = document.getElementById(group.getAttribute("aria-labelledby")!);
  expect(heading?.textContent).toContain("Actions and search.");
  expect(group.textContent).toContain("Request reviews");
  expect(byText(group, "div", "Actions")).toBeTruthy();
  const query = async (term: string) => {
    setValue(input, term);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
  };
  await query("x".repeat(121));
  expect(document.body.textContent).toContain("Enter 1–120 characters");
  expect(document.querySelector('[role="listbox"] [role="option"]')).toBeNull();
  for (const read of [reviews, products, questions]) expect(read).not.toHaveBeenCalled();

  const eligible = "x".repeat(120);
  await query(eligible);
  expect(reviews).toHaveBeenCalledWith({ search: eligible, limit: 5 });
  expect(products).toHaveBeenCalledWith({ search: eligible, limit: 5 });
  expect(questions).toHaveBeenCalledWith({ state: "all", limit: 50 });
  await query("x");
  await query("   ");
  expect(document.body.textContent).toContain("Request reviews");
  for (const read of [reviews, products, questions]) expect(read).toHaveBeenCalledTimes(2);
});

it("keeps search Retry for failed reads without presenting a false empty result", async () => {
  const { client } = await workspace(false, null);
  const questions = vi
    .spyOn(client, "listQaQueue")
    .mockRejectedValueOnce(new Error("Questions unavailable"));
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Reviews"]')!;
  setValue(input, "no-such-record-251");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(document.body.textContent).toContain("Could not load");
  expect(document.body.textContent).not.toContain("No results found.");
  expect(document.querySelector('[role="listbox"] [role="option"]')).toBeNull();
  click(byText(document.body, "button", "Retry"));
  await settle();
  expect(questions).toHaveBeenCalledTimes(2);
  expect(input.value).toBe("no-such-record-251");
  expect(document.body.textContent).toContain("No results found.");
  expect(document.body.textContent).not.toContain("Could not load");
});

it("states the question search limit with results, no matches and partial results", async () => {
  const { client } = await workspace(false, null);
  const questions = vi.spyOn(client, "listQaQueue");
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Search Reviews"]')!;
  const search = async (term: string) => {
    setValue(input, term);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(document.body.textContent).toContain("latest 50 questions");
  };
  await search("kettle");
  expect(questions).toHaveBeenCalledWith({ state: "all", limit: 50 });
  const group = document.querySelector('[role="listbox"] [role="group"]')!;
  const heading = document.getElementById(group.getAttribute("aria-labelledby")!);
  expect(heading?.textContent).toContain("up to 5 matches each in decided reviews, products");
  expect(heading?.textContent).toContain("latest 50 questions (text or author)");
  expect(group.querySelector('[role="option"]')?.textContent).not.toContain("latest 50 questions");

  await search("no-such-record-251");
  expect(document.body.textContent).toContain("No results found.");
  expect(document.querySelector('[role="listbox"] [role="option"]')).toBeNull();

  const [sample] = await createSampleReviewsAdminClient().listQaQueue({ state: "all", limit: 1 });
  questions.mockResolvedValueOnce(
    Array.from({ length: 6 }, (_, index) => ({
      ...sample!,
      id: `q-${index}`,
      authorDisplayName: index === 0 ? "Northwind" : null,
      body: index === 0 ? "Author match" : `Northwind question ${index}`,
    })),
  );
  await search("northwind");
  expect(document.body.textContent).toContain("Author match");
  expect(document.body.textContent).toContain("Northwind question 4");
  expect(document.body.textContent).not.toContain("Northwind question 5");

  questions.mockRejectedValueOnce(new Error("Questions unavailable"));
  await search("reviews");
  expect(document.body.textContent).toContain("Some records could not be loaded.");
});

it("returns directly when the editor is clean", async () => {
  const { assign, discard } = await workspace(false, destination);
  await chooseReturn("");
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(destination);
  expect(discard).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Leave without saving?");
});

it.each([null, "http://console.example.invalid"])(
  "omits an unavailable Console return (%s)",
  async (url) => {
    const { assign } = await workspace(false, url);
    click(document.querySelector('button[aria-label="Search Reviews"]')!);
    await settle();
    expect(document.body.textContent).toContain("Request reviews");
    expect(document.body.textContent).not.toContain("Return to Archway Console");
    expect(assign).not.toHaveBeenCalled();
  },
);

it("keeps a regular section change in Reviews after leaving the draft", async () => {
  const { assign, discard, input } = await workspace(false, destination);
  setValue(input, "Unsaved edit");
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  click(byText(document.body, '[role="option"]', "Request reviews"));
  expect(discard).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(view.container.textContent).toContain("Other page");
  expect(discard).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();
});

it("keeps a modified Account click as a link without discarding edits", async () => {
  const { input, assign, discard } = await workspace(false, destination);
  setValue(input, "Open in a new tab");
  expect(await accountReturn(true)).toBe(false);
  expect(input.value).toBe("Open in a new tab");
  expect(discard).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Leave without saving?");
});

it("keeps the exact Console destination from Account with a clean editor", async () => {
  const { assign, discard } = await workspace(false, destination);
  expect(await accountReturn()).toBe(true);
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(destination);
  expect(discard).not.toHaveBeenCalled();
});

const peer = "https://ledger.example.invalid/open?store=example";
function withConsole(appUrl = peer) {
  vi.mocked(useConsoleFrame).mockReturnValue({
    ...FRAME_ANSWER,
    apps: [
      ...FRAME_ANSWER.apps,
      { ...FRAME_ANSWER.apps[0], slug: "ledger", name: "Ledger", url: appUrl },
    ],
    links: {
      ...FRAME_ANSWER.links,
      home: CONSOLE_URL + "/",
      stores: CONSOLE_URL + "/stores",
      orgSettings: CONSOLE_URL + "/settings",
      mySettings: CONSOLE_URL + "/account",
      attention: CONSOLE_URL + "/attention",
    },
  });
  return workspace(false, CONSOLE_URL);
}

async function openLink(menu: string, url: string) {
  if (menu === "Account") await openAccount();
  else if (menu) click(view.container.querySelector(`button[aria-label="${menu}"]`)!);
  await settle();
  const link = document.querySelector<HTMLAnchorElement>(`a[href="${url}"]`);
  if (!link) throw new Error("Missing frame link " + url);
  return link;
}

it.each([
  ["Account", CONSOLE_URL + "/account"],
  ["Organization menu", CONSOLE_URL + "/settings"],
  ["Organization menu", CONSOLE_URL + "/stores"],
  ["Change app", peer],
  ["Change app", window.location.origin + "/settings?return=console"],
])("asks once for %s link %s and preserves the entire destination", async (menu, url) => {
  const { input, assign, discard } = await withConsole(menu === "Change app" ? url : peer);
  setValue(input, "Keep this note");
  expect(await followLink(await openLink(menu, url))).toBe(true);
  expect(assign).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Stay"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(input.value).toBe("Keep this note");
  expect(discard).not.toHaveBeenCalled();
  expect(await followLink(await openLink(menu, url))).toBe(true);
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(discard).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(url);
  expect(document.body.textContent).not.toContain("Leave without saving?");
});

it("does not ask or reload for the current address", async () => {
  const url = window.location.href;
  const { input, assign, discard } = await withConsole(url);
  setValue(input, "Still here");
  expect(await followLink(await openLink("Change app", url))).toBe(true);
  expect(document.body.textContent).not.toContain("Leave without saving?");
  expect(input.value).toBe("Still here");
  expect(assign).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
});

it.each(["new tab", "download", "modified"])(
  "preserves native %s behavior with edits",
  async (action) => {
    const { input, assign, discard } = await withConsole();
    setValue(input, "Keep");
    const link = await openLink("Change app", peer);
    if (action === "new tab") link.target = "_blank";
    if (action === "download") link.download = "report";
    expect(await followLink(link, { metaKey: action === "modified" })).toBe(false);
    expect(input.value).toBe("Keep");
    expect(assign).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("Leave without saving?");
  },
);

it("keeps the current app in the store and leaves the other app's address intact", async () => {
  const previous = window.location.href;
  const store = "6f2c3b1a-1111-4222-8333-944455556666";
  window.history.replaceState(null, "", `/reviews?store_id=${store}`);
  try {
    await withConsole();
    const other = await openLink("Change app", peer);
    expect(other.textContent).toContain("Ledger");
    const current = document.querySelector<HTMLAnchorElement>('a[aria-current="true"]');
    expect(current?.textContent).toContain("Reviews");
    expect(current?.getAttribute("href")).toBe(`/?store_id=${store}`);
  } finally {
    window.history.replaceState(null, "", previous);
  }
});

it("lets the header open a new tab and asks before leaving a local draft", async () => {
  const previous = window.location.href;
  window.history.replaceState(null, "", "/reviews");
  try {
    const { input, assign, discard } = await withConsole();
    const link = view.container.querySelector<HTMLAnchorElement>('[data-part="apps"] a')!;
    expect(link.getAttribute("href")).toBe("/");
    setValue(input, "Unsaved reply");
    expect(await followLink(link, { metaKey: true })).toBe(false);
    expect(await followLink(link, { ctrlKey: true })).toBe(false);
    expect(document.body.textContent).not.toContain("Leave without saving?");
    expect(await followLink(link)).toBe(true);
    click(byText(document.body, "button", "Stay"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(input.value).toBe("Unsaved reply");
    expect(discard).not.toHaveBeenCalled();
    expect(await followLink(link)).toBe(true);
    click(byText(document.body, "button", "Leave"));
    await settle();
    expect(discard).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("[data-route='overview']")).not.toBeNull();
    expect(assign).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, "", previous);
  }
});

it("keeps dirty local navigation in Reviews", async () => {
  const { input, assign, discard } = await withConsole();
  setValue(input, "Local edit");
  await followLink(await openLink("", "/widgets"));
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(discard).toHaveBeenCalledTimes(1);
  expect(assign).not.toHaveBeenCalled();
  expect(view.container.textContent).toContain("Other page");
});

it("keeps same-document fragments without losing edits", async () => {
  const url = window.location.href + "#studio-main";
  const { input, assign, discard } = await withConsole(url);
  setValue(input, "Same page");
  expect(await followLink(await openLink("Change app", url))).toBe(false);
  expect(input.value).toBe("Same page");
  expect(document.body.textContent).not.toContain("Leave without saving?");
  expect(assign).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
});

it("uses the shared frame's fallback for an unavailable app address", async () => {
  const { input, assign, discard } = await withConsole("missing address");
  setValue(input, "Keep this");
  const link = await openLink("Change app", "#");
  expect(link.textContent).toContain("Ledger");
  await followLink(link);
  expect(document.body.textContent).not.toContain("Leave without saving?");
  expect(assign).not.toHaveBeenCalled();
  expect(discard).not.toHaveBeenCalled();
});

it.each([peer, window.location.origin + "/settings?return=console"])(
  "navigates exactly once to %s without a draft",
  async (url) => {
    const { assign, discard } = await withConsole(url);
    expect(await followLink(await openLink("Change app", url))).toBe(true);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(url);
    expect(discard).not.toHaveBeenCalled();
  },
);

function signedIn(storeId = "store_1"): StudioAuth {
  return {
    oidc: { issuer: CONSOLE_URL, clientId: "reviews", audience: "reviews", scopes: "openid" },
    status: () => "signed-in",
    subscribe: () => () => {},
    getAccessToken: () => null,
    getStoreId: () => storeId,
    markUnauthorized: vi.fn(),
    signIn: vi.fn(),
    completeSignIn: vi.fn(),
    signOut: vi.fn(),
  };
}

async function signOut() {
  await openAccount();
  click(byText(document.body, 'button, [role="menuitem"]', "Sign out"));
  await settle();
}

it("signs out once without a question for clean forms", async () => {
  const auth = signedIn();
  vi.mocked(useConsoleFrame).mockReturnValue(FRAME_ANSWER);
  await workspace(false, CONSOLE_URL, { auth, two: true });
  expect(view.container.textContent).toContain("Fieldwork Goods");
  expect(view.container.textContent).not.toContain("This store isn’t listed");
  await signOut();
  expect(auth.signOut).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain("Leave without saving?");
});

it("protects both forms on sign out and discards each only on Leave", async () => {
  const auth = signedIn();
  vi.mocked(useConsoleFrame).mockReturnValue("none");
  const { input, discard, discardOther } = await workspace(false, null, { auth, two: true });
  const other = view.container.querySelector<HTMLInputElement>('input[aria-label="Other draft"]')!;
  setValue(input, "First note");
  setValue(other, "Second note");
  await signOut();
  expect(auth.signOut).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain(
    "All unsaved changes on this page will be discarded.",
  );
  click(byText(document.body, "button", "Stay"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(input.value).toBe("First note");
  expect(other.value).toBe("Second note");
  expect(discard).not.toHaveBeenCalled();
  expect(discardOther).not.toHaveBeenCalled();
  await signOut();
  expect(auth.signOut).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(auth.signOut).toHaveBeenCalledTimes(1);
  expect(discard).toHaveBeenCalledTimes(1);
  expect(discardOther).toHaveBeenCalledTimes(1);
});

it.each(["first", "second"])(
  "protects the remaining form after the %s becomes clean",
  async (clean) => {
    const { input, assign, discard, discardOther } = await workspace(false, destination, {
      two: true,
    });
    const other = view.container.querySelector<HTMLInputElement>(
      'input[aria-label="Other draft"]',
    )!;
    setValue(input, "First");
    setValue(other, "Second");
    setValue(clean === "first" ? input : other, "");
    await accountReturn();
    expect(assign).not.toHaveBeenCalled();
    click(byText(document.body, "button", "Leave"));
    await settle();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(clean === "first" ? 0 : 1);
    expect(discardOther).toHaveBeenCalledTimes(clean === "first" ? 1 : 0);
  },
);

it("distinguishes the Reviews tenant from a missing Console selection and guards the return", async () => {
  vi.mocked(useConsoleFrame).mockReturnValue(FRAME_ANSWER);
  const { input, assign, discard } = await workspace(false, CONSOLE_URL, {
    auth: signedIn("store_2"),
  });
  expect(view.container.textContent).not.toContain("Fieldwork Goods");
  expect(view.container.textContent).toContain("fieldworkgoods.myshopify.com");
  expect(view.container.textContent).toContain("This store isn’t listed in the Console menu.");
  expect(view.container.textContent).not.toContain("Turn on Reviews");
  setValue(input, "Keep during check");
  const check = () => click(byText(view.container, "button", "Open Console"));
  check();
  click(byText(document.body, "button", "Stay"));
  await settle();
  expect(input.value).toBe("Keep during check");
  expect(assign).not.toHaveBeenCalled();
  check();
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith(CONSOLE_URL + "/");
  expect(discard).toHaveBeenCalledTimes(1);
});

it("hides the prior name when the tenant cannot be verified and the menu has no match", async () => {
  vi.mocked(useConsoleFrame).mockReturnValue(FRAME_ANSWER);
  await workspace(false, CONSOLE_URL, { auth: signedIn("store_2"), unverified: true });
  expect(view.container.textContent).toContain("Store unconfirmed");
  expect(view.container.textContent).not.toContain("Previous shop");
  expect(view.container.textContent).not.toContain("Fieldwork Goods");
});

it.each(["loading", "none", "unavailable"] as const)(
  "does not infer a missing store when the menu is %s",
  async (state) => {
    vi.mocked(useConsoleFrame).mockReturnValue(state);
    await workspace(false, CONSOLE_URL, { auth: signedIn("store_2") });
    expect(view.container.textContent).not.toContain("This store isn’t listed");
  },
);

it("guards local navigation and sign out when only one of two drafts remains", async () => {
  const auth = signedIn();
  vi.mocked(useConsoleFrame).mockReturnValue(FRAME_ANSWER);
  const { input, discard, discardOther } = await workspace(false, CONSOLE_URL, { auth, two: true });
  const other = view.container.querySelector<HTMLInputElement>('input[aria-label="Other draft"]')!;
  setValue(input, "First note");
  setValue(other, "Other edit");
  setValue(other, "");
  click(document.querySelector('button[aria-label="Search Reviews"]')!);
  await settle();
  click(byText(document.body, '[role="option"]', "Request reviews"));
  click(byText(document.body, "button", "Stay"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
  expect(input.value).toBe("First note");
  expect(input.isConnected).toBe(true);
  await signOut();
  expect(auth.signOut).not.toHaveBeenCalled();
  click(byText(document.body, "button", "Leave"));
  await settle();
  expect(auth.signOut).toHaveBeenCalledTimes(1);
  expect(discard).toHaveBeenCalledTimes(1);
  expect(discardOther).not.toHaveBeenCalled();
});
