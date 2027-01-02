import { createHash } from "node:crypto";

export * from "./content-rules.ts";

/** SHA-256 of the body in Unicode NFC, whitespace collapsed and trimmed (§7.2). */
export function bodyHash(body: string): string {
  const normalized = body.normalize("NFC").replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export { isSafeKey } from "./safe-key.ts";
