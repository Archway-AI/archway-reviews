// QR Code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to 10.
// Pure and dependency-free so the API and Studio render the same symbol.

export const QR_MAX_VERSION = 10;

/** Thrown when the UTF-8 text is longer than a version 10-M symbol holds (213 bytes). */
export class QrCapacityError extends Error {
  readonly code = "qr_capacity_exceeded";
  readonly byteLength: number;
  readonly maxBytes: number;
  constructor(byteLength: number, maxBytes: number) {
    super(`QR text is ${byteLength} bytes; version ${QR_MAX_VERSION}-M holds ${maxBytes}`);
    this.name = "QrCapacityError";
    this.byteLength = byteLength;
    this.maxBytes = maxBytes;
  }
}

export interface QrCode {
  readonly version: number;
  /** Modules per side: 17 + 4 × version. */
  readonly size: number;
  /** `modules[row][column]`, true for a dark module. */
  readonly modules: boolean[][];
}

/** Level M block layout per version: EC codewords per block, then [blocks, data codewords] groups. */
interface BlockLayout {
  readonly ecPerBlock: number;
  readonly groups: readonly (readonly [blocks: number, dataPerBlock: number])[];
}

const LEVEL_M_BLOCKS: readonly BlockLayout[] = [
  { ecPerBlock: 10, groups: [[1, 16]] },
  { ecPerBlock: 16, groups: [[1, 28]] },
  { ecPerBlock: 26, groups: [[1, 44]] },
  { ecPerBlock: 18, groups: [[2, 32]] },
  { ecPerBlock: 24, groups: [[2, 43]] },
  { ecPerBlock: 16, groups: [[4, 27]] },
  { ecPerBlock: 18, groups: [[4, 31]] },
  {
    ecPerBlock: 22,
    groups: [
      [2, 38],
      [2, 39],
    ],
  },
  {
    ecPerBlock: 22,
    groups: [
      [3, 36],
      [2, 37],
    ],
  },
  {
    ecPerBlock: 26,
    groups: [
      [4, 43],
      [1, 44],
    ],
  },
];

/** Alignment pattern centre coordinates per version (row and column use the same list). */
const ALIGNMENT_CENTRES: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

function layoutFor(version: number): BlockLayout {
  const layout = LEVEL_M_BLOCKS[version - 1];
  if (!layout) throw new RangeError(`QR version must be 1 to ${QR_MAX_VERSION}`);
  return layout;
}

function dataCodewords(version: number): number {
  return layoutFor(version).groups.reduce((sum, [blocks, data]) => sum + blocks * data, 0);
}

/** Byte mode count indicator: 8 bits up to version 9, 16 bits from version 10. */
function countBits(version: number): number {
  return version < 10 ? 8 : 16;
}

/** The most UTF-8 bytes a level M symbol of this version holds in byte mode. */
export function byteCapacity(version: number): number {
  return Math.floor((dataCodewords(version) * 8 - 4 - countBits(version)) / 8);
}

// ---------------------------------------------------------------------------------------------
// GF(256) with the primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D), and Reed-Solomon
// ---------------------------------------------------------------------------------------------

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let value = 1;
  for (let power = 0; power < 255; power++) {
    EXP[power] = value;
    LOG[value] = power;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let power = 255; power < 512; power++) EXP[power] = EXP[power - 255]!;
}

function gfMultiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!;
}

/** Coefficients of (x − α^0)(x − α^1)…(x − α^(degree−1)), highest power first, leading 1 dropped. */
function generatorPolynomial(degree: number): Uint8Array {
  const poly = new Uint8Array(degree + 1);
  poly[0] = 1;
  for (let root = 0; root < degree; root++) {
    const factor = EXP[root]!;
    for (let i = root + 1; i >= 1; i--) poly[i] = poly[i]! ^ gfMultiply(poly[i - 1]!, factor);
  }
  return poly.subarray(1);
}

/** The `ecLength` Reed-Solomon error correction codewords for one block of data codewords. */
export function reedSolomonEncode(data: readonly number[], ecLength: number): number[] {
  const generator = generatorPolynomial(ecLength);
  const remainder = Array.from({ length: ecLength }, () => 0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift()!;
    remainder.push(0);
    for (let i = 0; i < ecLength; i++) {
      remainder[i] = remainder[i]! ^ gfMultiply(generator[i]!, factor);
    }
  }
  return remainder;
}

// ---------------------------------------------------------------------------------------------
// Data codewords
// ---------------------------------------------------------------------------------------------

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function smallestVersion(byteLength: number): number {
  for (let version = 1; version <= QR_MAX_VERSION; version++) {
    if (byteLength <= byteCapacity(version)) return version;
  }
  throw new QrCapacityError(byteLength, byteCapacity(QR_MAX_VERSION));
}

/** Mode, count, payload, terminator and pad codewords: exactly the version's data capacity. */
function dataCodewordsFor(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, countBits(version));
  for (const byte of bytes) push(byte, 8);
  const capacityBits = dataCodewords(version) * 8;
  push(0, Math.min(4, capacityBits - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  for (let pad = 0xec; codewords.length < dataCodewords(version); pad ^= 0xec ^ 0x11) {
    codewords.push(pad);
  }
  return codewords;
}

/** Splits into blocks, adds each block's EC codewords, and interleaves data then EC column-wise. */
function interleave(data: readonly number[], version: number): number[] {
  const { ecPerBlock, groups } = layoutFor(version);
  const blocks: { readonly data: number[]; readonly ec: number[] }[] = [];
  let offset = 0;
  for (const [count, length] of groups) {
    for (let b = 0; b < count; b++) {
      const slice = data.slice(offset, offset + length);
      offset += length;
      blocks.push({ data: slice, ec: reedSolomonEncode(slice, ecPerBlock) });
    }
  }
  const out: number[] = [];
  const longest = Math.max(...blocks.map((block) => block.data.length));
  for (let i = 0; i < longest; i++) {
    for (const block of blocks) if (i < block.data.length) out.push(block.data[i]!);
  }
  for (let i = 0; i < ecPerBlock; i++) for (const block of blocks) out.push(block.ec[i]!);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Format and version information
// ---------------------------------------------------------------------------------------------

/** Remainder of `value · x^degree` divided by `generator` over GF(2). */
function bchRemainder(value: number, generator: number, degree: number): number {
  let remainder = value << degree;
  for (let bit = 31 - Math.clz32(remainder); bit >= degree; bit--) {
    if ((remainder >>> bit) & 1) remainder ^= generator << (bit - degree);
  }
  return remainder;
}

/** The 15 format bits for level M (indicator 00) and this mask, after the 0x5412 XOR mask. */
export function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask;
  return ((data << 10) | bchRemainder(data, 0b10100110111, 10)) ^ 0b101010000010010;
}

/** The 18 version information bits for versions 7 and up. */
export function versionBits(version: number): number {
  return (version << 12) | bchRemainder(version, 0b1111100100101, 12);
}

// ---------------------------------------------------------------------------------------------
// Matrix
// ---------------------------------------------------------------------------------------------

class Matrix {
  readonly size: number;
  readonly dark: boolean[][];
  readonly reserved: boolean[][];
  constructor(size: number) {
    this.size = size;
    const blank = () =>
      Array.from({ length: size }, () => Array.from({ length: size }, () => false));
    this.dark = blank();
    this.reserved = blank();
  }
  /** Sets a function module, which data placement and masking skip. */
  fix(row: number, col: number, dark: boolean): void {
    this.dark[row]![col] = dark;
    this.reserved[row]![col] = true;
  }
}

function drawFinder(m: Matrix, centreRow: number, centreCol: number): void {
  // A 7×7 finder plus its one-module light separator, clipped at the symbol edge.
  for (let dr = -4; dr <= 4; dr++) {
    for (let dc = -4; dc <= 4; dc++) {
      const row = centreRow + dr;
      const col = centreCol + dc;
      if (row < 0 || col < 0 || row >= m.size || col >= m.size) continue;
      const ring = Math.max(Math.abs(dr), Math.abs(dc));
      m.fix(row, col, ring !== 2 && ring !== 4);
    }
  }
}

function drawAlignment(m: Matrix, centreRow: number, centreCol: number): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      m.fix(centreRow + dr, centreCol + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
}

function drawFormat(m: Matrix, mask: number): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  const last = m.size - 1;
  // Copy 1, around the top-left finder.
  for (let i = 0; i <= 5; i++) m.fix(i, 8, bit(i));
  m.fix(7, 8, bit(6));
  m.fix(8, 8, bit(7));
  m.fix(8, 7, bit(8));
  for (let i = 9; i < 15; i++) m.fix(8, 14 - i, bit(i));
  // Copy 2, split between the top-right and bottom-left finders.
  for (let i = 0; i < 8; i++) m.fix(8, last - i, bit(i));
  for (let i = 8; i < 15; i++) m.fix(m.size - 15 + i, 8, bit(i));
  // The dark module, always dark, at row 4V + 9, column 8.
  m.fix(m.size - 8, 8, true);
}

function drawVersion(m: Matrix, version: number): void {
  if (version < 7) return;
  const bits = versionBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = m.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    m.fix(b, a, dark); // top-right block
    m.fix(a, b, dark); // bottom-left block
  }
}

function drawFunctionPatterns(m: Matrix, version: number): void {
  for (let i = 0; i < m.size; i++) {
    m.fix(6, i, i % 2 === 0);
    m.fix(i, 6, i % 2 === 0);
  }
  drawFinder(m, 3, 3);
  drawFinder(m, 3, m.size - 4);
  drawFinder(m, m.size - 4, 3);
  const centres = ALIGNMENT_CENTRES[version - 1]!;
  const lastIndex = centres.length - 1;
  centres.forEach((row, i) =>
    centres.forEach((col, j) => {
      const onFinder =
        (i === 0 && j === 0) || (i === 0 && j === lastIndex) || (i === lastIndex && j === 0);
      if (!onFinder) drawAlignment(m, row, col);
    }),
  );
  drawFormat(m, 0); // reserves the format areas; the chosen mask redraws them
  drawVersion(m, version);
}

/** Places codeword bits in the two-column zigzag from the bottom-right, skipping column 6. */
function placeCodewords(m: Matrix, codewords: readonly number[]): void {
  const totalBits = codewords.length * 8;
  let index = 0;
  for (let right = m.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < m.size; step++) {
      const row = upward ? m.size - 1 - step : step;
      for (let offset = 0; offset < 2; offset++) {
        const col = right - offset;
        if (m.reserved[row]![col] || index >= totalBits) continue;
        m.dark[row]![col] = ((codewords[index >>> 3]! >>> (7 - (index & 7))) & 1) === 1;
        index++;
      }
    }
  }
  // Any modules left are remainder bits: light before masking.
}

const MASKS: readonly ((row: number, col: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyMask(m: Matrix, mask: number): void {
  const flip = MASKS[mask]!;
  for (let row = 0; row < m.size; row++) {
    for (let col = 0; col < m.size; col++) {
      if (!m.reserved[row]![col] && flip(row, col)) m.dark[row]![col] = !m.dark[row]![col];
    }
  }
}

const FINDER_LIKE = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
] as const;

/** One row or column of modules for the run and finder-like penalty rules. */
function linePenalty(line: readonly boolean[]): number {
  let score = 0;
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) {
      run++;
      continue;
    }
    if (run >= 5) score += 3 + (run - 5); // N1
    run = 1;
  }
  for (let start = 0; start + 11 <= line.length; start++) {
    for (const pattern of FINDER_LIKE) {
      if (pattern.every((dark, k) => line[start + k] === dark)) score += 40; // N3
    }
  }
  return score;
}

/** The four penalty rules of ISO/IEC 18004 §7.8.3: lower is better. */
export function maskPenalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let score = 0;
  for (let i = 0; i < size; i++) {
    score += linePenalty(modules[i]!);
    score += linePenalty(modules.map((row) => row[i]!));
  }
  let dark = 0;
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const here = modules[row]![col];
      if (here) dark++;
      if (
        row + 1 < size &&
        col + 1 < size &&
        here === modules[row]![col + 1] &&
        here === modules[row + 1]![col] &&
        here === modules[row + 1]![col + 1]
      ) {
        score += 3; // N2
      }
    }
  }
  const percent = (dark * 100) / (size * size);
  score += 10 * Math.floor(Math.abs(percent - 50) / 5); // N4
  return score;
}

/** Encodes UTF-8 text in byte mode at level M, in the smallest version from 1 to 10 that fits. */
export function encodeQr(text: string): QrCode {
  const bytes = utf8(text);
  const version = smallestVersion(bytes.length);
  const size = 17 + 4 * version;
  const m = new Matrix(size);
  drawFunctionPatterns(m, version);
  placeCodewords(m, interleave(dataCodewordsFor(bytes, version), version));

  let best = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < MASKS.length; mask++) {
    applyMask(m, mask);
    drawFormat(m, mask);
    const penalty = maskPenalty(m.dark);
    if (penalty < bestPenalty) {
      best = mask;
      bestPenalty = penalty;
    }
    applyMask(m, mask); // XOR again to undo
  }
  applyMask(m, best);
  drawFormat(m, best);
  return { version, size, modules: m.dark };
}

// ---------------------------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------------------------

export interface QrSvgOptions {
  /** Pixels per module, a whole number from 1 to 64. Default 8. */
  readonly moduleSize?: number;
  /** Quiet zone in modules, a whole number from 0 to 16. Default 4, as the standard asks. */
  readonly margin?: number;
  /** `#RRGGBB`. Default `#000000`. */
  readonly foreground?: string;
  /** `#RRGGBB`. Default `#FFFFFF`. */
  readonly background?: string;
  /** Accessible name, emitted as an escaped `<title>`. */
  readonly title?: string;
}

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

function color(value: string | undefined, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (!HEX_COLOR.test(value)) throw new TypeError(`${name} must be a #RRGGBB color`);
  return value;
}

function wholeNumber(value: number | undefined, fallback: number, max: number, name: string) {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > max) {
    throw new RangeError(`${name} must be a whole number from 0 to ${max}`);
  }
  return resolved;
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A standalone SVG of the code: one background rect and one path of merged horizontal runs. */
export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const moduleSize = wholeNumber(options.moduleSize, 8, 64, "moduleSize");
  if (moduleSize < 1) throw new RangeError("moduleSize must be a whole number from 1 to 64");
  const margin = wholeNumber(options.margin, 4, 16, "margin");
  const foreground = color(options.foreground, "#000000", "foreground");
  const background = color(options.background, "#FFFFFF", "background");
  const { size, modules } = encodeQr(text);

  const runs: string[] = [];
  modules.forEach((row, r) => {
    for (let c = 0; c < size; c++) {
      if (!row[c]) continue;
      const start = c;
      while (c + 1 < size && row[c + 1]) c++;
      runs.push(`M${start + margin},${r + margin}h${c - start + 1}v1H${start + margin}z`);
    }
  });

  const extent = size + 2 * margin;
  const pixels = extent * moduleSize;
  const title = options.title === undefined ? "" : `<title>${escapeXml(options.title)}</title>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels}" height="${pixels}" ` +
    `viewBox="0 0 ${extent} ${extent}" shape-rendering="crispEdges"` +
    `${title ? ' role="img"' : ""}>${title}` +
    `<rect width="${extent}" height="${extent}" fill="${background}"/>` +
    `<path fill="${foreground}" d="${runs.join("")}"/></svg>`
  );
}
