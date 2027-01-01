#!/usr/bin/env node
// CI smoke for the Compose stack: signs in to Studio in headless Chromium with the password in
// apps/admin/.env, opens the demo store's Reviews page and waits for a review to render. Any
// console error or uncaught exception fails it. Drives Chromium over the DevTools protocol like
// docs/assets/capture.mjs, so it needs no browser package.
//
//   PUBLIC_KEY=<demo store public key> node scripts/ci-studio-browser-smoke.mjs
//
// Overrides: STUDIO_URL (http://127.0.0.1:4420), API_URL (http://127.0.0.1:3000) and CHROME_PATH
// (else chromium, chromium-browser, google-chrome or google-chrome-stable on PATH).
// The password is typed into the sign-in form and never printed.

import { spawn } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const STUDIO = (process.env.STUDIO_URL || "http://127.0.0.1:4420").replace(/\/+$/, "");
const API = (process.env.API_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const ENV_FILE = new URL("../apps/admin/.env", import.meta.url);
const TIMEOUT_MS = 120_000;
const AUTH_SCREEN = `document.querySelector("[data-auth-screen]")?.getAttribute("data-auth-screen") ?? ""`;
const REVIEW = "[data-review-card], [data-decided-row]";

let browser;
const profile = mkdtempSync(join(tmpdir(), "archway-studio-smoke-"));

function stopBrowser() {
  // Chromium was started in its own process group, so this takes its renderers down too.
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    try {
      process.kill(-browser.pid, "SIGKILL");
    } catch {
      browser.kill("SIGKILL");
    }
  }
  rmSync(profile, { recursive: true, force: true });
}

const overall = setTimeout(() => {
  console.error(`FAIL: the Studio browser smoke did not finish within ${TIMEOUT_MS / 1000}s`);
  stopBrowser();
  process.exit(1);
}, TIMEOUT_MS);

for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => {
    stopBrowser();
    process.exit(1);
  });

try {
  await main();
  console.log("OK: Studio sign-in, favicon, Reviews page and public reviews API all passed");
} catch (error) {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(overall);
  stopBrowser();
}

async function main() {
  const publicKey = process.env.PUBLIC_KEY ?? "";
  if (!/^[A-Za-z0-9_-]+$/.test(publicKey)) throw new Error("PUBLIC_KEY is missing or malformed");
  const password = readPassword();

  await expectStatus(`${STUDIO}/favicon.ico`, 200);
  await expectStatus(`${API}/v1/${publicKey}/products/nw-mug/reviews`, 200);

  const chrome = findChrome();
  browser = spawn(
    chrome,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      // CI runners restrict the user namespaces Chromium's sandbox needs. The page is our own.
      "--no-sandbox",
    ],
    { detached: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  const endpoint = await new Promise((resolve, reject) => {
    let err = "";
    browser.stderr.setEncoding("utf8");
    browser.stderr.on("data", (chunk) => {
      err += chunk;
      const url = /DevTools listening on (ws:\/\/\S+)/.exec(err)?.[1];
      if (url) resolve(url);
    });
    browser.once("error", (e) => reject(new Error(`could not start ${chrome}: ${e.message}`)));
    browser.once("exit", (code) => reject(new Error(`${chrome} exited with ${code}: ${err}`)));
  });
  const httpBase = endpoint.replace(/^ws:/, "http:").replace(/\/devtools\/.*$/, "");
  const target = await (await fetch(`${httpBase}/json/new?about:blank`, { method: "PUT" })).json();
  const page = await connect(target.webSocketDebuggerUrl);
  try {
    await page.send("Runtime.enable");
    await page.send("Log.enable");
    await page.send("Page.enable");

    await navigate(page, `${STUDIO}/`);
    const screen = await waitFor(page, AUTH_SCREEN, "the Studio sign-in screen", 30_000);
    if (screen !== "local-sign-in")
      throw new Error(
        `Studio showed the "${screen}" screen, not the password sign-in. Check STUDIO_ADMIN_PASSWORD, STUDIO_DEFAULT_TENANT_ID and ADMIN_HMAC_SECRET in apps/admin/.env.`,
      );
    await evaluate(
      page,
      `document.querySelector("[data-auth-screen] input[type=password]").focus()`,
    );
    await page.send("Input.insertText", { text: password });
    await evaluate(page, `document.querySelector("[data-local-sign-in]").click()`);
    const signIn = await waitFor(
      page,
      `document.querySelector("[data-sign-in-error]")?.textContent || (${AUTH_SCREEN} ? "" : "signed-in")`,
      "the end of sign-in",
      30_000,
    );
    if (signIn !== "signed-in") throw new Error(`sign-in failed: ${signIn}`);
    console.log("signed in to Studio");

    await navigate(page, `${STUDIO}/reviews`);
    const reviews = await waitFor(
      page,
      `document.querySelectorAll(${JSON.stringify(REVIEW)}).length`,
      "a review on the Reviews page",
      30_000,
    );
    console.log(`Reviews page shows ${reviews} review(s)`);

    // Late console errors from requests the page started while rendering.
    await new Promise((r) => setTimeout(r, 1000));
    if (page.errors.length)
      throw new Error(`the browser reported errors:\n  ${page.errors.join("\n  ")}`);
  } finally {
    page.close();
  }
}

function readPassword() {
  let text;
  try {
    text = readFileSync(ENV_FILE, "utf8");
  } catch {
    throw new Error("apps/admin/.env is missing; run node scripts/init-env.mjs first");
  }
  const raw = /^STUDIO_ADMIN_PASSWORD=(.*)$/m.exec(text)?.[1]?.trim() ?? "";
  const value = /^(["'])(.*)\1$/.exec(raw)?.[2] ?? raw;
  if (!value) throw new Error("STUDIO_ADMIN_PASSWORD is not set in apps/admin/.env");
  return value;
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const name of ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      if (!dir) continue;
      try {
        accessSync(join(dir, name), constants.X_OK);
        return join(dir, name);
      } catch {}
    }
  }
  throw new Error("no Chromium found; set CHROME_PATH");
}

async function expectStatus(url, want) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  await response.body?.cancel();
  if (response.status !== want)
    throw new Error(`GET ${url} returned ${response.status}, want ${want}`);
  console.log(`GET ${url}: ${response.status}`);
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
  if (reply.exceptionDetails)
    throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result.value;
}

/** Polls `expression` until it is truthy and returns that value. */
async function waitFor(page, expression, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const value = await evaluate(page, expression);
      if (value) return value;
    } catch (error) {
      // A navigation can replace the page between polls.
      last = ` (last error: ${error.message})`;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  const errors = page.errors.length ? `\n  browser errors:\n  ${page.errors.join("\n  ")}` : "";
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${label}${last}${errors}`);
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
      errors.push(msg.params.exceptionDetails.exception?.description ?? "uncaught exception");
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error")
      errors.push(
        `console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`,
      );
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error")
      errors.push(`${msg.params.entry.text} ${msg.params.entry.url ?? ""}`.trim());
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
