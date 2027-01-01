#!/usr/bin/env node
// Captures the README screenshots with headless Chromium over the DevTools protocol.
//
//   pnpm build:widgets && pnpm build:admin
//   node examples/playground/serve.mjs --port 4940
//   PORT=4941 pnpm start:admin            # REVIEWS_API_URL unset, so Studio runs on sample data
//   node docs/assets/capture.mjs [--chromium /usr/bin/chromium] [--only storefront-light]
//
// Chromium draws with the host's fonts. The Arabic shot and Studio's "⌘K" keycap need a font with
// those glyphs, such as DejaVu Sans; point XDG_DATA_HOME at a folder whose fonts/ holds one.
//
// Each shot fails on a console error, an uncaught exception, or a page that never becomes ready.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const OUT = new URL(".", import.meta.url);
const PLAYGROUND = "http://127.0.0.1:4940";
const STUDIO = "http://127.0.0.1:4941";

/** Runs in the page. True once every widget on it has rendered its shadow root. */
const WIDGETS_READY = `(() => {
  const els = [...document.querySelectorAll("[data-widget]")];
  return els.length > 0 && els.every((el) => el.shadowRoot && el.shadowRoot.childElementCount > 1);
})()`;

const SHOTS = [
  {
    file: "storefront-light.png",
    url: `${PLAYGROUND}/?mode=sample&theme=classic&locale=en&product=8101`,
    ready: WIDGETS_READY,
    prepare: `(() => {
      document.querySelector(".toolbar").remove();
      const reviews = document.getElementById("reviews");
      scrollTo(0, reviews.getBoundingClientRect().top + scrollY - 24);
    })()`,
  },
  {
    file: "storefront-dark-rtl.png",
    url: `${PLAYGROUND}/?mode=sample&theme=dark&locale=ar&product=8101`,
    ready: WIDGETS_READY,
    prepare: `(() => {
      document.querySelector(".toolbar").remove();
      const reviews = document.getElementById("reviews");
      scrollTo(0, reviews.getBoundingClientRect().top + scrollY - 24);
    })()`,
  },
  {
    file: "studio-moderation.png",
    url: `${STUDIO}/reviews?tab=queue`,
    ready: `document.querySelectorAll("main li, main article, main [role=row]").length > 2`,
    prepare: "0",
  },
];

const { values } = parseArgs({
  options: { chromium: { type: "string", default: "chromium" }, only: { type: "string" } },
});

const profile = mkdtempSync(join(tmpdir(), "archway-capture-"));
const browser = spawn(values.chromium, [
  "--headless=new",
  "--remote-debugging-port=0",
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--hide-scrollbars",
  "--font-render-hinting=none",
]);

try {
  const endpoint = await new Promise((resolve, reject) => {
    let err = "";
    browser.stderr.setEncoding("utf8");
    browser.stderr.on("data", (chunk) => {
      err += chunk;
      const url = /DevTools listening on (ws:\/\/\S+)/.exec(err)?.[1];
      if (url) resolve(url);
    });
    browser.on("exit", (code) => reject(new Error(`chromium exited with ${code}: ${err}`)));
  });
  const httpBase = endpoint.replace(/^ws:/, "http:").replace(/\/devtools\/.*$/, "");
  for (const shot of SHOTS) {
    if (values.only && !shot.file.startsWith(values.only)) continue;
    const bytes = await capture(httpBase, shot);
    writeFileSync(new URL(shot.file, OUT), bytes);
    console.log(`${shot.file}: ${bytes.length} bytes`);
  }
} finally {
  const exited = new Promise((r) => browser.once("exit", r));
  browser.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true });
}

async function capture(httpBase, shot) {
  const target = await (await fetch(`${httpBase}/json/new?about:blank`, { method: "PUT" })).json();
  const page = await connect(target.webSocketDebuggerUrl);
  try {
    await page.send("Runtime.enable");
    await page.send("Log.enable");
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });

    await navigate(page, shot.url);
    await waitFor(page, shot.ready, shot.file);
    await evaluate(page, shot.prepare);
    await evaluate(page, "document.fonts.ready.then(() => true)");
    await new Promise((r) => setTimeout(r, 800));

    if (page.errors.length) throw new Error(`${shot.file}: ${page.errors.join("\n")}`);
    const { data } = await page.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  } finally {
    page.close();
    await fetch(`${httpBase}/json/close/${target.id}`);
  }
}

async function navigate(page, url) {
  const loaded = page.once("Page.loadEventFired");
  await page.send("Page.navigate", { url });
  await loaded;
}

async function evaluate(page, expression) {
  const reply = await page.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.text);
  return reply.result.value;
}

async function waitFor(page, expression, label) {
  for (let i = 0; i < 100; i++) {
    if (await evaluate(page, expression)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${label}: the page never became ready`);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  const waiters = new Map();
  const errors = [];
  socket.addEventListener("message", ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id !== undefined) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown")
      errors.push(msg.params.exceptionDetails.exception?.description ?? "exception");
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error")
      errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    // Studio serves no favicon; the browser's automatic request for it is not a page error.
    const favicon = (msg.params?.entry?.url ?? "").endsWith("/favicon.ico");
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !favicon)
      errors.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ""}`);
    waiters.get(msg.method)?.(msg.params);
    waiters.delete(msg.method);
  });
  return {
    errors,
    send(method, params = {}) {
      const id = ++next;
      socket.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    once(method) {
      return new Promise((resolve) => waiters.set(method, resolve));
    },
    close() {
      socket.close();
    },
  };
}
