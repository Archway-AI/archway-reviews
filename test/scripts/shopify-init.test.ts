import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type TestFn = (name: string, fn: () => void) => unknown;
const { test } = (process.env.VITEST
  ? await import("vitest")
  : await import("node:test")) as unknown as { test: TestFn };

const script = fileURLToPath(new URL("../../scripts/shopify-init.mjs", import.meta.url));
const args = ["--client-id", "abc1234567890def", "--url", "https://store.example.org"];

function runner(dir: string) {
  return (...flags: string[]) => {
    const result = spawnSync(process.execPath, [script, ...flags], {
      cwd: dir,
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
}

test("help and preview leave no files behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    assert.match(run("--help"), /--client-id/);
    const output = run(...args, "--dry-run");
    assert.match(output, /Dry run/);
    assert.match(output, /application_url = "https:\/\/store.example.org"/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configures the callback, extensions, and default least-privilege scopes", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    const output = run(...args);
    const config = readFileSync(join(dir, "shopify.app.local.toml"), "utf8");
    assert.match(config, /^client_id = "abc1234567890def"$/m);
    assert.match(config, /"https:\/\/store.example.org\/v1\/auth\/shopify\/callback"/);
    assert.match(config, /"extensions\/checkout-ui-extension"/);
    assert.doesNotMatch(config, /REPLACE_WITH|reviews.example.com|^scopes = .*read_all_orders/m);
    assert.match(output, /shopify app config use shopify.app.local.toml\nshopify app deploy/);
    assert.match(output, /api_base_url = https:\/\/store.example.org/);
    assert.match(output, /Protected Customer Data/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("named and custom destinations support explicit historical scope", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    run(...args, "--env", "staging", "--read-all-orders");
    const config = readFileSync(join(dir, "shopify.app.staging.toml"), "utf8");
    assert.match(config, /^scopes = "read_orders,.*read_all_orders"$/m);
    for (const flag of ["--out", "--config"]) {
      run(...args, flag, "custom.toml", "--read-all-orders");
      assert.equal(readFileSync(join(dir, "custom.toml"), "utf8"), config);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requires explicit in-place updates even for aliases of the template", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    run(...args);
    const template = join(dir, "shopify.app.toml");
    const original = readFileSync(join(dir, "shopify.app.local.toml"), "utf8");
    writeFileSync(template, original);
    for (const path of ["./shopify.app.toml", template]) {
      assert.throws(() => run(...args, "--out", path), /--in-place/);
    }
    run(...args, "--in-place", "--read-all-orders", "--dry-run");
    assert.equal(readFileSync(template, "utf8"), original);
    run(...args, "--in-place", "--read-all-orders");
    assert.match(readFileSync(template, "utf8"), /^scopes = .*read_all_orders/m);
    run(...args, "--in-place");
    assert.equal(readFileSync(template, "utf8"), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid identifiers, unsafe filenames and non-origin URLs", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    assert.throws(() => run(...args, "--env", "../preview"), /--env/);
    assert.throws(() => run(...args, "--client-id", 'abc"def'), /--client-id/);
    for (const value of [
      "http://store.example.org",
      "https://localhost",
      "https://127.0.0.1",
      "https://buyer@store.example.org",
      ...["/", "/path", "?", "#", "?a=b", "#a"].map((suffix) => args[3] + suffix),
    ]) {
      assert.throws(() => run(...args, "--url", value), /--url/);
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("localhost requires explicit development mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "shopify-init-"));
  const run = runner(dir);
  try {
    const localArgs = [...args, "--url", "http://localhost:3000"];
    assert.throws(() => run(...localArgs), /HTTPS/);
    assert.match(
      run(...localArgs, "--allow-http-dev", "--dry-run"),
      /application_url = "http:\/\/localhost:3000"/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
