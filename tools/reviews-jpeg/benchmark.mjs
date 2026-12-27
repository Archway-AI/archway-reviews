import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createHash } from "node:crypto";
import { cpus, loadavg } from "node:os";
import { jpegKernel } from "../../src/domain/jpeg-kernel.generated.ts";

const media = new URL("../../src/domain/media-upload.ts", import.meta.url).href;
const marker = new URL("./jpeg-marker.ts", media).href;
const digest = (x) => createHash("sha256").update(x).digest("hex");
const names = ["scalar", "native", "rust"];
const engines = new Map();
const rounds = Number(process.argv[2] ?? 15);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 101);
const binary = Buffer.from(jpegKernel, "base64");
const expectedHash = digest(binary);
const runtime = globalThis.WebAssembly;

// Isolate just the scanner dependency. The timed default below uses an ordinary import.
async function control(name, wasm) {
  const target =
    name === "native" ? new URL("./native.mjs", import.meta.url).href : marker + "?" + name;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === media + "?" + name && specifier === "./jpeg-marker.ts")
        return { url: target, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    globalThis.WebAssembly = wasm;
    const { endOfEntropyData, jpegScanBackend } = await import(target);
    const { inspectAndSanitizeImage } = await import(media + "?" + name);
    return { endOfEntropyData, inspectAndSanitizeImage, jpegScanBackend };
  } finally {
    globalThis.WebAssembly = runtime;
    hooks.deregister();
  }
}
engines.set("scalar", await control("scalar", undefined));
engines.set("native", await control("native", runtime));
const { inspectAndSanitizeImage } = await import(media);
const { endOfEntropyData, jpegScanBackend } = await import(marker);
assert.equal(jpegScanBackend(), "unused");
engines.set("rust", { inspectAndSanitizeImage, endOfEntropyData });

// Observe a separate, untimed invocation through the same public sanitizer.
const proof = { compiled: 0, entered: 0, completed: 0, bytes: 0 };
let scratch;
const observed = await control("observed", {
  CompileError: runtime.CompileError,
  Module: class extends runtime.Module {
    constructor(bytes) {
      assert.equal(digest(bytes), expectedHash);
      super(bytes);
      proof.compiled++;
    }
  },
  Instance: function ObservedInstance(module) {
    const { memory, block, scan } = new runtime.Instance(module).exports;
    scratch = new Uint8Array(memory.buffer, block(), 65536);
    this.exports = {
      memory,
      block,
      scan(length) {
        proof.entered++;
        proof.bytes += length;
        const result = scan(length);
        proof.completed++;
        return result;
      },
    };
  },
});
console.log(
  JSON.stringify({
    node: process.version,
    cpus: cpus().length,
    load: loadavg(),
    wasm: expectedHash,
    wasmBytes: binary.length,
    rounds,
  }),
);
function check(bytes, start) {
  const ref = engines.get("scalar").endOfEntropyData(bytes, start);
  for (const name of names.slice(1))
    assert.equal(engines.get(name).endOfEntropyData(bytes, start), ref);
}
for (const length of [
  0, 1, 2, 15, 16, 17, 22, 23, 24, 25, 26, 65533, 65534, 65535, 65536, 65537, 131073,
]) {
  for (const pair of [
    [255],
    [255, 0],
    [255, 255],
    [255, 208],
    [255, 215],
    [255, 255, 0],
    [255, 255, 219],
    [255, 216],
    [255, 218],
    [255, 217],
  ]) {
    const b = new Uint8Array(length + 3 + pair.length);
    b.set(pair, length + 3);
    check(b.subarray(2), 1);
    check(Buffer.concat([b, Buffer.from([2, 255, 217])]), 3);
  }
}
let seed = 181;
function randomByte() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed >>> 24;
}
for (let i = 0; i < 1000; i++) {
  const b = new Uint8Array(i + 2);
  for (let j = 0; j < b.length; j++)
    b[j] = [255, 0, 255, 0xd0 + (i % 8), randomByte()][randomByte() % 5];
  check(b, i % 3);
}
const sof = Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 3, 0, 4, 1, 1, 17, 0]);
const meta = Buffer.from([255, 225, 0, 6, 88, 77, 80, 32, 255, 254, 0, 3, 65]);
const sos = Buffer.from([255, 218, 0, 8, 1, 1, 0, 0, 63, 0]);
const eoi = Buffer.from([255, 217, 255, 255, 11]);
function synthetic(total, kind, parts = 1) {
  const groups = [sof];
  let room = total - sof.length - eoi.length - (meta.length + sos.length) * parts;
  let clean = [sof];
  for (let j = parts; j > 0; j--) {
    const data = Buffer.alloc(Math.floor(room / j), 0x31);
    room -= data.length;
    if (kind !== "flat") {
      for (let i = 0; i < data.length - 1; i++) {
        if (
          kind === "dense" ||
          (kind === "triples" && i % 3 === 0) ||
          (kind === "mixed" && randomByte() === 255)
        ) {
          data[i++] = 255;
          data[i] = i % 5 === 0 ? 208 + (i % 8) : 0;
        }
      }
    }
    groups.push(meta, sos, data);
    clean.push(sos, data);
  }
  groups.push(eoi);
  clean.push(eoi.subarray(0, 2));
  const joined = Buffer.concat(groups);
  assert.equal(joined.length, total);
  const storage = Buffer.alloc(joined.length + 64, 255);
  storage.set(joined, 32);
  const bytes = storage.subarray(32, storage.length - 32);
  return { bytes, expected: Buffer.concat(clean) };
}
const mib = 1024 * 1024;
for (const [size, kind, parts, repeats] of [
  [32768, "mixed", 1, 32],
  [mib, "flat", 1, 4],
  [mib, "mixed", 1, 4],
  [mib, "mixed", 16, 4],
  [mib, "mixed", 900, 2],
  [mib, "dense", 1, 2],
  [mib, "triples", 1, 2],
  [10 * mib, "mixed", 1, 1],
  [10 * mib, "mixed", 10, 1],
]) {
  const { bytes, expected } = synthetic(size, kind, parts);
  const before = digest(bytes);
  const beforeCalls = proof.entered;
  const answer = observed.inspectAndSanitizeImage(bytes);
  assert.equal(answer.sha256, digest(expected));
  assert.ok(proof.entered - beforeCalls >= parts);
  assert.ok(scratch.every((x) => x === 0));
  const invalid = bytes.subarray(0, bytes.length - 4);
  assert.deepEqual(observed.inspectAndSanitizeImage(invalid), {
    ok: false,
    error: "corrupt_image",
  });
  assert.ok(scratch.every((x) => x === 0));
  for (const name of names) {
    const api = engines.get(name);
    for (const input of [bytes, new Uint8Array(bytes)]) {
      const result = api.inspectAndSanitizeImage(input);
      assert.ok(result.ok && result.strippedMetadata && result.width === 4 && result.height === 3);
      assert.equal(result.sha256, digest(expected));
      assert.equal(Buffer.compare(result.sanitizedBytes, expected), 0);
      assert.deepEqual(api.inspectAndSanitizeImage(input.subarray(0, input.length - 4)), {
        ok: false,
        error: "corrupt_image",
      });
    }
  }
  const rows = [];
  for (let i = -3; i < rounds; i++) {
    for (let n = 0; n < 3; n++) {
      const name = names[(i + n + 3) % 3];
      const run = engines.get(name).inspectAndSanitizeImage;
      const cpu = process.cpuUsage();
      const start = performance.now();
      let done = 0;
      for (let c = 0; c < repeats; c++) done += run(bytes).sanitizedBytes.length;
      const ms = (performance.now() - start) / repeats;
      const usage = process.cpuUsage(cpu);
      assert.equal(done, repeats * expected.length);
      if (i >= 0)
        rows.push({
          i,
          name,
          ms,
          cpuUs: (usage.user + usage.system) / repeats,
          rssKiB: process.resourceUsage().maxRSS,
        });
    }
  }
  assert.equal(digest(bytes), before);
  assert.equal(proof.completed, proof.entered);
  console.log(JSON.stringify({ size, kind, parts, repeats, rows }));
}
assert.equal(jpegScanBackend(), "rust");
assert.equal(observed.jpegScanBackend(), "rust");
assert.equal(engines.get("scalar").jpegScanBackend(), "typescript");
const restricted = await control("restricted", {
  CompileError: runtime.CompileError,
  Module: function Unavailable() {
    throw new runtime.CompileError("test runtime");
  },
});
const small = synthetic(32768, "mixed", 4);
assert.deepEqual(
  restricted.inspectAndSanitizeImage(small.bytes),
  inspectAndSanitizeImage(small.bytes),
);
assert.equal(restricted.jpegScanBackend(), "typescript");
const before = proof.entered;
assert.deepEqual(observed.inspectAndSanitizeImage(new Uint8Array(10 * mib + 1)), {
  ok: false,
  error: "file_too_large",
});
assert.equal(proof.entered, before);
assert.equal(proof.compiled, 1);
console.log(
  JSON.stringify({
    proof,
    defaultBackend: jpegScanBackend(),
    restricted: restricted.jpegScanBackend(),
  }),
);
