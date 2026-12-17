import { createHmac } from "node:crypto";
import type { Keyring } from "./keyring.ts";

/** Trimmed, NFC and lower case: the form every email key is computed from (§7.2). */
export function normalizeEmail(raw: string): string {
  return raw.normalize("NFC").trim().toLowerCase();
}

const ADDRESS_PART = String.raw`[^\s\p{Cc},;:<>()[\]\\"@]`;
const SINGLE_ADDRESS = new RegExp(`^${ADDRESS_PART}{1,64}@${ADDRESS_PART}{1,253}$`, "u");

/**
 * True for one bare address. A list, a display name, white space or a line break is refused, so
 * the string a suppression is checked against is the one address the mail goes to.
 */
export function isSingleEmailAddress(raw: string): boolean {
  if (!SINGLE_ADDRESS.test(raw)) return false;
  const domain = raw.slice(raw.indexOf("@") + 1);
  return domain.includes(".") && domain.split(".").every((label) => label !== "");
}

export interface EmailHmac {
  readonly hmac: string;
  readonly keyId: string;
}

/**
 * HMAC-SHA256 of the normalized address under the tenant's key. A plain hash of an email is
 * reversible by dictionary, so this is keyed, and two tenants get different values (§5.6).
 */
export function emailHmac(
  keyring: Keyring,
  tenantId: string,
  email: string,
  keyId: string = keyring.currentKeyId(tenantId),
): EmailHmac {
  const key = keyring.tenantKey(tenantId, keyId, "email");
  const hmac = createHmac("sha256", key).update(normalizeEmail(email), "utf8").digest("hex");
  return { hmac, keyId };
}
