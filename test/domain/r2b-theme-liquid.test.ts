// Round 2 theme extension contracts: no hosted default origin, the merchant heading and video
// toggle on <archway-reviews>, Google-valid FAQ structured data, and the Liquid size budget.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const EXT = join(import.meta.dirname, "..", "..", "extensions", "theme-app-extension");
// Literal paths, so the source-grep ratchet sees Liquid and JSON artifacts, not code.
const CORE = readFileSync(join(EXT, "blocks", "reviews-core.liquid"), "utf8");
const REVIEWS = readFileSync(join(EXT, "blocks", "reviews.liquid"), "utf8");
const JSONLD = readFileSync(join(EXT, "snippets", "archway-review-jsonld.liquid"), "utf8");
const SCHEMA_EN = readFileSync(join(EXT, "locales", "en.default.schema.json"), "utf8");

function liquidFiles(dir = EXT): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return liquidFiles(path);
    return name.endsWith(".liquid") ? [path] : [];
  });
}

/** The opening `<archway-reviews` tag of reviews.liquid, up to its closing `>` line. */
function hostTag(): string {
  const open = REVIEWS.indexOf("<archway-reviews");
  return REVIEWS.slice(open, REVIEWS.indexOf("\n  >", open));
}

describe("reviews-core app embed", () => {
  const core = CORE;

  it("names no hosted Archway origin", () => {
    expect(core).not.toContain("archwayai.com");
  });

  it("writes the page config only with both a public key and an API origin", () => {
    expect(core).toContain(
      "{%- assign api_origin = block.settings.api_origin | strip | default: storefront_config.apiOrigin | strip -%}",
    );
    expect(core).toContain("{%- if public_key == blank or api_origin == blank -%}");
    const config = core.indexOf('<script type="application/json" id="archway-reviews-config">');
    const guard = core.lastIndexOf("{%-", config);
    expect(core.slice(guard, config).trim()).toBe("{%- if archway_connected -%}");
  });

  it("shows the setup note in the Theme Editor only", () => {
    const banner = core.indexOf("body::before");
    const open = core.lastIndexOf("{%- if", banner);
    expect(core.slice(open, core.indexOf("-%}", open) + 3)).toBe(
      "{%- if request.design_mode and archway_connected == false -%}",
    );
    expect(core.slice(banner, core.indexOf("}", banner))).toContain("API origin");
  });
});

describe("reviews block", () => {
  it("passes the escaped merchant heading to <archway-reviews>", () => {
    expect(hostTag()).toContain('heading="{{ heading | escape }}"');
  });

  it("offers an allow_video setting, off by default, as the allow-video attribute", () => {
    const liquid = REVIEWS;
    expect(hostTag()).toContain('allow-video="{{ attr_allow_video | escape }}"');
    expect(liquid).toContain(
      "{%- assign attr_allow_video = 'false' -%}{%- if block.settings.allow_video == true -%}{%- assign attr_allow_video = 'true' -%}{%- endif -%}",
    );
    const schema = JSON.parse(/\{% schema %\}([\s\S]*?)\{% endschema %\}/.exec(liquid)![1]!) as {
      settings: { id?: string; type: string; default?: unknown; label?: string }[];
    };
    expect(schema.settings.find((s) => s.id === "allow_video")).toEqual({
      type: "checkbox",
      id: "allow_video",
      label: "t:settings.allow_video.label",
      info: "t:settings.allow_video.info",
      default: false,
    });
    const labels = JSON.parse(SCHEMA_EN) as {
      settings: Record<string, { label?: string; info?: string }>;
    };
    expect(labels.settings.allow_video?.label).toBeTruthy();
    expect(labels.settings.allow_video?.info).toBeTruthy();
  });
});

describe("JSON-LD snippet", () => {
  const snippet = JSONLD;

  it("gives each FAQ question one acceptedAnswer object, never a list", () => {
    expect(snippet).not.toMatch(/"acceptedAnswer":\s*\[/);
    expect(snippet).toContain(
      `"answerCount": {{ question.answers.size }}, "acceptedAnswer": { "@type": "Answer", "text": {{ faq_answer.body | json | replace: '<', json_lt | replace: '>', json_gt }} }`,
    );
    // The store's answer first, else the first answer.
    expect(snippet).toContain(
      "{%- assign faq_answer = question.answers | where: 'authorKind', 'merchant' | first -%}",
    );
    expect(snippet).toContain(
      "{%- if faq_answer == blank -%}{%- assign faq_answer = question.answers | first -%}{%- endif -%}",
    );
  });

  it("writes datePublished only when the review has a date", () => {
    const line = snippet.split("\n").find((l) => l.includes('"datePublished"'))!;
    expect(line.trim().startsWith("{% if rev.submittedAt != blank %}")).toBe(true);
    expect(line.trim().endsWith("{% endif %}")).toBe(true);
  });
});

describe("Liquid size", () => {
  it("keeps every Liquid file together well under Shopify's 100 KB app-extension limit", () => {
    const bytes = liquidFiles().reduce((sum, file) => sum + statSync(file).size, 0);
    expect(bytes).toBeLessThan(95_000);
  });
});
