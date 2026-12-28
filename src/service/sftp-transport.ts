import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SFTP_KEY_TYPES, sftpBlobKeyType } from "../domain/retail-syndication-input.ts";

/** The alias the temporary known_hosts file and `HostKeyAlias` agree on. */
export const SFTP_HOST_KEY_ALIAS = "archway-sftp-target";

export type SftpTransportErrorCode =
  "timeout" | "host_key_rejected" | "auth_failed" | "sftp_failed";

/** A failed upload. Carries a fixed code only: never stderr, paths or key material. */
export class SftpTransportError extends Error {
  readonly code: SftpTransportErrorCode;
  constructor(code: SftpTransportErrorCode) {
    super(`sftp_${code}`);
    this.name = "SftpTransportError";
    this.code = code;
  }
}

export interface SftpUploadRequest {
  /** The hostname the operator pinned. Informational: the connection goes to `pinnedIp`. */
  readonly hostAlias: string;
  /** The SSRF-checked public IP the client connects to. The hostname is never re-resolved. */
  readonly pinnedIp: string;
  readonly port: number;
  readonly username: string;
  readonly remoteDir: string;
  readonly fileName: string;
  /** One OpenSSH public key line: `<type> <base64>`. */
  readonly hostPublicKey: string;
  /** OpenSSH or PEM private key text. */
  readonly privateKey: string;
  readonly body: string;
  /** Total budget for local staging and the OpenSSH process. */
  readonly timeoutMs: number;
}

/** Resolves when the file is on the server under its final name; rejects with `SftpTransportError`. */
export type SftpTransportAdapter = (request: SftpUploadRequest) => Promise<void>;

export interface SftpExecOptions {
  readonly timeout: number;
  readonly env: Readonly<Record<string, string>>;
  readonly windowsHide: boolean;
}
/** Rejects on a non-zero exit, a signal or a timeout, with `stderr`, `killed` and `signal` when known. */
export type SftpExecFile = (
  file: string,
  args: readonly string[],
  options: SftpExecOptions,
) => Promise<unknown>;

const defaultExecFile: SftpExecFile = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { ...options, env: { ...options.env } }, (error, _out, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(undefined);
    });
  });

const SAFE_PATH = /^\/[A-Za-z0-9._/-]{0,255}$/;
const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** No leading `-` (an sftp option), no whitespace or control character, no `@` or `:`. */
const SAFE_USERNAME = /^(?!-)[^\s\p{Cc}@:]+$/u;
/** One base64 blob on one line. */
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_CONNECT_TIMEOUT_S = 60;

const cleanFileNamePart = (value: string, max: number) =>
  value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, max);

/** `<partner>-<sanitized batch key>-<unix ts>.<json|xml>`, with only `[A-Za-z0-9._-]`. */
export function sftpFileName(input: {
  readonly partner: string;
  readonly batchKey: string;
  readonly timestampSec: number;
  readonly contentType: string;
}): string {
  const clean = cleanFileNamePart;
  const ext = input.contentType.toLowerCase().includes("xml") ? "xml" : "json";
  return `${clean(input.partner, 40)}-${clean(input.batchKey, 100)}-${Math.floor(
    input.timestampSec,
  )}.${ext}`;
}

/** The host key algorithms the client offers: only the pinned key's own type. */
function hostKeyAlgorithms(declaredType: string): string {
  return declaredType === "ssh-rsa" ? "rsa-sha2-512,rsa-sha2-256,ssh-rsa" : declaredType;
}

export interface SftpArgsInput {
  readonly batchPath: string;
  readonly keyPath: string;
  readonly knownHostsPath: string;
  readonly username: string;
  readonly pinnedIp: string;
  readonly port: number;
  /** The declared host key type, e.g. `ssh-ed25519`. */
  readonly hostKeyType: string;
  readonly timeoutMs: number;
}

/**
 * The full sftp argument vector. Every option that could let the client read local config, use
 * an agent, learn a host key, hop through a proxy or ask for a password is pinned off.
 */
export function buildSftpArgs(input: SftpArgsInput): string[] {
  const connectTimeoutS = Math.min(
    MAX_CONNECT_TIMEOUT_S,
    Math.max(1, Math.ceil(input.timeoutMs / 1000)),
  );
  const destinationHost = input.pinnedIp.includes(":") ? `[${input.pinnedIp}]` : input.pinnedIp;
  return [
    "-F",
    "/dev/null",
    "-b",
    input.batchPath,
    "-i",
    input.keyPath,
    "-P",
    String(input.port),
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    // ssh splits this value on whitespace and expands `%` tokens, so the path is quoted and
    // every `%` is doubled.
    `UserKnownHostsFile=${quote(input.knownHostsPath.replace(/%/g, "%%"))}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    `HostKeyAlias=${SFTP_HOST_KEY_ALIAS}`,
    "-o",
    "CheckHostIP=no",
    "-o",
    `HostKeyAlgorithms=${hostKeyAlgorithms(input.hostKeyType)}`,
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
    `ConnectTimeout=${connectTimeoutS}`,
    "-o",
    "LogLevel=ERROR",
    // Ends option parsing, so the destination can never be read as an option.
    "--",
    `${input.username}@${destinationHost}`,
  ];
}

function quote(path: string): string {
  return `"${path.replace(/[\\"]/g, "\\$&")}"`;
}

function classify(error: unknown): SftpTransportErrorCode {
  const e = (error ?? {}) as { killed?: unknown; signal?: unknown; stderr?: unknown };
  if (e.killed === true || e.signal === "SIGTERM" || e.signal === "SIGKILL") return "timeout";
  const stderr = typeof e.stderr === "string" ? e.stderr : "";
  if (
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No matching host key type/i.test(
      stderr,
    )
  ) {
    return "host_key_rejected";
  }
  // "Permission denied (publickey)" is an SSH login refusal; a remote write refusal is not.
  if (/Permission denied \(/i.test(stderr)) return "auth_failed";
  return "sftp_failed";
}

/**
 * Uploads with the system OpenSSH `sftp` client, never through a shell. The payload goes to
 * `<name>.part` and is renamed into place so a partner never picks up a half-written file.
 */
export function createOpenSshSftpAdapter(
  options: {
    readonly execFileImpl?: SftpExecFile;
    readonly sftpPath?: string;
    readonly mkdtempImpl?: (prefix: string) => Promise<string>;
    readonly writeFileImpl?: typeof writeFile;
    readonly rmImpl?: typeof rm;
    readonly monotonicMs?: () => number;
  } = {},
): SftpTransportAdapter {
  const exec = options.execFileImpl ?? defaultExecFile;
  const sftpPath = options.sftpPath ?? "/usr/bin/sftp";
  const makeTempDir = options.mkdtempImpl ?? mkdtemp;
  const write = options.writeFileImpl ?? writeFile;
  const remove = options.rmImpl ?? rm;
  const monotonicMs = options.monotonicMs ?? (() => performance.now());
  return async (request) => {
    const startedAt = monotonicMs();
    // The adapter is the last boundary before argv and the batch file, so it checks every field
    // itself rather than trusting the caller's validation.
    const remoteDir = request.remoteDir.replace(/\/+$/, "");
    const keyParts = request.hostPublicKey.split(" ");
    const [type, blob] = keyParts;
    if (
      !SAFE_USERNAME.test(request.username) ||
      request.pinnedIp.includes("%") ||
      isIP(request.pinnedIp) === 0 ||
      !Number.isInteger(request.port) ||
      request.port < 1 ||
      request.port > 65_535 ||
      (remoteDir !== "" && !SAFE_PATH.test(remoteDir)) ||
      request.remoteDir.includes("//") ||
      remoteDir.split("/").includes("..") ||
      !SAFE_FILE_NAME.test(request.fileName) ||
      keyParts.length !== 2 ||
      type === undefined ||
      blob === undefined ||
      !(SFTP_KEY_TYPES as readonly string[]).includes(type) ||
      !KEY_BLOB.test(blob)
    ) {
      throw new SftpTransportError("sftp_failed");
    }
    const finalPath = `${remoteDir}/${request.fileName}`;
    const dir = await makeTempDir(join(tmpdir(), "archway-sftp-"));
    try {
      const keyPath = join(dir, "id");
      const knownHostsPath = join(dir, "known_hosts");
      const payloadPath = join(dir, "payload");
      const batchPath = join(dir, "batch");
      const privateKey = request.privateKey.endsWith("\n")
        ? request.privateKey
        : `${request.privateKey}\n`;
      await Promise.all([
        write(keyPath, privateKey, { mode: 0o600 }),
        write(knownHostsPath, `${SFTP_HOST_KEY_ALIAS} ${sftpBlobKeyType(type)} ${blob}\n`, {
          mode: 0o600,
        }),
        write(payloadPath, request.body, { mode: 0o600 }),
        write(
          batchPath,
          `put ${quote(payloadPath)} ${quote(`${finalPath}.part`)}\n` +
            `rename ${quote(`${finalPath}.part`)} ${quote(finalPath)}\n`,
          { mode: 0o600 },
        ),
      ]);
      // execFile treats a zero timeout as unlimited. Never round a partial millisecond up.
      const timeoutMs = Math.floor(request.timeoutMs - (monotonicMs() - startedAt));
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
        throw new SftpTransportError("timeout");
      try {
        await exec(
          sftpPath,
          buildSftpArgs({
            batchPath,
            keyPath,
            knownHostsPath,
            username: request.username,
            pinnedIp: request.pinnedIp,
            port: request.port,
            hostKeyType: type,
            timeoutMs,
          }),
          {
            timeout: timeoutMs,
            env: { PATH: "/usr/bin:/bin" },
            windowsHide: true,
          },
        );
      } catch (error) {
        throw new SftpTransportError(classify(error));
      }
    } catch (error) {
      // A local file error must not surface its path.
      throw error instanceof SftpTransportError ? error : new SftpTransportError("sftp_failed");
    } finally {
      await remove(dir, { recursive: true, force: true });
    }
  };
}
