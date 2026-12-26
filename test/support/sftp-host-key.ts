import { createHash, generateKeyPairSync } from "node:crypto";

/** A throwaway key text that only has the shape of a private key. It is not real key material. */
export const FAKE_PRIVATE_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-TEST-KEY-NOT-A-REAL-KEY-DO-NOT-USE\n-----END OPENSSH PRIVATE KEY-----\n";

function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "latin1") : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

export function fingerprintOf(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** A fresh, valid OpenSSH ed25519 host key line and its SHA256 fingerprint. */
export function makeHostKey(blobType = "ssh-ed25519"): {
  readonly line: string;
  readonly blob: Buffer;
  readonly fingerprint: string;
} {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const blob = Buffer.concat([sshString(blobType), sshString(raw)]);
  return {
    line: `ssh-ed25519 ${blob.toString("base64")}`,
    blob,
    fingerprint: fingerprintOf(blob),
  };
}

/** The input every valid `sftp_direct` target shares; override one field per test. */
export function sftpTargetInput(overrides: Record<string, unknown> = {}) {
  const key = makeHostKey();
  return {
    partner: "walmart",
    channel: "retail_syndication",
    transport: "sftp_direct",
    sftpHost: "sftp.partner.example.com",
    sftpUsername: "archway",
    sftpRemotePath: "/inbound/reviews",
    sftpHostPublicKey: key.line,
    sftpHostKeySha256: key.fingerprint,
    credential: FAKE_PRIVATE_KEY,
    ...overrides,
  };
}
