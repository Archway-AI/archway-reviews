import { existsSync, readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FLOW_ACTIONS_PATH_PREFIX } from "../../src/api/shopify-flow-actions.ts";
import {
  buildFlowTriggerPayload,
  type ShopifyFlowTrigger,
} from "../../src/service/shopify-flow.ts";
import { FLOW_ACTION_HANDLES } from "../../src/service/shopify-flow-actions.ts";

type Table = Record<string, unknown>;

/** The TOML subset Shopify extension files use: tables, arrays of tables, one-line values. */
function parseToml(text: string): Table {
  const root: Table = {};
  let current = root;
  const descend = (path: string, last: "table" | "array"): Table => {
    const keys = path.split(".");
    let node = root;
    for (const [index, key] of keys.entries()) {
      const final = index === keys.length - 1;
      if (final && last === "array") {
        const list = (node[key] ??= []) as Table[];
        const entry: Table = {};
        list.push(entry);
        return entry;
      }
      const next = (node[key] ??= {}) as Table | Table[];
      node = Array.isArray(next) ? next.at(-1)! : next;
    }
    return node;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^(\[\[?)([\w.-]+)\]\]?$/.exec(line);
    if (header) {
      current = descend(header[2]!, header[1] === "[[" ? "array" : "table");
      continue;
    }
    const pair = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!pair) throw new Error(`unsupported TOML line: ${line}`);
    const value = pair[2]!;
    current[pair[1]!] = value.startsWith("'") ? value.slice(1, -1) : JSON.parse(value);
  }
  return root;
}

const TRIGGERS: readonly ShopifyFlowTrigger[] = [
  {
    handle: "review-published",
    productId: "1",
    customerId: "2",
    reviewId: "r",
    verifiedBuyer: true,
    incentiveDisclosed: false,
    hasMedia: true,
  },
  {
    handle: "review-submitted",
    productId: "1",
    customerId: "2",
    reviewId: "r",
    verifiedBuyer: true,
    incentiveDisclosed: false,
  },
  { handle: "question-submitted", productId: "1", questionId: "q" },
  {
    handle: "checkout-experiment-converted",
    orderId: "3",
    experimentKey: "e",
    variantKey: "v",
    orderSubtotalMinor: 1000,
    currencyCode: "USD",
  },
];

const RATING_WORDS = /rating|star|score|sentiment/i;
const REFERENCE = /^(\w+)_reference$/;

interface Field {
  readonly type: string;
  readonly key?: string;
  readonly name?: string;
  readonly description?: string;
  readonly required?: boolean;
}

const FLOW_TOML: Record<string, string> = {
  "flow-trigger-review-published": readFileSync(
    new URL(
      "../../extensions/flow-trigger-review-published/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-trigger-review-submitted": readFileSync(
    new URL(
      "../../extensions/flow-trigger-review-submitted/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-trigger-question-submitted": readFileSync(
    new URL(
      "../../extensions/flow-trigger-question-submitted/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-trigger-checkout-experiment-converted": readFileSync(
    new URL(
      "../../extensions/flow-trigger-checkout-experiment-converted/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-action-send-review-request": readFileSync(
    new URL(
      "../../extensions/flow-action-send-review-request/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-action-issue-review-incentive": readFileSync(
    new URL(
      "../../extensions/flow-action-issue-review-incentive/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
  "flow-action-refresh-ai-summary": readFileSync(
    new URL(
      "../../extensions/flow-action-refresh-ai-summary/shopify.extension.toml",
      import.meta.url,
    ),
    "utf8",
  ),
};

function load(dir: string) {
  const toml = parseToml(FLOW_TOML[dir]!);
  const extensions = toml.extensions as Table[];
  expect(extensions, dir).toHaveLength(1);
  const [extension] = extensions as [Table];
  // Shopify CLI reads settings from the top-level [settings] table, never per [[extensions]].
  expect(extension.settings, dir).toBeUndefined();
  const fields = (toml.settings as { fields: Field[] }).fields;
  return { toml, extension, fields };
}

/** The payload key Flow uses for a field: `<object>_id` for references, else the field key. */
function payloadKey(field: Field): string {
  const reference = REFERENCE.exec(field.type);
  return reference ? `${reference[1]}_id` : field.key!;
}

describe("Flow extensions: one Shopify CLI extension per directory", () => {
  it("declares each trigger with exactly the fields the API sends", () => {
    for (const trigger of TRIGGERS) {
      const dir = `flow-trigger-${trigger.handle}`;
      const { toml, extension, fields } = load(dir);
      expect(toml.api_version).toBe("2026-10");
      expect(extension).toMatchObject({ type: "flow_trigger", handle: trigger.handle });
      expect(fields.map(payloadKey).toSorted()).toEqual(
        Object.keys(buildFlowTriggerPayload(trigger) ?? {}).toSorted(),
      );
      for (const field of fields.filter((f) => !REFERENCE.test(f.type))) {
        expect(field.key, dir).toMatch(/^[a-zA-Z\s]+$/);
        expect(field.description, dir).toBeTruthy();
      }
    }
  });

  it("declares each action at its relative API route with required, named fields", () => {
    const expected = {
      "send-review-request": ["order_id"],
      "issue-review-incentive": ["Review ID"],
      "refresh-ai-summary": ["product_id"],
    } as const;
    expect(Object.keys(expected).toSorted()).toEqual([...FLOW_ACTION_HANDLES].toSorted());
    for (const handle of FLOW_ACTION_HANDLES) {
      const { toml, extension, fields } = load(`flow-action-${handle}`);
      expect(toml.api_version).toBe("2026-10");
      expect(extension).toMatchObject({
        type: "flow_action",
        handle,
        runtime_url: FLOW_ACTIONS_PATH_PREFIX + handle,
      });
      expect(fields.map(payloadKey)).toEqual(expected[handle]);
      for (const field of fields) {
        expect(field.required, handle).toBe(true);
        if (REFERENCE.test(field.type)) expect(field).not.toHaveProperty("key");
        else expect(field).toMatchObject({ key: expect.any(String), name: expect.any(String) });
      }
    }
  });

  it("carries no rating, score or sentiment field (FTC 16 CFR 465.7)", () => {
    const dirs = [
      ...TRIGGERS.map(({ handle }) => `flow-trigger-${handle}`),
      ...FLOW_ACTION_HANDLES.map((handle) => `flow-action-${handle}`),
    ];
    for (const dir of dirs) {
      for (const field of load(dir).fields) {
        const text = [field.key, field.name, field.description].join(" ");
        expect(text, dir).not.toMatch(RATING_WORDS);
      }
    }
  });
});

describe("shopify.app.toml", () => {
  const appToml = readFileSync(new URL("../../shopify.app.toml", import.meta.url), "utf8");

  it("registers exactly the extension directories that exist", () => {
    const block = /extension_directories = \[([^\]]*)\]/.exec(appToml)![1]!;
    const registered = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    const extensionsDir = new URL("../../extensions/", import.meta.url);
    const onDisk = readdirSync(extensionsDir)
      .filter((dir) => existsSync(new URL(`${dir}/shopify.extension.toml`, extensionsDir)))
      .map((dir) => `extensions/${dir}`);
    expect(registered.toSorted()).toEqual(onDisk.toSorted());
    expect(registered).toHaveLength(10);
  });

  it("routes every webhook to the API by a path relative to application_url", () => {
    const uris = [...appToml.matchAll(/^uri = "([^"]+)"/gm)].map((m) => m[1]);
    expect(uris.length).toBeGreaterThan(0);
    expect(new Set(uris)).toEqual(new Set(["/v1/webhooks/shopify"]));
  });
});
