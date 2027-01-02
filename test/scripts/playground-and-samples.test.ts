// Runs under both `node --test` and vitest: each runner supplies the same `test(name, fn)` shape.
import { Window } from "happy-dom";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import {
  csvRecords,
  importRowConflict,
  parseJudgemeCsv,
  parseOkendoCsv,
  parseYotpoCsv,
  type ImportSource,
  type NormalizedImportRow,
} from "../../src/domain/import-key.ts";

import { parseForbiddenBrands } from "../../scripts/check-boundaries.ts";

type Body = () => Promise<void> | void;
interface Runner {
  (name: string, fn: Body): void;
  skip: (name: string, fn: Body) => void;
}
const test = (process.env.VITEST
  ? (await import("vitest")).test
  : (await import("node:test")).test) as unknown as Runner;

const FORBIDDEN_SAMPLE_MARKERS = [
  "@archway-ai/",
  "REPLACE_WITH_",
  "CHANGE_ME",
  ...parseForbiddenBrands(process.env.FORBIDDEN_BRAND_PATTERNS),
];

interface Sample {
  readonly file: string;
  readonly csv: string;
  readonly source: ImportSource;
  readonly parse: (csv: string) => NormalizedImportRow[];
  readonly rows: number;
  readonly withPhotos: number;
  readonly withPublicReplies: number;
  readonly withAttributes: number;
}

// Expected counts come from the rows written in each CSV.
const SAMPLES: readonly Sample[] = [
  {
    file: "sample-judgeme.csv",
    csv: readFileSync(new URL("../../examples/sample-judgeme.csv", import.meta.url), "utf8"),
    source: "import_judgeme",
    parse: parseJudgemeCsv,
    rows: 10,
    withPhotos: 4,
    withPublicReplies: 4,
    withAttributes: 0,
  },
  {
    file: "sample-okendo.csv",
    csv: readFileSync(new URL("../../examples/sample-okendo.csv", import.meta.url), "utf8"),
    source: "import_okendo",
    parse: parseOkendoCsv,
    rows: 10,
    withPhotos: 3,
    withPublicReplies: 3,
    withAttributes: 10,
  },
  {
    file: "sample-yotpo.csv",
    csv: readFileSync(new URL("../../examples/sample-yotpo.csv", import.meta.url), "utf8"),
    source: "import_yotpo",
    parse: parseYotpoCsv,
    rows: 10,
    withPhotos: 4,
    withPublicReplies: 4,
    withAttributes: 9,
  },
];

for (const sample of SAMPLES) {
  test(`${sample.file} imports every row through the ${sample.source} parser`, () => {
    const { csv } = sample;
    const records = [...csvRecords(csv, { source: sample.source })];
    const rows = sample.parse(csv);

    assert.equal(records.length, sample.rows);
    assert.equal(rows.length, records.length, "the parser dropped a row");
    for (const row of rows) {
      assert.equal(row.source, sample.source);
      assert.equal(row.subjectKind, "product");
      assert.match(row.productId ?? "", /^810[1-3]$/);
      assert.equal(importRowConflict(row), null);
      assert.equal(row.visibilityUnconfirmed, undefined);
      assert.ok(row.submittedAt.getTime() > 0, `${row.authorName} has no review date`);
      assert.match(row.authorEmail ?? "", /@example\.(?:com|net)$/);
      for (const url of row.imageUrls) assert.match(url, /^https:\/\/example\.com\//);
    }
    assert.equal(rows.filter((r) => r.imageUrls.length > 0).length, sample.withPhotos);
    assert.equal(
      rows.filter((r) => r.replyBody && r.replyIsPublic).length,
      sample.withPublicReplies,
    );
    assert.equal(rows.filter((r) => r.customAttributes?.length).length, sample.withAttributes);
    assert.deepEqual(new Set(rows.map((r) => r.rating)), new Set([1, 2, 3, 4, 5]));

    const held = rows.filter((r) => r.sourceStatus !== "published");
    assert.equal(held.length, 1, "exactly one held-back row");
    assert.ok(["hidden", "rejected"].includes(held[0]!.sourceStatus));
    assert.ok(
      rows.filter((r) => r.sourceStatus === "published").every((r) => r.vendorVerifiedClaim),
    );

    assert.ok(/\P{ASCII}/u.test(rows.map((r) => r.authorName).join("")), "non-ASCII names");
    const lowerCsv = csv.toLowerCase();
    for (const marker of FORBIDDEN_SAMPLE_MARKERS) {
      assert.ok(!lowerCsv.includes(marker.toLowerCase()), `${sample.file}: ${marker}`);
    }
  });
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** Sends `path` exactly as written, so `../` reaches the server unnormalized. */
function get(port: number, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const SERVE = fileURLToPath(new URL("../../examples/playground/serve.mjs", import.meta.url));

/** Runs `node serve.mjs` on a free port, as a developer would, and stops it afterwards. */
async function withPlayground(use: (port: number) => Promise<void>): Promise<void> {
  const args = ["--port", "0", "--api", "http://localhost:3999"];
  const child = spawn(process.execPath, [
    SERVE,
    ...args,
    "--public-key",
    "pk_test_playground",
    "--product",
    "8102",
  ]);
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
        const bound = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out)?.[1];
        if (bound) resolve(Number(bound));
      });
      child.on("error", reject);
      child.on("exit", (code) => reject(new Error(`serve.mjs exited with ${code}: ${out}`)));
    });
    await use(port);
  } finally {
    child.kill();
  }
}

const ELEMENT_TAGS = [
  "archway-star-badge",
  "archway-reviews",
  "archway-reviews-carousel",
  "archway-all-reviews",
  "archway-floating-tab",
];

test("the playground page carries the widget tags and the server's defaults", async () => {
  await withPlayground(async (port) => {
    const page = await get(port, "/");
    assert.equal(page.status, 200);
    assert.match(String(page.headers["content-type"]), /^text\/html/);
    assert.equal(page.headers["access-control-allow-origin"], "*");
    for (const tag of ELEMENT_TAGS) assert.ok(page.body.includes(`<${tag}`), tag);
    const lowerBody = page.body.toLowerCase();
    for (const marker of FORBIDDEN_SAMPLE_MARKERS) {
      assert.ok(!lowerBody.includes(marker.toLowerCase()), marker);
    }

    const inline = /<script type="application\/json" id="playground-config">(.*?)<\/script>/s.exec(
      page.body,
    );
    assert.ok(inline, "the page has an inline config");
    const expected = {
      api: "http://localhost:3999",
      publicKey: "pk_test_playground",
      product: "8102",
    };
    assert.deepEqual(pick(JSON.parse(inline[1]!)), expected);

    const config = await get(port, "/config.json");
    assert.equal(config.status, 200);
    assert.match(String(config.headers["content-type"]), /^application\/json/);
    assert.deepEqual(pick(JSON.parse(config.body)), expected);
  });
});

const SNIPPET_TABS = ["HTML", "React / Hydrogen", "Next.js App Router", "cURL API check"];
// The products `pnpm quickstart` seeds into the local Docker stack (src/service/demo-seed.ts).
const SEED_PRODUCTS = ["nw-mug", "nw-blanket", "nw-organizer"];

/** The embed panel has one tab and one code block per snippet, plus the local API connect form. */
function assertDeveloperPanel(page: string): void {
  const tabs = [...page.matchAll(/role="tab"[^>]*>\s*([^<]+?)\s*<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(tabs, SNIPPET_TABS);
  for (const id of ["html", "react", "next", "curl"]) {
    assert.ok(page.includes(`id="panel-${id}"`), `panel-${id}`);
    assert.ok(page.includes(`id="code-${id}"`), `code-${id}`);
  }
  assert.ok(page.includes("Connect to local API"), "connect control");
  for (const field of ["api", "pk", "product-id"]) assert.ok(page.includes(`id="${field}"`), field);
  for (const id of SEED_PRODUCTS) assert.ok(page.includes(`<option value="${id}">`), id);
}

test("the playground page offers four snippet tabs and a local API connect form", async () => {
  await withPlayground(async (port) => {
    assertDeveloperPanel((await get(port, "/")).body);
  });
});

function pick(config: Record<string, unknown>) {
  return { api: config.api, publicKey: config.publicKey, product: config.product };
}

test("the playground refuses paths outside its roots", async () => {
  await withPlayground(async (port) => {
    for (const path of [
      "/../../package.json",
      "/..%2f..%2fpackage.json",
      "/widgets/../../../package.json",
      "/widgets/..%2f..%2f..%2fpackage.json",
    ]) {
      const reply = await get(port, path);
      assert.ok([403, 404].includes(reply.status), `${path} answered ${reply.status}`);
      assert.ok(!reply.body.includes('"name"'), `${path} leaked a file`);
    }
  });
});

test("the playground serves the offline sample-data bundle and locale strings", async () => {
  await withPlayground(async (port) => {
    const sample = await get(port, "/sample-data.js");
    assert.equal(sample.status, 200);
    assert.match(String(sample.headers["content-type"]), /^text\/javascript/);
    assert.ok(sample.body.includes("archway-reviews-carousel"));

    const arabic = await get(port, "/i18n/ar.json");
    assert.equal(arabic.status, 200);
    assert.equal(typeof JSON.parse(arabic.body).reviews, "string");
    assert.equal((await get(port, "/i18n/xx.json")).status, 404);
  });
});

const distBuilt = existsSync(
  new URL("../../packages/reviews-widgets/dist/archway-reviews.js", import.meta.url),
);
(distBuilt ? test : test.skip)(
  distBuilt
    ? "the playground serves the built widget bundle and its forms chunk"
    : "the playground serves the built widget bundle (skipped: run `pnpm build:widgets` first)",
  async () => {
    await withPlayground(async (port) => {
      for (const path of ["/widgets/archway-reviews.js", "/widgets/archway-reviews-forms.js"]) {
        const reply = await get(port, path);
        assert.equal(reply.status, 200, path);
        assert.match(String(reply.headers["content-type"]), /^text\/javascript/);
        assert.equal(reply.headers["access-control-allow-origin"], "*");
        assert.ok(reply.body.length > 1000, `${path} is empty`);
      }
    });
  },
);

const SCREENSHOTS = ["storefront-light.png", "storefront-dark-rtl.png", "studio-moderation.png"];

test("the README screenshots are 1440x900 PNGs between 10 KB and 500 KB", () => {
  for (const name of SCREENSHOTS) {
    const png = readFileSync(new URL(`../../docs/assets/${name}`, import.meta.url));
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `${name} is not a PNG`);
    assert.ok(png.length > 10_000 && png.length < 500_000, `${name} is ${png.length} bytes`);
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    assert.equal(width * 900, height * 1440, `${name} is ${width}x${height}`);
    assert.ok(width >= 1440, `${name} is ${width} pixels wide`);
  }
});

const DEMO = fileURLToPath(new URL("../../docs/demo/", import.meta.url));

const demoPage = readFileSync(join(DEMO, "index.html"), "utf8");

test("the playground reports a live connection only for JSON reviews payloads", async () => {
  const valid = JSON.stringify({ reviews: [], summary: { count: 0 } });
  for (const [status, type, body, expected] of [
    [200, "text/html", "<html>Proxy</html>", "error"],
    [200, "text/plain", valid, "error"],
    [200, "application/json", "{", "error"],
    [200, "application/json", '{"reviews":[]}', "error"],
    [200, "application/json", '{"summary":{}}', "error"],
    [500, "application/json", valid, "error"],
    [200, "Application/JSON; charset=utf-8", valid, "live"],
  ] as const) {
    const win = new Window({
      url: "http://localhost/?mode=live&pk=pk_test",
      settings: {
        enableJavaScriptEvaluation: true,
        disableJavaScriptFileLoading: true,
        suppressInsecureJavaScriptEnvironmentWarning: true,
      },
    });
    try {
      // Happy DOM does not provide the browser's Option constructor.
      Object.assign(win, {
        Option: function (text: string, value: string) {
          return Object.assign(win.document.createElement("option"), { text, value });
        },
      });
      win.fetch = async () => new win.Response(body, { status, headers: { "content-type": type } });
      win.document.write(demoPage);
      await win.happyDOM.waitUntilComplete();
      const result = win.document.getElementById("status")!;
      assert.equal(result.getAttribute("data-mode"), expected, result.textContent);
      if (expected === "live") assert.match(result.textContent, /Connected to live API/);
      else assert.doesNotMatch(result.textContent, /Connected to live API/);
    } finally {
      win.close();
    }
  }
});

test("the static demo loads only files that sit beside it", () => {
  const page = demoPage;
  assert.ok(!page.includes("archwayai.com"));
  const lowerPage = page.toLowerCase();
  for (const marker of FORBIDDEN_SAMPLE_MARKERS) {
    assert.ok(!lowerPage.includes(marker.toLowerCase()), marker);
  }
  for (const tag of ELEMENT_TAGS) assert.ok(page.includes(`<${tag}`), tag);
  assertDeveloperPanel(page);

  const inline = /<script type="application\/json" id="playground-config">(.*?)<\/script>/s.exec(
    page,
  );
  assert.ok(inline, "the demo has an inline config");
  const config = JSON.parse(inline[1]!) as {
    static: boolean;
    bundlePath: string;
    strings: Record<string, Record<string, string>>;
  };
  assert.equal(config.static, true);
  assert.doesNotMatch(config.bundlePath, /^(?:[a-z]+:|\/)/, "the bundle path is relative");
  for (const file of [
    config.bundlePath,
    join(dirname(config.bundlePath), "archway-reviews-forms.js"),
    "sample-data.js",
  ])
    assert.ok(existsSync(join(DEMO, file)), `docs/demo/${file} is missing`);

  assert.ok(Object.keys(config.strings).length >= 18, "every widget locale is inlined");
  for (const locale of ["en", "ar", "he", "ja"])
    assert.equal(typeof config.strings[locale]?.reviews, "string", locale);
});
