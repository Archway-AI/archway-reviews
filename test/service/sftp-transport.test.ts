import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import type { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SftpTransportError,
  buildSftpArgs,
  createOpenSshSftpAdapter,
  sftpFileName,
  type SftpExecFile,
  type SftpUploadRequest,
} from "../../src/service/sftp-transport.ts";
import { FAKE_PRIVATE_KEY, makeHostKey } from "../support/sftp-host-key.ts";

const KEY = makeHostKey();
const KEY_BLOB = KEY.line.split(" ")[1];

function request(overrides: Partial<SftpUploadRequest> = {}): SftpUploadRequest {
  return {
    hostAlias: "sftp.partner.example.com",
    pinnedIp: "93.184.216.34",
    port: 2222,
    username: "archway",
    remoteDir: "/inbound/reviews",
    fileName: "walmart-batch-1-1700000000.json",
    hostPublicKey: KEY.line,
    privateKey: FAKE_PRIVATE_KEY,
    body: '{"reviews":[]}',
    timeoutMs: 12_000,
    ...overrides,
  };
}

interface Call {
  file: string;
  args: readonly string[];
  options: { timeout: number; env: Readonly<Record<string, string>>; windowsHide: boolean };
  /** File contents at call time; the directory is gone afterwards. */
  files: Record<string, string>;
  modes: Record<string, number>;
  dirMode: number;
}

function recorder(fail?: (call: Call) => unknown) {
  const calls: Call[] = [];
  const tempRoot = mkdtempSync(join(tmpdir(), "archway-sftp-test-"));
  const mkdtempImpl = async (prefix: string) => {
    expect(prefix).toBe(join(tmpdir(), "archway-sftp-"));
    return tempRoot;
  };
  const exec: SftpExecFile = async (file, args, options) => {
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1] as string;
    const paths = {
      batch: valueOf("-b"),
      key: valueOf("-i"),
      knownHosts: JSON.parse(
        (args.find((a) => a.startsWith("UserKnownHostsFile=")) as string).slice(
          "UserKnownHostsFile=".length,
        ),
      ) as string,
    };
    const dir = dirname(paths.batch);
    expect(dir).toBe(tempRoot);
    expect(paths.batch).toBe(join(tempRoot, "batch"));
    expect(paths.key).toBe(join(tempRoot, "id"));
    expect(paths.knownHosts).toBe(join(tempRoot, "known_hosts"));
    const files: Record<string, string> = {
      batch: readFileSync(join(tempRoot, "batch"), "utf8"),
      key: readFileSync(join(tempRoot, "id"), "utf8"),
      knownHosts: readFileSync(join(tempRoot, "known_hosts"), "utf8"),
      payload: readFileSync(join(tempRoot, "payload"), "utf8"),
    };
    const modes: Record<string, number> = {
      batch: statSync(paths.batch).mode & 0o777,
      key: statSync(paths.key).mode & 0o777,
      knownHosts: statSync(paths.knownHosts).mode & 0o777,
    };
    const call: Call = { file, args, options, files, modes, dirMode: statSync(dir).mode & 0o777 };
    calls.push(call);
    const outcome = fail?.(call);
    if (outcome !== undefined) throw outcome;
    return undefined;
  };
  return { calls, exec, mkdtempImpl };
}

describe("buildSftpArgs", () => {
  const args = buildSftpArgs({
    batchPath: "/t/batch",
    keyPath: "/t/id",
    knownHostsPath: "/t/known_hosts",
    username: "archway",
    pinnedIp: "93.184.216.34",
    port: 2222,
    hostKeyType: "ssh-ed25519",
    timeoutMs: 12_000,
  });

  it("is the exact hardened argument vector, destination last", () => {
    expect(args).toEqual([
      "-F",
      "/dev/null",
      "-b",
      "/t/batch",
      "-i",
      "/t/id",
      "-P",
      "2222",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      'UserKnownHostsFile="/t/known_hosts"',
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "HostKeyAlias=archway-sftp-target",
      "-o",
      "CheckHostIP=no",
      "-o",
      "HostKeyAlgorithms=ssh-ed25519",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "IdentityAgent=none",
      "-o",
      "PasswordAuthentication=no",
      "-o",
      "KbdInteractiveAuthentication=no",
      "-o",
      "ProxyCommand=none",
      "-o",
      "ProxyJump=none",
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "ForwardAgent=no",
      "-o",
      "ConnectTimeout=12",
      "-o",
      "LogLevel=ERROR",
      "--",
      "archway@93.184.216.34",
    ]);
  });

  it("quotes the known_hosts path and doubles every percent sign", () => {
    const odd = buildSftpArgs({
      batchPath: "/b",
      keyPath: "/k",
      knownHostsPath: '/tmp/a b%h/"x"\\known_hosts',
      username: "u",
      pinnedIp: "93.184.216.34",
      port: 22,
      hostKeyType: "ssh-ed25519",
      timeoutMs: 1000,
    });
    expect(odd).toContain('UserKnownHostsFile="/tmp/a b%%h/\\"x\\"\\\\known_hosts"');
  });

  it("brackets an IPv6 destination and rounds the connect timeout up", () => {
    const v6 = buildSftpArgs({
      batchPath: "/b",
      keyPath: "/k",
      knownHostsPath: "/h",
      username: "u",
      pinnedIp: "2606:2800:220:1::1",
      port: 22,
      hostKeyType: "ssh-rsa",
      timeoutMs: 1500,
    });
    expect(v6.at(-1)).toBe("u@[2606:2800:220:1::1]");
    expect(v6).toContain("ConnectTimeout=2");
    expect(v6).toContain("HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256,ssh-rsa");
  });
});

describe("OpenSSH sftp adapter", () => {
  it("runs sftp without a shell, on the pinned IP, with a private temp dir and the pinned key only", async () => {
    const { calls, exec, mkdtempImpl } = recorder();
    await createOpenSshSftpAdapter({
      execFileImpl: exec,
      sftpPath: "/usr/bin/sftp",
      mkdtempImpl,
      monotonicMs: () => 0,
    })(request());
    const [call] = calls;
    expect(calls).toHaveLength(1);
    expect(call?.file).toBe("/usr/bin/sftp");
    expect(call?.options).toEqual({
      timeout: 12_000,
      env: { PATH: "/usr/bin:/bin" },
      windowsHide: true,
    });
    expect(call?.args.at(-1)).toBe("archway@93.184.216.34");
    expect(call?.args.join(" ")).not.toContain("sftp.partner.example.com");
    expect(call?.args).toContain("-P");
    expect(call?.args).toContain("2222");
    expect(call?.dirMode).toBe(0o700);
    expect(call?.modes).toEqual({ batch: 0o600, key: 0o600, knownHosts: 0o600 });
    expect(call?.files.knownHosts).toBe(`archway-sftp-target ssh-ed25519 ${KEY_BLOB}\n`);
    expect(call?.files.key).toBe(FAKE_PRIVATE_KEY);
    expect(call?.files.payload).toBe('{"reviews":[]}');
  });

  it.each([
    [10_100.5, 1899],
    [11_999, 1],
    [11_999.5, null],
    [12_000, null],
    [12_001, null],
  ] as const)("charges %d ms of staging to the upload deadline", async (elapsedMs, remaining) => {
    let now = 50_000;
    const dir = "/synthetic/sftp";
    const exec = vi.fn<SftpExecFile>().mockResolvedValue(undefined);
    const remove = vi.fn<typeof rm>().mockResolvedValue(undefined);
    const upload = createOpenSshSftpAdapter({
      monotonicMs: () => now,
      mkdtempImpl: async () => {
        now += 500;
        return dir;
      },
      writeFileImpl: async (path) => {
        if (path === join(dir, "payload")) now += elapsedMs - 500;
      },
      rmImpl: remove,
      execFileImpl: exec,
    });
    if (remaining === null) {
      await expect(upload(request())).rejects.toMatchObject({
        name: "SftpTransportError",
        code: "timeout",
      });
      expect(exec).not.toHaveBeenCalled();
    } else {
      await upload(request());
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[1]).toContain(`ConnectTimeout=${Math.ceil(remaining / 1000)}`);
      expect(exec.mock.calls[0]?.[2].timeout).toBe(remaining);
    }
    expect(remove).toHaveBeenCalledExactlyOnceWith(dir, { recursive: true, force: true });
  });

  it("uploads to a .part name and renames it, quoting every path", async () => {
    const { calls, exec, mkdtempImpl } = recorder();
    await createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(request());
    const lines = calls[0]?.files.batch?.trimEnd().split("\n");
    const final = "/inbound/reviews/walmart-batch-1-1700000000.json";
    expect(lines).toHaveLength(2);
    expect(lines?.[0]).toMatch(new RegExp(`^put "/[^"]+/payload" "${final}\\.part"$`));
    expect(lines?.[1]).toBe(`rename "${final}.part" "${final}"`);
  });

  it("joins a root remote path without a double slash and adds a newline to a bare key", async () => {
    const { calls, exec, mkdtempImpl } = recorder();
    await createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(
      request({ remoteDir: "/", privateKey: FAKE_PRIVATE_KEY.trimEnd() }),
    );
    expect(calls[0]?.files.batch).toContain('"/walmart-batch-1-1700000000.json.part"');
    expect(calls[0]?.files.key).toBe(FAKE_PRIVATE_KEY);
  });

  it("writes a ssh-rsa known_hosts line for an rsa-sha2 pinned key", async () => {
    const rsa = makeHostKey("ssh-rsa");
    const { calls, exec, mkdtempImpl } = recorder();
    await createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(
      request({ hostPublicKey: `rsa-sha2-256 ${rsa.line.split(" ")[1]}` }),
    );
    expect(calls[0]?.files.knownHosts).toBe(
      `archway-sftp-target ssh-rsa ${rsa.line.split(" ")[1]}\n`,
    );
    expect(calls[0]?.args).toContain("HostKeyAlgorithms=rsa-sha2-256");
  });

  it("removes the temp dir after success and after failure", async () => {
    const dirs: string[] = [];
    const okExec: SftpExecFile = async (_file, args) => {
      const dir = dirname(args[args.indexOf("-b") + 1] as string);
      expect(dir.startsWith(join(tmpdir(), "archway-sftp-"))).toBe(true);
      dirs.push(dir);
    };
    await createOpenSshSftpAdapter({ execFileImpl: okExec })(request());
    const badExec: SftpExecFile = async (_file, args) => {
      const dir = dirname(args[args.indexOf("-b") + 1] as string);
      expect(dir.startsWith(join(tmpdir(), "archway-sftp-"))).toBe(true);
      dirs.push(dir);
      throw Object.assign(new Error("boom"), { stderr: "Connection refused" });
    };
    await expect(createOpenSshSftpAdapter({ execFileImpl: badExec })(request())).rejects.toThrow(
      SftpTransportError,
    );
    expect(dirs).toHaveLength(2);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });

  it.each([
    ["Host key verification failed.", {}, "host_key_rejected"],
    ["WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!", {}, "host_key_rejected"],
    ["archway@93.184.216.34: Permission denied (publickey).", {}, "auth_failed"],
    ['remote open("/in/x.part"): Permission denied', {}, "sftp_failed"],
    ["", { killed: true, signal: "SIGTERM" }, "timeout"],
    ["Connection closed", {}, "sftp_failed"],
    ["", {}, "sftp_failed"],
  ])("maps stderr %j with %j to %s", async (stderr, extra, code) => {
    const { exec, mkdtempImpl } = recorder(() =>
      Object.assign(new Error("exit 255 /secret/path"), { stderr, ...extra }),
    );
    const rejection = await createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(
      request(),
    ).catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(SftpTransportError);
    expect((rejection as SftpTransportError).code).toBe(code);
    expect(String(rejection)).not.toContain("/secret/path");
    expect(String(rejection)).not.toContain(stderr || "never");
  });

  it("refuses an unsafe remote directory or file name before touching the disk", async () => {
    const { calls, exec, mkdtempImpl } = recorder();
    const adapter = createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl });
    await expect(adapter(request({ remoteDir: '/a"b' }))).rejects.toMatchObject({
      code: "sftp_failed",
    });
    await expect(adapter(request({ fileName: "../x.json" }))).rejects.toMatchObject({
      code: "sftp_failed",
    });
    expect(calls).toHaveLength(0);
  });

  it.each<[string, Partial<SftpUploadRequest>]>([
    ["a username that is an option", { username: "-oProxyCommand=touch /tmp/x" }],
    ["a username with a space", { username: "arch way" }],
    ["a username with a tab", { username: "arch\tway" }],
    ["a username with a newline", { username: "arch\nway" }],
    ["a username with a NUL", { username: "arch\u0000way" }],
    ["a username with a control character", { username: "arch\u001bway" }],
    ["a username with an @", { username: "a@evil.example.com" }],
    ["a username with a colon", { username: "arch:way" }],
    ["an empty username", { username: "" }],
    ["a hostname instead of an IP", { pinnedIp: "sftp.partner.example.com" }],
    ["an IP with an option", { pinnedIp: "-oProxyCommand=x" }],
    ["an IP with a trailing space", { pinnedIp: "93.184.216.34 " }],
    ["a short IPv4", { pinnedIp: "93.184.216" }],
    ["an IPv6 zone", { pinnedIp: "fe80::1%eth0" }],
    ["port 0", { port: 0 }],
    ["port 65536", { port: 65_536 }],
    ["a fractional port", { port: 22.5 }],
    ["a NaN port", { port: Number.NaN }],
    ["a .. segment", { remoteDir: "/inbound/../etc" }],
    ["a trailing .. segment", { remoteDir: "/inbound/.." }],
    ["a double slash", { remoteDir: "/inbound//reviews" }],
    ["a leading double slash", { remoteDir: "//inbound" }],
    ["a host key with three tokens", { hostPublicKey: `${KEY.line} comment` }],
    ["a host key with one token", { hostPublicKey: "ssh-ed25519" }],
    ["a host key with two spaces", { hostPublicKey: `ssh-ed25519  ${KEY_BLOB}` }],
    ["an unknown host key type", { hostPublicKey: `ssh-dss ${KEY_BLOB}` }],
    ["a host key blob with a newline", { hostPublicKey: `ssh-ed25519 ${KEY_BLOB}\nevil` }],
    ["a host key blob with bad characters", { hostPublicKey: "ssh-ed25519 AAAA$(id)" }],
    ["a host key blob with inner padding", { hostPublicKey: "ssh-ed25519 AA==AA" }],
  ])("refuses %s before touching the disk", async (_name, overrides) => {
    const { calls, exec, mkdtempImpl } = recorder();
    await expect(
      createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(request(overrides)),
    ).rejects.toMatchObject({ code: "sftp_failed" });
    expect(calls).toHaveLength(0);
  });

  it("accepts an IPv6 pinned IP and a trailing slash on the remote directory", async () => {
    const { calls, exec, mkdtempImpl } = recorder();
    await createOpenSshSftpAdapter({ execFileImpl: exec, mkdtempImpl })(
      request({ pinnedIp: "2606:2800:220:1::1", remoteDir: "/inbound/reviews/" }),
    );
    expect(calls[0]?.args.slice(-2)).toEqual(["--", "archway@[2606:2800:220:1::1]"]);
    expect(calls[0]?.files.batch).toContain('"/inbound/reviews/walmart-batch-1-1700000000.json"');
  });
});

describe("sftpFileName", () => {
  it("is <partner>-<batch>-<ts>.<ext> with only safe characters", () => {
    expect(
      sftpFileName({
        partner: "walmart",
        batchKey: "removal#2026/06 ../x;y",
        timestampSec: 1_700_000_000.9,
        contentType: "application/xml; charset=utf-8",
      }),
    ).toBe("walmart-removal_2026_06_.._x_y-1700000000.xml");
    const json = sftpFileName({
      partner: "target",
      batchKey: "b".repeat(300),
      timestampSec: 5,
      contentType: "application/json",
    });
    expect(json).toMatch(/^target-b{100}-5\.json$/);
    expect(json).toMatch(/^[A-Za-z0-9._-]+$/);
  });
});
