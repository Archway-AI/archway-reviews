import { describe, expect, it } from "vitest";
import {
  byteCapacity,
  encodeQr,
  formatBits,
  maskPenalty,
  QrCapacityError,
  reedSolomonEncode,
  renderQrSvg,
  versionBits,
} from "../../src/domain/qr.ts";
import {
  isStorefrontPath,
  qrFilename,
  qrRedirectUrl,
  qrTargetUrl,
  storefrontRoot,
} from "../../src/domain/qr-link.ts";

/** Byte-mode capacity at level M, from the ISO/IEC 18004 capacity table. */
const CAPACITY_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];

/** Level M block layout from the standard: [EC per block, [blocks, data codewords]...]. */
const BLOCKS_M: readonly (readonly [number, ...(readonly [number, number])[]])[] = [
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];

const ALIGNMENT = [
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

/** GF(256) multiply by shift-and-add, independent of the encoder's log tables. */
function gfMul(a: number, b: number): number {
  let product = 0;
  for (let x = a, y = b; y > 0; y >>= 1) {
    if (y & 1) product ^= x;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  return product;
}

function isFunctionModule(version: number, size: number, row: number, col: number): boolean {
  if (row <= 8 && col <= 8) return true; // top-left finder, separator, format
  if (row <= 8 && col >= size - 8) return true; // top-right
  if (row >= size - 8 && col <= 8) return true; // bottom-left and the dark module
  if (row === 6 || col === 6) return true; // timing
  if (version >= 7) {
    if (row < 6 && col >= size - 11 && col <= size - 9) return true;
    if (col < 6 && row >= size - 11 && row <= size - 9) return true;
  }
  const centres = ALIGNMENT[version - 1]!;
  const last = centres.length - 1;
  return centres.some((r, i) =>
    centres.some(
      (c, j) =>
        !((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) &&
        Math.abs(row - r) <= 2 &&
        Math.abs(col - c) <= 2,
    ),
  );
}

const MASKS = [
  (r: number, c: number) => (r + c) % 2 === 0,
  (r: number) => r % 2 === 0,
  (_r: number, c: number) => c % 3 === 0,
  (r: number, c: number) => (r + c) % 3 === 0,
  (r: number, c: number) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r: number, c: number) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r: number, c: number) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r: number, c: number) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** Where format bits 0 to 14 sit, per copy, as [row, column]. */
function formatCells(size: number): { first: [number, number][]; second: [number, number][] } {
  const first: [number, number][] = [
    [0, 8],
    [1, 8],
    [2, 8],
    [3, 8],
    [4, 8],
    [5, 8],
    [7, 8],
    [8, 8],
    [8, 7],
    [8, 5],
    [8, 4],
    [8, 3],
    [8, 2],
    [8, 1],
    [8, 0],
  ];
  const second: [number, number][] = [
    ...Array.from({ length: 8 }, (_, i): [number, number] => [8, size - 1 - i]),
    ...Array.from({ length: 7 }, (_, i): [number, number] => [size - 7 + i, 8]),
  ];
  return { first, second };
}

function readFormat(modules: boolean[][]): { first: number; second: number } {
  const cells = formatCells(modules.length);
  const read = (list: [number, number][]) =>
    list.reduce((bits, [r, c], i) => bits | ((modules[r]![c] ? 1 : 0) << i), 0);
  return { first: read(cells.first), second: read(cells.second) };
}

function maskOf(modules: boolean[][]): number {
  const { first } = readFormat(modules);
  const mask = [0, 1, 2, 3, 4, 5, 6, 7].find((m) => formatBits(m) === first);
  if (mask === undefined) throw new Error("no mask matches the format bits");
  return mask;
}

/** The same symbol under another mask: data modules re-masked and both format copies rewritten. */
function remask(version: number, modules: boolean[][], mask: number): boolean[][] {
  const size = modules.length;
  const from = MASKS[maskOf(modules)]!;
  const to = MASKS[mask]!;
  const out = modules.map((row, r) =>
    row.map((dark, c) =>
      isFunctionModule(version, size, r, c) ? dark : (dark !== from(r, c)) !== to(r, c),
    ),
  );
  const { first, second } = formatCells(size);
  for (const cells of [first, second]) {
    cells.forEach(([r, c], i) => {
      out[r]![c] = ((formatBits(mask) >>> i) & 1) === 1;
    });
  }
  return out;
}

/**
 * Reads a symbol back with code written for this test: format bits, unmask, zigzag, de-interleave,
 * Reed-Solomon syndromes (all must be zero) and the byte-mode payload. Not an independent decoder.
 */
function readBack(version: number, modules: boolean[][]): string {
  const size = modules.length;
  const { first, second } = readFormat(modules);
  expect(second).toBe(first);
  const flip = MASKS[maskOf(modules)]!;

  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (isFunctionModule(version, size, row, col)) continue;
        bits.push((modules[row]![col] ? 1 : 0) ^ (flip(row, col) ? 1 : 0));
      }
    }
  }
  const [ec, ...groups] = BLOCKS_M[version - 1]!;
  const lengths = groups.flatMap(([count, length]) => Array<number>(count).fill(length));
  const total = lengths.reduce((sum, n) => sum + n + ec, 0);
  expect(bits.length - total * 8).toBe([0, 7, 7, 7, 7, 7, 0, 0, 0, 0][version - 1]);
  const codewords = Array.from({ length: total }, (_, i) =>
    bits.slice(i * 8, i * 8 + 8).reduce((byte, bit) => (byte << 1) | bit, 0),
  );

  const blocks = lengths.map(() => [] as number[]);
  let k = 0;
  for (let i = 0; i < Math.max(...lengths); i++) {
    lengths.forEach((length, b) => {
      if (i < length) blocks[b]!.push(codewords[k++]!);
    });
  }
  const data = blocks.flatMap((block) => [...block]);
  for (let i = 0; i < ec; i++) for (const block of blocks) block.push(codewords[k++]!);
  for (const block of blocks) {
    let alpha = 1;
    for (let j = 0; j < ec; j++) {
      const syndrome = block.reduce((s, byte) => gfMul(s, alpha) ^ byte, 0);
      expect(syndrome).toBe(0);
      alpha = gfMul(alpha, 2);
    }
  }

  const stream = data.flatMap((byte) => Array.from({ length: 8 }, (_, i) => (byte >> (7 - i)) & 1));
  let pos = 0;
  const take = (n: number) => {
    let value = 0;
    for (let i = 0; i < n; i++) value = (value << 1) | stream[pos++]!;
    return value;
  };
  expect(take(4)).toBe(0b0100);
  const count = take(version < 10 ? 8 : 16);
  return new TextDecoder().decode(Uint8Array.from({ length: count }, () => take(8)));
}

describe("Reed-Solomon", () => {
  it("matches the published HELLO WORLD 1-M error correction codewords", () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(reedSolomonEncode(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });
});

describe("format and version information", () => {
  it("gives the spec's level M format bits for masks 0 to 7", () => {
    const table = [
      "101010000010010",
      "101000100100101",
      "101111001111100",
      "101101101001011",
      "100010111111001",
      "100000011001110",
      "100111110010111",
      "100101010100000",
    ];
    expect(table.map((_, mask) => formatBits(mask).toString(2).padStart(15, "0"))).toEqual(table);
  });

  it("gives version 7's information bits", () => {
    expect(versionBits(7).toString(2).padStart(18, "0")).toBe("000111110010010100");
  });
});

describe("version selection", () => {
  it("holds the standard's byte capacities at level M", () => {
    expect(CAPACITY_M.map((_, i) => byteCapacity(i + 1))).toEqual(CAPACITY_M);
  });

  it.each(CAPACITY_M.map((capacity, i) => [i + 1, capacity] as const))(
    "fits %i bytes' edge: version %i at capacity, the next one past it",
    (version, capacity) => {
      const full = encodeQr("a".repeat(capacity));
      expect(full.version).toBe(version);
      expect(full.size).toBe(17 + 4 * version);
      if (version < 10) expect(encodeQr("a".repeat(capacity + 1)).version).toBe(version + 1);
    },
  );

  it("counts UTF-8 bytes, not characters", () => {
    expect(encodeQr("é".repeat(7)).version).toBe(1);
    expect(encodeQr("é".repeat(8)).version).toBe(2);
  });

  it("throws a typed error over 213 bytes", () => {
    expect(() => encodeQr("a".repeat(214))).toThrow(QrCapacityError);
    try {
      encodeQr("é".repeat(107));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(QrCapacityError);
      expect(error).toMatchObject({
        code: "qr_capacity_exceeded",
        byteLength: 214,
        maxBytes: 213,
      });
    }
  });
});

describe("symbol structure", () => {
  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"].map(
    (row) => [...row].map((bit) => bit === "1"),
  );

  it.each([1, 2, 6, 7, 10])(
    "draws finders, separators, timing, alignment and the dark module in version %i",
    (version) => {
      const { size, modules } = encodeQr("x".repeat(CAPACITY_M[version - 1]!));
      for (const [top, left] of [
        [0, 0],
        [0, size - 7],
        [size - 7, 0],
      ] as const) {
        for (let r = 0; r < 7; r++) {
          expect(modules[top + r]!.slice(left, left + 7)).toEqual(finder[r]);
        }
      }
      for (let i = 0; i < 8; i++) {
        expect(modules[7]![i]).toBe(false);
        expect(modules[i]![7]).toBe(false);
        expect(modules[7]![size - 1 - i]).toBe(false);
        expect(modules[size - 8]![i]).toBe(false);
      }
      for (let i = 8; i < size - 8; i++) {
        expect(modules[6]![i]).toBe(i % 2 === 0);
        expect(modules[i]![6]).toBe(i % 2 === 0);
      }
      expect(modules[size - 8]![8]).toBe(true);
      if (version >= 2) {
        const c = size - 7;
        expect(modules[c]![c]).toBe(true);
        for (let d = -1; d <= 1; d++) expect(modules[c - 1]![c + d]).toBe(false);
        expect(modules[c - 2]![c - 2]).toBe(true);
      }
    },
  );

  it("places both copies of the version information from version 7", () => {
    const { size, modules } = encodeQr("x".repeat(CAPACITY_M[6]!));
    let topRight = 0;
    let bottomLeft = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      topRight |= (modules[b]![a] ? 1 : 0) << i;
      bottomLeft |= (modules[a]![b] ? 1 : 0) << i;
    }
    expect(topRight).toBe(versionBits(7));
    expect(bottomLeft).toBe(versionBits(7));
  });

  it.each(["https://reviews.example.com/v1/pk_test/qr/store", "x".repeat(150)])(
    "picks the mask with the lowest penalty for %s",
    (text) => {
      const { version, modules } = encodeQr(text);
      const chosen = maskPenalty(modules);
      for (let mask = 0; mask < 8; mask++) {
        const other = remask(version, modules, mask);
        expect(maskOf(other)).toBe(mask);
        expect(readBack(version, other)).toBe(text);
        expect(maskPenalty(other)).toBeGreaterThanOrEqual(chosen);
      }
    },
  );
});

describe("read back", () => {
  const urls = Array.from({ length: 24 }, (_, i) => {
    const product = `p-${i}-${"x".repeat(i * 8)}`;
    const url = `https://reviews.archwayai.com/v1/pk_${"k".repeat(i % 5)}/qr/${product}?utm_source=qr&utm_medium=packaging`;
    return url.slice(0, 14 + i * 8);
  });

  it("round-trips 24 URLs that span versions 1 to 10", () => {
    const versions = new Set<number>();
    for (const url of [...urls, "https://ü.example/ß", "a".repeat(213)]) {
      const { version, modules } = encodeQr(url);
      versions.add(version);
      expect(readBack(version, modules)).toBe(url);
    }
    expect([...versions].toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

describe("renderQrSvg", () => {
  const text = "https://reviews.example.com/v1/pk_abc/qr/store?utm_source=qr&utm_medium=packaging";

  it("is deterministic", () => {
    expect(renderQrSvg(text)).toBe(renderQrSvg(text));
    expect(encodeQr(text)).toEqual(encodeQr(text));
  });

  it("draws one path of merged runs over one background rect, with a quiet zone", () => {
    const svg = renderQrSvg(text, { moduleSize: 4, margin: 4 });
    const { size, modules } = encodeQr(text);
    const extent = size + 8;
    expect(svg).toContain(`viewBox="0 0 ${extent} ${extent}"`);
    expect(svg).toContain(`width="${extent * 4}"`);
    expect(svg.match(/<path/g)).toHaveLength(1);
    expect(svg.match(/<rect/g)).toHaveLength(1);
    const runs = modules
      .map(
        (row) =>
          row
            .map((dark) => (dark ? "1" : "0"))
            .join("")
            .match(/1+/g)?.length ?? 0,
      )
      .reduce((a, b) => a + b, 0);
    expect(svg.match(/M\d+,\d+h\d+v1H\d+z/g)).toHaveLength(runs);
    expect(svg).toMatch(/d="M\d+,4h/); // the first row sits inside the 4-module quiet zone
  });

  it("escapes the title and validates colors", () => {
    const svg = renderQrSvg("x", { title: `</title><script>alert("1")</script>&'` });
    expect(svg).toContain(
      "<title>&#60;/title&#62;&#60;script&#62;alert(&#34;1&#34;)&#60;/script&#62;&#38;&#39;</title>",
    );
    expect(svg).not.toContain("<script");
    expect(renderQrSvg("x", { foreground: "#112233", background: "#fafafa" })).toContain(
      'fill="#112233"',
    );
    for (const bad of ["red", "#fff", '#000000" onload="x', "#12345G"]) {
      expect(() => renderQrSvg("x", { foreground: bad })).toThrow(TypeError);
      expect(() => renderQrSvg("x", { background: bad })).toThrow(TypeError);
    }
    expect(() => renderQrSvg("x", { moduleSize: 0 })).toThrow(RangeError);
    expect(() => renderQrSvg("x", { margin: 1.5 })).toThrow(RangeError);
  });
});

describe("QR links", () => {
  it("builds the short link with the packaging UTM parameters", () => {
    expect(qrTargetUrl("https://r.example.com/", "pk_1", { kind: "store" })).toBe(
      "https://r.example.com/v1/pk_1/qr/store?utm_source=qr&utm_medium=packaging",
    );
    expect(
      qrTargetUrl("https://r.example.com", "pk_1", { kind: "product", productId: "a/b" }),
    ).toBe("https://r.example.com/v1/pk_1/qr/a%2Fb?utm_source=qr&utm_medium=packaging");
  });

  it("names files after a cleaned product ID", () => {
    expect(qrFilename({ kind: "store" })).toBe("archway-reviews-qr-store.svg");
    expect(qrFilename({ kind: "product", productId: "gid://shopify/Product/42" })).toBe(
      "archway-reviews-qr-gid-shopify-Product-42.svg",
    );
    expect(qrFilename({ kind: "product", productId: "..." })).toBe(
      "archway-reviews-qr-product.svg",
    );
  });

  it("lands on https storefronts only and keeps the redirect on that origin", () => {
    const shop = { storefrontBaseUrl: null, shopDomain: "Shop.example.com" };
    expect(storefrontRoot(shop)?.href).toBe("https://shop.example.com/");
    expect(
      storefrontRoot({ storefrontBaseUrl: "https://www.shop.example/en/?q=1#x", shopDomain: null })
        ?.href,
    ).toBe("https://www.shop.example/en/");
    for (const storefrontBaseUrl of ["http://shop.example", "https://u:p@shop.example", "nope"]) {
      expect(storefrontRoot({ storefrontBaseUrl, shopDomain: "shop.example.com" })).toBeNull();
    }
    expect(storefrontRoot({ storefrontBaseUrl: null, shopDomain: "evil.example/x" })).toBeNull();
    expect(storefrontRoot({ storefrontBaseUrl: null, shopDomain: null })).toBeNull();

    const root = storefrontRoot(shop)!;
    const params = new URLSearchParams(
      "utm_source=qr&utm_medium=packaging&next=https://evil.example&utm_campaign=//evil.example",
    );
    const href = qrRedirectUrl(root, params);
    expect(href).toBe(
      "https://shop.example.com/?utm_source=qr&utm_medium=packaging#archway-reviews",
    );
  });

  it("refuses dot segments however they are escaped", () => {
    for (const path of [
      "/products/../../admin",
      "/products/./x",
      "/..",
      "/products/%2e%2e/admin",
      "/products/%2E%2E/admin",
      "/products/%2e/x",
      "/products/.%2e/x",
      "/products/%zz",
    ]) {
      expect(isStorefrontPath(path), path).toBe(false);
    }
    for (const path of ["/", "/products/mug", "/products/a.b", "/products/..x", "/a%41b"]) {
      expect(isStorefrontPath(path), path).toBe(true);
    }
  });

  it("keeps a landing page under a storefront subpath", () => {
    const root = storefrontRoot({
      storefrontBaseUrl: "https://brand.example.com/shop",
      shopDomain: null,
    })!;
    const href = qrRedirectUrl(root, new URLSearchParams("p=/products/x"));
    expect(href).toBe("https://brand.example.com/shop/products/x#archway-reviews");
    expect(
      qrRedirectUrl(root, new URLSearchParams("p=/")).startsWith("https://brand.example.com/shop/"),
    ).toBe(true);
  });
});
