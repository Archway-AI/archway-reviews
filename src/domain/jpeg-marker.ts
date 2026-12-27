import { jpegKernel } from "./jpeg-kernel.generated.ts";

// Node 24 exposes WebAssembly. The server typecheck intentionally omits DOM globals.
interface JpegExports {
  memory: { buffer: ArrayBuffer };
  block(): number;
  scan(length: number): number;
}
declare const WebAssembly: {
  CompileError: new (...args: never[]) => Error;
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object) => { exports: JpegExports };
};

const runtime = typeof WebAssembly === "undefined" ? undefined : WebAssembly;

function createScanner() {
  if (!runtime) return scalarMarker;
  let compiled: object;
  try {
    compiled = new runtime.Module(Buffer.from(jpegKernel, "base64"));
  } catch (error) {
    // A runtime can expose WebAssembly yet restrict compilation or lack SIMD.
    if (error instanceof runtime.CompileError) return scalarMarker;
    throw error;
  }
  const { memory, block, scan } = new runtime.Instance(compiled).exports;
  // One private, synchronous instance per isolate, with no host callbacks.
  const scratch = new Uint8Array(memory.buffer, block(), 65536);
  return function marker(bytes: Uint8Array, start: number): number {
    let used = 0;
    // Progressive scans may be short. Grow only when there is more entropy data.
    let limit = 4096;
    try {
      while (start + 1 < bytes.length) {
        const count = Math.min(bytes.length - start, limit);
        used = Math.max(used, count);
        scratch.set(new Uint8Array(bytes.buffer, bytes.byteOffset + start, count));
        const found = scan(count);
        if (found >= 0) return start + found;
        // Revisit the last byte in case its marker code is in the next block.
        start += count - 1;
        limit = Math.min(scratch.length, limit * 4);
      }
      return -1;
    } finally {
      scratch.fill(0, 0, used);
    }
  };
}

/**
 * Returns the offset of the first marker that terminates the entropy-coded segment starting at
 * `start`, skipping byte-stuffed `FF 00` and in-scan restart markers `FF D0..D7`, or -1 when the
 * data runs out before any terminating marker.
 */
function scalarMarker(bytes: Uint8Array, start: number): number {
  let pos = start;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    const next = bytes[pos + 1]!;
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
      pos += 2;
      continue;
    }
    // A run of 0xFF fill bytes precedes the marker byte; the marker loop skips them.
    if (next === 0xff) {
      pos++;
      continue;
    }
    return pos;
  }
  return -1;
}

let scanner: typeof scalarMarker | undefined;

export function endOfEntropyData(bytes: Uint8Array, start: number): number {
  scanner ??= createScanner();
  return scanner(bytes, start);
}

export function jpegScanBackend(): "unused" | "typescript" | "rust" {
  if (!scanner) return "unused";
  return scanner === scalarMarker ? "typescript" : "rust";
}
