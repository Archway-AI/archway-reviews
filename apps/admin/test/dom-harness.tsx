import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import type { ReviewsAdminClient } from "../src/client.ts";
import {
  StudioProvider,
  type StudioRuntime,
  TenantContext,
  type TenantBinding,
} from "../src/studio/runtime.tsx";
import { parseStudioSession } from "../src/studio/session.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom lacks the section rows collection used to focus newly loaded table rows.
if (
  typeof HTMLTableSectionElement !== "undefined" &&
  !("rows" in HTMLTableSectionElement.prototype)
) {
  Object.defineProperty(HTMLTableSectionElement.prototype, "rows", {
    configurable: true,
    get(this: HTMLTableSectionElement) {
      return this.getElementsByTagName("tr");
    },
  });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function runtimeFor(client: Partial<ReviewsAdminClient>): StudioRuntime {
  return {
    client: client as ReviewsAdminClient,
    session: parseStudioSession({}),
    location: { route: "reviews", tab: null, focus: false, embedded: false },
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

export function mount(
  node: ReactNode,
  options: {
    readonly client?: Partial<ReviewsAdminClient>;
    readonly runtime?: StudioRuntime;
    readonly tenant?: TenantBinding;
    readonly preload?: ReadonlyMap<string, unknown>;
  } = {},
) {
  const runtime = options.runtime ?? runtimeFor(options.client ?? {});
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const wrap = (next: ReactNode) => (
    <StudioProvider runtime={runtime} {...(options.preload ? { preload: options.preload } : {})}>
      {options.tenant ? <TenantContext value={options.tenant}>{next}</TenantContext> : next}
    </StudioProvider>
  );
  act(() => root.render(wrap(node)));
  return {
    container,
    runtime,
    rerender: (next: ReactNode) => act(() => root.render(wrap(next))),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

export const settle = () => act(async () => {});

export function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = Object.getPrototypeOf(element) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function click(element: Element) {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

export function byText<T extends HTMLElement = HTMLElement>(
  root: ParentNode,
  selector: string,
  text: string | RegExp,
): T {
  const found = [...root.querySelectorAll<T>(selector)].find((element) =>
    typeof text === "string"
      ? element.textContent?.trim() === text
      : text.test(element.textContent ?? ""),
  );
  if (!found) throw new Error(`No ${selector} matching ${String(text)}`);
  return found;
}

export function textareaByLabel(root: ParentNode, label: string): HTMLTextAreaElement {
  const field = [...root.querySelectorAll("label")].find((l) => l.textContent?.trim() === label);
  const id = field?.getAttribute("for");
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLTextAreaElement)) throw new Error(`No field labelled ${label}`);
  return element;
}

export function selectValue(element: HTMLSelectElement, value: string) {
  act(() => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function openChoices(trigger: HTMLElement) {
  act(() => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}
export function chooseOption(trigger: HTMLElement, label: string | RegExp) {
  openChoices(trigger);
  click(byText(document.body, '[role="option"]', label));
}
export function optionLabels(trigger: HTMLElement) {
  openChoices(trigger);
  const options = [...document.querySelectorAll('[role="option"]')].map((o) => o.textContent);
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  return options;
}
