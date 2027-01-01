import type { MailProviderSendPayload } from "@archwayai/sender-port";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSmtpMailProvider,
  MailDeliveryError,
  type SmtpMailProviderOptions,
} from "../../src/service/mail-providers.ts";

// A throwaway self-signed Ed25519 certificate for "localhost", made in memory for each run.
function der(tag: number, ...parts: Buffer[]) {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (...bytes: number[]) => der(0x06, Buffer.from(bytes));
const utcTime = (at: number) =>
  der(0x17, Buffer.from(`${new Date(at).toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));

function selfSignedLocalhost() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const ed25519 = seq(oid(0x2b, 0x65, 0x70));
  const name = seq(der(0x31, seq(oid(0x55, 0x04, 0x03), der(0x0c, Buffer.from("localhost")))));
  const san = seq(oid(0x55, 0x1d, 0x11), der(0x04, seq(der(0x82, Buffer.from("localhost")))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ed25519,
    name,
    seq(utcTime(Date.now() - 60_000), utcTime(Date.now() + 3_600_000)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(san)),
  );
  const certificate = seq(tbs, ed25519, der(0x03, Buffer.from([0]), sign(null, tbs, privateKey)));
  const lines = certificate
    .toString("base64")
    .match(/.{1,64}/g)!
    .join("\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

const tlsIdentity = selfSignedLocalhost();

interface ServerBehaviour {
  readonly mode?: "plain" | "starttls" | "smtps";
  readonly auth?: readonly ("PLAIN" | "LOGIN")[];
  readonly rcptCode?: number;
  /** What the server does after the final `.`: answer with a code, or say nothing. */
  readonly afterData?: number | "silence" | "hang up";
}

interface Seen {
  connections: number;
  closed: number;
  commands: string[];
  securedCommands: string[];
  credentials?: { username: string; password: string };
  wireData: string[];
}

const servers: Server[] = [];
const sockets = new Set<Socket>();
async function closeServers() {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
}
afterEach(async () => {
  await closeServers();
});

async function smtpServer(behaviour: ServerBehaviour = {}) {
  const { mode = "plain", auth = [], rcptCode = 250, afterData = 250 } = behaviour;
  const seen: Seen = { connections: 0, closed: 0, commands: [], securedCommands: [], wireData: [] };

  function converse(socket: Socket, secured: boolean) {
    let buffer = "";
    let state: "command" | "data" | "login-user" | "login-pass" = "command";
    let loginUser = "";
    const reply = (...lines: string[]) =>
      socket.write(
        lines
          .map((l, i) => `${l.slice(0, 3)}${i < lines.length - 1 ? "-" : " "}${l.slice(4)}\r\n`)
          .join(""),
      );
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let end: number;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (state === "data") {
          if (line !== ".") {
            seen.wireData.push(line);
            continue;
          }
          state = "command";
          if (afterData === "hang up") socket.destroy();
          else if (typeof afterData === "number") reply(`${afterData} 2.0.0 queued`);
          continue;
        }
        if (state === "login-user") {
          loginUser = Buffer.from(line, "base64").toString();
          state = "login-pass";
          reply("334 UGFzc3dvcmQ6");
          continue;
        }
        if (state === "login-pass") {
          seen.credentials = {
            username: loginUser,
            password: Buffer.from(line, "base64").toString(),
          };
          state = "command";
          reply("235 2.7.0 ok");
          continue;
        }
        seen.commands.push(line);
        if (secured) seen.securedCommands.push(line);
        const verb = line.split(" ")[0]!.toUpperCase();
        if (verb === "EHLO") {
          const offerTls = mode === "starttls" && !secured;
          reply(
            "250 test.local",
            ...(offerTls ? ["250 STARTTLS"] : []),
            ...(auth.length && !offerTls ? [`250 AUTH ${auth.join(" ")}`] : []),
            "250 8BITMIME",
          );
        } else if (verb === "STARTTLS") {
          reply("220 2.0.0 go ahead");
          socket.removeAllListeners("data");
          const upgraded = new TLSSocket(socket, { isServer: true, ...tlsIdentity });
          converse(upgraded, true);
          return;
        } else if (line.startsWith("AUTH PLAIN ")) {
          const [, username = "", password = ""] = Buffer.from(line.slice(11), "base64")
            .toString()
            .split("\0");
          seen.credentials = { username, password };
          reply("235 2.7.0 ok");
        } else if (line === "AUTH LOGIN") {
          state = "login-user";
          reply("334 VXNlcm5hbWU6");
        } else if (verb === "MAIL") reply("250 2.1.0 ok");
        else if (verb === "RCPT") reply(`${rcptCode} recipient`);
        else if (verb === "DATA") {
          state = "data";
          reply("354 go ahead");
        } else if (verb === "QUIT") {
          reply("221 bye");
          socket.end();
        } else reply("502 unknown");
      }
    });
  }

  const greet = (socket: Socket, secured: boolean) => {
    converse(socket, secured);
    socket.write("220 test.local ESMTP\r\n");
  };
  const server =
    mode === "smtps"
      ? createTlsServer(tlsIdentity, (socket) => greet(socket, true))
      : createServer((socket) => greet(socket, false));
  server.on("connection", (socket: Socket) => {
    seen.connections++;
    sockets.add(socket);
    socket.on("close", () => seen.closed++);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, port: (server.address() as AddressInfo).port };
}

function provider(port: number, options: Partial<SmtpMailProviderOptions> = {}) {
  return createSmtpMailProvider({
    host: "localhost",
    port,
    secure: "none",
    heloName: "client.test",
    timeoutMs: 2_000,
    allowPrivateHost: true,
    ca: tlsIdentity.cert,
    resolveHostIps: async () => ["127.0.0.1"],
    clock: { now: () => new Date("2026-03-04T05:06:07Z") },
    ...options,
  });
}

const payload: MailProviderSendPayload = {
  workspaceId: "ws",
  tenantKey: "ws",
  idempotencyKey: "ws:reviews:req-1:first",
  fromName: "Tea Shop",
  fromEmail: "reviews@shop.example.com",
  toEmail: "buyer@example.com",
  replyTo: "help@shop.example.com",
  subject: "How was your order?",
  text: "Thanks for your order.",
  html: "<p>Thanks for your order.</p>",
  headers: { "X-Campaign": "first" },
};

/** The message as the server stored it: dot-stuffing undone, headers and parts split out. */
function received(seen: Seen) {
  const message = seen.wireData.map((l) => (l.startsWith(".") ? l.slice(1) : l)).join("\r\n");
  const [head = "", ...rest] = message.split("\r\n\r\n");
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r\n[ \t]/g, " ").split("\r\n")) {
    const colon = line.indexOf(":");
    headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
  }
  const boundary = /boundary="([^"]+)"/.exec(headers.get("content-type") ?? "")?.[1] ?? "";
  const part = (type: string) => {
    const chunk = rest
      .join("\r\n\r\n")
      .split(`--${boundary}`)
      .find((p) => p.includes(`text/${type}`));
    const encoded = chunk?.slice(chunk.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "") ?? "";
    const latin1 = encoded
      .replace(/=\r\n/g, "")
      .replace(/=([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    return Buffer.from(latin1, "latin1").toString("utf8");
  };
  return { headers, text: part("plain"), html: part("html"), wire: message };
}

describe("W2-B SMTP mail provider", () => {
  it("delivers a MIME message over plaintext with no credentials", async () => {
    const { seen, port } = await smtpServer();
    const result = await provider(port).sendRaw({
      ...payload,
      subject: "Merci beaucoup ✓",
      text: "Thé vert, ça va ?",
    });

    expect(seen.commands).toEqual([
      "EHLO client.test",
      "MAIL FROM:<reviews@shop.example.com>",
      "RCPT TO:<buyer@example.com>",
      "DATA",
      "QUIT",
    ]);
    const mail = received(seen);
    expect(result.providerMessageId).toMatch(/^[0-9a-f]{32}@shop\.example\.com$/);
    expect(mail.headers.get("message-id")).toBe(`<${result.providerMessageId}>`);
    expect(mail.headers.get("date")).toBe("Wed, 04 Mar 2026 05:06:07 +0000");
    expect(mail.headers.get("from")).toBe("Tea Shop <reviews@shop.example.com>");
    expect(mail.headers.get("to")).toBe("buyer@example.com");
    expect(mail.headers.get("reply-to")).toBe("help@shop.example.com");
    expect(mail.headers.get("x-campaign")).toBe("first");
    expect(mail.headers.get("subject")).toMatch(/^=\?UTF-8\?B\?/);
    expect(mail.headers.get("content-type")).toMatch(/^multipart\/alternative; boundary=/);
    expect(mail.text).toBe("Thé vert, ça va ?");
    expect(mail.html).toBe("<p>Thanks for your order.</p>");
    expect(mail.wire.split("\r\n").every((line) => Buffer.byteLength(line) <= 998)).toBe(true);
  });

  it("uses the same Message-ID when the same send is retried", async () => {
    const { port } = await smtpServer();
    const first = await provider(port).sendRaw(payload);
    const again = await provider(port).sendRaw(payload);
    expect(again.providerMessageId).toBe(first.providerMessageId);
  });

  it("upgrades with STARTTLS before it sends AUTH PLAIN credentials", async () => {
    const { seen, port } = await smtpServer({ mode: "starttls", auth: ["PLAIN", "LOGIN"] });
    await provider(port, {
      secure: "starttls",
      username: "relay-user",
      password: "relay-pass",
    }).sendRaw(payload);

    expect(seen.commands.slice(0, 2)).toEqual(["EHLO client.test", "STARTTLS"]);
    expect(seen.securedCommands[0]).toBe("EHLO client.test");
    expect(seen.securedCommands[1]).toMatch(/^AUTH PLAIN /);
    expect(seen.credentials).toEqual({ username: "relay-user", password: "relay-pass" });
    expect(received(seen).text).toBe(payload.text);
  });

  it("uses AUTH LOGIN over SMTPS when the server offers only LOGIN", async () => {
    const { seen, port } = await smtpServer({ mode: "smtps", auth: ["LOGIN"] });
    await provider(port, {
      secure: "smtps",
      username: "relay-user",
      password: "relay-pass",
    }).sendRaw(payload);

    expect(seen.securedCommands).toContain("AUTH LOGIN");
    expect(seen.credentials).toEqual({ username: "relay-user", password: "relay-pass" });
    expect(seen.commands.at(-1)).toBe("QUIT");
  });

  it("refuses a server whose certificate it does not trust", async () => {
    const { seen, port } = await smtpServer({ mode: "smtps", auth: ["PLAIN"] });
    const untrusting = provider(port, {
      secure: "smtps",
      username: "relay-user",
      password: "relay-pass",
      ca: selfSignedLocalhost().cert,
    });
    await expect(untrusting.sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
    expect(seen.commands).toEqual([]);
    expect(seen.credentials).toBeUndefined();
    await vi.waitFor(() => expect(seen.closed).toBe(1));
  });

  it("refuses to go on when STARTTLS is required but not offered", async () => {
    const { seen, port } = await smtpServer({ mode: "plain", auth: ["PLAIN"] });
    const send = provider(port, {
      secure: "starttls",
      username: "relay-user",
      password: "relay-pass",
    });
    await expect(send.sendRaw(payload)).rejects.toMatchObject({
      outcome: "refused",
      message: "SMTP server does not offer STARTTLS",
    });
    expect(seen.commands).toEqual(["EHLO client.test"]);
    expect(seen.credentials).toBeUndefined();
  });

  it("never configures credentials over plaintext", () => {
    expect(() => provider(25, { secure: "none", username: "u", password: "p" })).toThrow(
      "SMTP credentials need TLS",
    );
    expect(() => provider(25, { secure: "starttls", username: "u" })).toThrow();
  });

  it("dot-stuffs lines that begin with a dot so the message arrives whole", async () => {
    const { seen, port } = await smtpServer();
    const text = "first\n.\n..second\r\n.hidden\rlast";
    await provider(port).sendRaw({ ...payload, text });

    expect(seen.wireData).toContain("..");
    expect(seen.wireData).toContain("...second");
    expect(seen.wireData).toContain("..hidden");
    expect(seen.commands.at(-1)).toBe("QUIT");
    expect(received(seen).text).toBe("first\r\n.\r\n..second\r\n.hidden\r\nlast");
  });

  it.each([
    ["subject", { subject: "Hi\r\nBcc: victim@example.com" }],
    ["from name", { fromName: "Shop\nBcc: victim@example.com" }],
    ["header value", { headers: { "X-Note": "a\r\nBcc: victim@example.com" } }],
    ["header name", { headers: { "X-Note\r\nBcc": "victim@example.com" } }],
    ["recipient", { toEmail: "buyer@example.com\r\nRCPT TO:<victim@example.com>" }],
  ])("rejects a line break in the %s before it connects", async (_field, change) => {
    const { seen, port } = await smtpServer();
    await expect(provider(port).sendRaw({ ...payload, ...change })).rejects.toThrow(
      /Invalid mail (header|address)/,
    );
    expect(seen.connections).toBe(0);
  });

  it("does not connect to a private address unless the operator allows it", async () => {
    const { seen, port } = await smtpServer();
    await expect(
      provider(port, { allowPrivateHost: false }).sendRaw(payload),
    ).rejects.toMatchObject({
      outcome: "refused",
    });
    expect(seen.connections).toBe(0);
  });

  describe("what is known about an email whose send failed", () => {
    it.each([
      ["a 550 for the recipient", { rcptCode: 550 }],
      ["a 451 for the recipient", { rcptCode: 451 }],
      ["a 554 for the message", { afterData: 554 }],
      ["a 452 for the message", { afterData: 452 }],
    ] as const)("did not send it after %s", async (_case, behaviour) => {
      const { port } = await smtpServer(behaviour);
      const error = await provider(port)
        .sendRaw(payload)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailDeliveryError);
      expect(error).toMatchObject({ outcome: "refused" });
    });

    it("did not send it when the connection was refused", async () => {
      const { port } = await smtpServer();
      await closeServers();
      await expect(provider(port).sendRaw(payload)).rejects.toMatchObject({ outcome: "refused" });
    });

    it.each([
      ["hung up", "hang up"],
      ["went silent", "silence"],
    ] as const)("may have sent it when the server %s after the message", async (_c, afterData) => {
      const { port } = await smtpServer({ afterData });
      await expect(provider(port, { timeoutMs: 500 }).sendRaw(payload)).rejects.toMatchObject({
        outcome: "unknown",
      });
    });
  });
});
