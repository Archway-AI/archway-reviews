import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64, sha256 } from "../../src/domain/sha256.ts";

describe("pure sha256", () => {
  it("matches node:crypto for every length across block boundaries", () => {
    for (let length = 0; length <= 300; length++) {
      const data = randomBytes(length);
      expect(Buffer.from(sha256(data)).toString("hex")).toBe(
        createHash("sha256").update(data).digest("hex"),
      );
    }
  });

  it("matches the FIPS 180-4 test vector", () => {
    expect(Buffer.from(sha256(new TextEncoder().encode("abc"))).toString("hex")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("round-trips base64 and rejects non-base64 text", () => {
    const data = randomBytes(97);
    const b64 = bytesToBase64(data);
    expect(b64).toBe(data.toString("base64"));
    expect(Buffer.from(base64ToBytes(b64)!).equals(data)).toBe(true);
    expect(base64ToBytes("not base64!")).toBeNull();
  });
});
