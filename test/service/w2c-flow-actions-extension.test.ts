import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("Flow actions extension", () => {
  const toml = read("extensions/flow-actions/shopify.extension.toml");

  it("declares three actions with runtime URLs and the required fields", () => {
    const handles = [...toml.matchAll(/^handle = "([^"]+)"/gm)].map((m) => m[1]);
    expect(handles).toEqual([
      "send-review-request",
      "issue-review-incentive",
      "refresh-ai-summary",
    ]);
    expect(toml.match(/type = "flow_action"/g)).toHaveLength(3);
    for (const handle of handles) {
      expect(toml).toContain(
        `runtime_url = "https://reviews.example.com/v1/shopify/flow/actions/${handle}"`,
      );
    }
    expect(toml.match(/required = true/g)).toHaveLength(3);
    for (const type of ["order_reference", "product_reference"]) {
      expect(toml).toContain(`type = "${type}"`);
    }
  });

  it("takes no rating, score or sentiment field", () => {
    const keys = [...toml.matchAll(/^\s*key = "([^"]+)"/gm)].map((m) => m[1]!);
    expect(keys).toEqual(["Review ID"]);
  });

  it("is registered in the app manifest", () => {
    expect(read("shopify.app.toml")).toContain('"extensions/flow-actions"');
  });
});
