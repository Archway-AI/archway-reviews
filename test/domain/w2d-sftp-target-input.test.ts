import { describe, expect, it } from "vitest";
import { validateSyndicationTargetInput } from "../../src/domain/retail-syndication-input.ts";
import { FAKE_PRIVATE_KEY, makeHostKey, sftpTargetInput } from "../support/sftp-host-key.ts";

const error = (raw: unknown) => {
  const result = validateSyndicationTargetInput(raw);
  return result.ok ? null : result.error;
};

describe("sftp_direct target input", () => {
  it("accepts a pinned target, lowercases the host and defaults the port to 22", () => {
    const result = validateSyndicationTargetInput(
      sftpTargetInput({ sftpHost: "SFTP.Partner.Example.com" }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sftp).toMatchObject({
      host: "sftp.partner.example.com",
      port: 22,
      username: "archway",
      remotePath: "/inbound/reviews",
    });
    expect(result.value.endpointUrl).toBeNull();
    expect(result.value.credential).toBe(FAKE_PRIVATE_KEY);
  });

  it("leaves sftp null for the other transports and refuses sftp fields on them", () => {
    const https = validateSyndicationTargetInput({
      partner: "walmart",
      channel: "retail_syndication",
      transport: "https_push",
      endpointUrl: "https://partner.example.com/hook",
    });
    expect(https.ok && https.value.sftp).toBeNull();
    expect(
      error({
        partner: "walmart",
        channel: "retail_syndication",
        transport: "sftp_manifest",
        endpointUrl: "https://partner.example.com/hook",
        sftpHost: "sftp.partner.example.com",
      }),
    ).toBe("invalid_input");
  });

  it("refuses an endpoint URL beside sftp_direct", () => {
    expect(error(sftpTargetInput({ endpointUrl: "https://partner.example.com/x" }))).toBe(
      "invalid_input",
    );
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.9",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "ff02::1",
    "::",
    "localhost",
    "app.localhost",
    "db.internal",
    "metadata.google.internal",
    "sftp",
    "127.1",
  ])("rejects the host %s", (sftpHost) => {
    expect(error(sftpTargetInput({ sftpHost }))).toMatch(/^(sftp_host_|invalid_sftp_host)/);
  });

  it.each([
    "host.example.com:22",
    "user@host.example.com",
    "host.example.com/path",
    "host.example.com.",
    "",
  ])("rejects the malformed host %j", (sftpHost) => {
    expect(error(sftpTargetInput({ sftpHost }))).toBe("invalid_sftp_host");
  });

  it("accepts a public IP literal", () => {
    expect(validateSyndicationTargetInput(sftpTargetInput({ sftpHost: "93.184.216.34" })).ok).toBe(
      true,
    );
  });

  it("rejects a bad port and username", () => {
    for (const sftpPort of [0, 65536, 22.5, "22"]) {
      expect(error(sftpTargetInput({ sftpPort }))).toBe("invalid_sftp_port");
    }
    for (const sftpUsername of ["", "-lead", "a b", "a;b", "x".repeat(65)]) {
      expect(error(sftpTargetInput({ sftpUsername }))).toBe("invalid_sftp_username");
    }
  });

  it.each(["inbound", "/a/../b", "/..", "/a//b", "/a b", "/a;rm", `/${"a".repeat(256)}`])(
    "rejects the remote path %j",
    (sftpRemotePath) => {
      expect(error(sftpTargetInput({ sftpRemotePath }))).toBe("invalid_sftp_remote_path");
    },
  );

  it("rejects a fingerprint that does not match the key line", () => {
    const other = makeHostKey();
    expect(error(sftpTargetInput({ sftpHostKeySha256: other.fingerprint }))).toBe(
      "host_key_fingerprint_mismatch",
    );
  });

  it("rejects a key line whose embedded type differs from the declared type", () => {
    const key = makeHostKey();
    const b64 = key.line.split(" ")[1];
    expect(
      error(
        sftpTargetInput({
          sftpHostPublicKey: `ecdsa-sha2-nistp256 ${b64}`,
          sftpHostKeySha256: key.fingerprint,
        }),
      ),
    ).toBe("invalid_sftp_host_public_key");
  });

  it("accepts rsa-sha2-512 only over an ssh-rsa key blob", () => {
    const rsa = makeHostKey("ssh-rsa");
    const b64 = rsa.line.split(" ")[1];
    expect(
      validateSyndicationTargetInput(
        sftpTargetInput({
          sftpHostPublicKey: `rsa-sha2-512 ${b64}`,
          sftpHostKeySha256: rsa.fingerprint,
        }),
      ).ok,
    ).toBe(true);
    const ed = makeHostKey();
    expect(
      error(
        sftpTargetInput({
          sftpHostPublicKey: `rsa-sha2-512 ${ed.line.split(" ")[1]}`,
          sftpHostKeySha256: ed.fingerprint,
        }),
      ),
    ).toBe("invalid_sftp_host_public_key");
  });

  it("rejects an unknown key type, a comment, bad base64 and a missing fingerprint", () => {
    const key = makeHostKey();
    const b64 = key.line.split(" ")[1];
    for (const sftpHostPublicKey of [
      `ssh-dss ${b64}`,
      `${key.line} comment`,
      "ssh-ed25519 !!!",
      "x",
    ]) {
      expect(
        error(sftpTargetInput({ sftpHostPublicKey, sftpHostKeySha256: key.fingerprint })),
      ).toBe("invalid_sftp_host_public_key");
    }
    const { sftpHostKeySha256: _omit, ...rest } = sftpTargetInput();
    expect(error(rest)).toBe("invalid_sftp_host_key_sha256");
    expect(error(sftpTargetInput({ sftpHostKeySha256: "SHA256:short" }))).toBe(
      "invalid_sftp_host_key_sha256",
    );
  });

  it("never learns a host key: a missing key line is an error", () => {
    const { sftpHostPublicKey: _omit, ...rest } = sftpTargetInput();
    expect(error(rest)).toBe("invalid_sftp_host_public_key");
  });

  it("accepts only a private key as the credential, never a password", () => {
    expect(error(sftpTargetInput({ credential: "hunter2-password" }))).toBe(
      "sftp_private_key_required",
    );
    expect(error(sftpTargetInput({ credential: null }))).toBe("sftp_private_key_required");
    expect(error(sftpTargetInput({ credential: `${FAKE_PRIVATE_KEY}\u0000` }))).toBe(
      "sftp_private_key_required",
    );
    expect(
      error(
        sftpTargetInput({
          credential: `-----BEGIN RSA PRIVATE KEY-----\n${"A".repeat(16 * 1024)}\n-----END RSA PRIVATE KEY-----`,
        }),
      ),
    ).toBe("sftp_private_key_required");
    expect(
      validateSyndicationTargetInput(
        sftpTargetInput({
          credential: "-----BEGIN RSA PRIVATE KEY-----\nFAKE\n-----END RSA PRIVATE KEY-----",
        }),
      ).ok,
    ).toBe(true);
  });

  it("leaves the credential unset when omitted, so an edit can keep the stored key", () => {
    const { credential: _omit, ...rest } = sftpTargetInput();
    const result = validateSyndicationTargetInput(rest);
    expect(result.ok && result.value.credential).toBeUndefined();
  });
});
