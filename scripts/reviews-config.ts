import { readFileSync } from "node:fs";
import { ReviewError } from "../src/domain/errors.ts";
import { isRecord } from "../src/domain/policy.ts";
import { diffConfig, parseExport, validateConfig } from "../src/domain/review-config.ts";
import {
  REVIEWS_PROFILE_SCHEMA_VERSION,
  diffProfile,
  parseProfileExport,
  validateProfile,
} from "../src/domain/reviews-profile.ts";

function read(path: string): unknown {
  return JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8"));
}

function isProfileDocument(raw: unknown): boolean {
  return isRecord(raw) && raw.schemaVersion === REVIEWS_PROFILE_SCHEMA_VERSION;
}

function isProfileExportDocument(raw: unknown): boolean {
  return isRecord(raw) && "profile" in raw && "tenantId" in raw && "version" in raw;
}

const [command, ...args] = process.argv.slice(2);
try {
  const [file, proposal] = args;
  if (command === "validate" && args.length === 1 && file) {
    const doc = read(file);
    if (isProfileDocument(doc)) {
      validateProfile(doc);
    } else {
      validateConfig(doc);
    }
    console.log(JSON.stringify({ valid: true }));
  } else if (command === "diff" && args.length === 2 && file && proposal) {
    const exportedDoc = read(file);
    const proposalDoc = read(proposal);
    if (isProfileExportDocument(exportedDoc) || isProfileDocument(proposalDoc)) {
      const plan = diffProfile(parseProfileExport(exportedDoc), proposalDoc);
      console.log(JSON.stringify(plan, null, 2));
      if (plan.changes.length) process.exitCode = 2;
    } else {
      const plan = diffConfig(parseExport(exportedDoc), proposalDoc);
      console.log(JSON.stringify(plan, null, 2));
      if (plan.changes.length) process.exitCode = 2;
    }
  } else {
    console.error(
      "Usage: node scripts/reviews-config.ts validate <config|profile.json> | diff <export.json> <proposal.json>",
    );
    process.exitCode = 1;
  }
} catch (error) {
  console.error(
    JSON.stringify(
      error instanceof ReviewError
        ? { error: error.code, detail: error.detail }
        : { error: error instanceof SyntaxError ? "invalid_json" : "unreadable_file" },
    ),
  );
  process.exitCode = 1;
}
