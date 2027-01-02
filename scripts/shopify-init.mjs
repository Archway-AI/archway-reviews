#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { validateExtensionBaseUrl } from "../extensions/shared/api-base-url.ts";

const usage = `Usage: node scripts/shopify-init.mjs --client-id <id> --url https://reviews.example.com
  --env <name>       Write shopify.app.<name>.toml (default local)
  --out <path>       Choose a different output path (alias --config)
  --in-place         Update shopify.app.toml itself
  --read-all-orders  Include orders older than 60 days (requires Shopify approval)
  --allow-http-dev   Allow localhost for development only
  --dry-run          Print the generated config without writing it
  --help             Show these options`;

const template = "shopify.app.toml";
const bundled = fileURLToPath(new URL("../shopify.app.toml", import.meta.url));

function options() {
  const { values } = parseArgs({
    options: {
      "client-id": { type: "string" },
      url: { type: "string" },
      env: { type: "string", default: "local" },
      out: { type: "string" },
      config: { type: "string" },
      "in-place": { type: "boolean" },
      "read-all-orders": { type: "boolean" },
      "allow-http-dev": { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return null;
  const clientId = values["client-id"];
  if (!clientId || !/^[a-z0-9]+$/i.test(clientId))
    throw new Error("Provide an alphanumeric --client-id from the Shopify Dev Dashboard.");
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(values.env))
    throw new Error("Use letters, digits, underscores or hyphens for --env.");
  const raw = values.url ?? "";
  if (!/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(raw))
    throw new Error(
      "Use an HTTPS origin for --url without a trailing slash, path, query or fragment.",
    );
  const local = values["allow-http-dev"] && /^https?:\/\/localhost(:\d+)?$/i.test(raw);
  const url = validateExtensionBaseUrl(raw, {
    allowAnyHttpsOrigin: true,
    allowLocalhost: local,
    allowedOrigins: local ? [new URL(raw).origin] : undefined,
  });
  if (!url.ok) throw new Error(`Invalid --url. ${url.reason}`);
  const inPlace = values["in-place"];
  const custom = values.out ?? values.config;
  if (
    (inPlace && custom !== undefined) ||
    (values.out !== undefined && values.config !== undefined)
  )
    throw new Error("Choose only one of --in-place, --out or --config.");
  const named = `shopify.app.${values.env}.toml`;
  const path = inPlace ? template : (custom ?? named);
  const source = existsSync(template) ? template : bundled;
  if (
    !inPlace &&
    (resolve(path) === resolve(template) ||
      (existsSync(path) &&
        [source, bundled].some((file) => statSync(file).ino === statSync(path).ino)))
  )
    throw new Error("Use --in-place to overwrite shopify.app.toml.");
  return {
    source,
    path,
    named,
    local,
    clientId,
    origin: url.baseUrl,
    dryRun: values["dry-run"],
    allOrders: values["read-all-orders"],
  };
}

function render({ source, clientId, origin, allOrders }) {
  const input = readFileSync(source, "utf8");
  const changes = {
    client_id: JSON.stringify(clientId),
    application_url: JSON.stringify(origin),
    redirect_urls: JSON.stringify([origin + "/v1/auth/shopify/callback"]),
  };
  const scopes = /^scopes = "([^"]+)"$/m.exec(input)?.[1];
  if (!scopes) throw new Error("Missing Shopify scopes in the template.");
  const list = scopes.split(",").filter((scope) => scope !== "read_all_orders");
  if (allOrders) list.push("read_all_orders");
  changes.scopes = JSON.stringify(list.join(","));
  let output = input;
  for (const [key, value] of Object.entries(changes)) {
    const field = new RegExp(`^${key} = .+$`, "m");
    if (!field.test(output)) throw new Error(`Missing ${key} in the Shopify template.`);
    output = output.replace(field, `${key} = ${value}`);
  }
  return output;
}

function main() {
  const config = options();
  if (!config) return console.log(usage);
  const output = render(config);
  const { path, named, origin, dryRun, local, allOrders } = config;
  if (dryRun) console.log(`Dry run. Would write ${path}\n${output}`);
  else {
    writeFileSync(path, output);
    console.log(`Wrote ${path}`);
  }
  console.log(`Before installing on a live store, request Protected Customer Data in API access.
  [ ] Level 1 for customer data
  [ ] Level 2 for name, email, phone and address`);
  if (allOrders) console.log("  [ ] Obtain approval for read_all_orders");
  if (local) console.log("Local preview only. Rerun with a public HTTPS origin before deploying.");
  else
    console.log(
      `In Checkout and Customer Account UI extension settings, set api_base_url = ${origin}`,
    );
  const file =
    resolve(path) === resolve(template)
      ? template
      : /^shopify\.app\.[a-z0-9_-]+\.toml$/i.test(path)
        ? path
        : named;
  if (resolve(path) !== resolve(file))
    console.log(`Copy ${path} to ${file} in the project root first.`);
  console.log(`shopify app config use ${file}\nshopify app deploy`);
}

try {
  main();
} catch (error) {
  console.error(error.message, "\nRun node scripts/shopify-init.mjs --help for usage.");
  process.exitCode = 1;
}
