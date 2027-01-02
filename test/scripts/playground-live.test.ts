import { Window } from "happy-dom";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const demo = readFileSync("docs/demo/index.html", "utf8");
const playground = readFileSync("examples/playground/index.html", "utf8").replace(
  /(<script type="application\/json" id="playground-config">)[\s\S]*?<\/script>/,
  '$1{"widgetsBuilt":true,"api":"http://localhost:3000"}</script>',
);

test("the demo builder reproduces the committed page byte for byte", () => {
  // Use the shipped bundles so this runs even before a local widget build.
  const root = mkdtempSync(join(tmpdir(), "playground-"));
  try {
    for (const path of [
      "examples/playground",
      "examples/widgets-showcase.html",
      "extensions/theme-app-extension/locales",
    ])
      cpSync(path, join(root, path), { recursive: true });
    cpSync("docs/demo/widgets", join(root, "packages/reviews-widgets/dist"), { recursive: true });
    execFileSync(process.execPath, ["examples/playground/build-demo.mjs"], { cwd: root });
    expect(readFileSync(join(root, "docs/demo/index.html"), "utf8")).toBe(demo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function liveStatus(page: string, body: unknown, type = "application/json") {
  const win = new Window({
    url: "http://localhost/?mode=live&pk=pk_test",
    settings: {
      enableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  try {
    // Happy DOM lacks the browser's Option constructor.
    Object.assign(win, {
      Option: function (text: string, value: string) {
        return Object.assign(win.document.createElement("option"), { text, value });
      },
    });
    win.fetch = async () =>
      new win.Response(JSON.stringify(body), { headers: { "content-type": type } });
    win.document.write(page);
    await win.happyDOM.waitUntilComplete();
    const status = win.document.getElementById("status")!;
    return { mode: status.getAttribute("data-mode"), text: status.textContent };
  } finally {
    win.close();
  }
}

const empty = { reviews: [], summary: { count: 0, average: null } };
const one = {
  reviews: [{ id: "rev-1", rating: 5 }],
  summary: { count: 1, average: 5 },
};
for (const [name, page] of [
  ["playground", playground],
  ["demo", demo],
] as const) {
  describe(name, () => {
    test.each(["application/jsonp", "text/html; charset=utf-8", "text/plain"])(
      "rejects %s even with valid JSON",
      async (type) => {
        expect((await liveStatus(page, one, type)).mode).toBe("error");
      },
    );
    test.each([
      { reviews: [false], summary: { count: "oops" } },
      { reviews: [{ id: "", rating: 6 }], summary: { count: 1 } },
      { reviews: [{ id: " ", rating: 3.5 }], summary: { count: 0, average: -8 } },
      { reviews: [{ id: "rev-1", rating: 3.5 }], summary: { count: 1, average: 3.5 } },
      { reviews: [{ id: "   ", rating: 5 }], summary: { count: 1, average: 5 } },
      { reviews: one.reviews, summary: empty.summary },
      { reviews: [{ id: "r", rating: 1 }], summary: { count: 1, average: 5 } },
      { reviews: [{ id: "r", rating: 1 }], summary: { count: 2, average: 5 } },
      { reviews: one.reviews, summary: { count: 2, average: 1 } },
      // No whole-star total gives these averages, exactly or rounded to 1 or 2 decimals.
      ...[
        { count: 2, average: 2.2 },
        { count: 1, average: 1.04 },
        { count: 3, average: 3.66 },
        { count: 3, average: 3.667 },
      ].map((summary) => ({ reviews: [{ id: "r", rating: 1 }], summary })),
      ...[
        false,
        null,
        [],
        { id: "", rating: 5 },
        { id: "r2", rating: 0 },
        { id: "r2", rating: 6 },
        { id: "r2", rating: "5" },
      ].map((review) => ({ reviews: [...one.reviews, review], summary: { count: 2, average: 5 } })),
      ...[
        null,
        [],
        {},
        { count: 0, average: "5" },
        { count: 0, average: -1 },
        { count: 0, average: 1 },
        { count: 1, average: null },
        { count: 1 },
        { count: 1, average: 0.5 },
        { count: 1, average: 999 },
        ...[-1, 0.5, 2 ** 53, "oops"].map((count) => ({ count })),
      ].map((summary) => ({ reviews: [], summary })),
    ])("rejects malformed response %j", async (body) => {
      expect((await liveStatus(page, body)).mode).toBe("error");
    });
    test.each([
      ["application/json", empty, "0 reviews"],
      ["application/json", { reviews: [], summary: { count: 0, average: 0 } }, "0 reviews"],
      ["application/json", { reviews: [], summary: { count: 0 } }, "0 reviews"],
      ["application/json", one, "1 review "],
      [
        "application/json",
        {
          reviews: [
            { id: "r1", rating: 4 },
            { id: "r2", rating: 4 },
            { id: "r3", rating: 3 },
          ],
          summary: { count: 3, average: 3.7 },
        },
        "3 reviews",
      ],
      [
        "application/json",
        { reviews: [{ id: "r1", rating: 1 }], summary: { count: 2, average: 3 } },
        "2 reviews",
      ],
      [
        "application/json",
        { reviews: [{ id: "rev-1", rating: 4 }], summary: { count: 2, average: 4.5 } },
        "2 reviews",
      ],
      ...(
        [
          [2, 2.5],
          [3, 3.67],
          [3, 3.7],
          [1, 1],
        ] as const
      ).map(
        ([count, average]) =>
          [
            "application/json",
            { reviews: [{ id: "r", rating: 1 }], summary: { count, average } },
            `${count} review`,
          ] as const,
      ),
      [
        "application/json",
        {
          reviews: [
            { id: "r1", rating: 4 },
            { id: "r2", rating: 5 },
          ],
          summary: { count: 100, average: 4.5 },
        },
        "100 reviews",
      ],
      ["Application/Vnd.Reviews+JSON ; charset=utf-8", one, "1 review "],
    ] as const)("accepts %s with %j", async (type, body, count) => {
      expect(await liveStatus(page, body, type)).toEqual({
        mode: "live",
        text: expect.stringContaining(count),
      });
    });
  });
}
