import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { alignmentCentres, capacity, dataPath, encodeQr, errorCorrection, fixedPatterns, formatBits, MASKS, type QrMatrix, qrSvg, versionBits } from "../src/lib/qr.js";

const rows = (m: QrMatrix) => m.map((r) => r.map((d) => (d ? "1" : "0")).join("")).join("\n");
const LINK = "https://g.page/r/CRiveraPlumbing/review";
const LONG_LINK = "https://search.google.com/local/writereview?placeid=ChIJN1t_tDeuEmsRUsoyG83frY4";

// ---------- A small decoder, written the other way round from the encoder ----------

/** Level M layout from the standard's block table: [error correction bytes, [[blocks, data bytes], ...]]. */
const LAYOUT: Record<number, [number, Array<[number, number]>]> = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [22, [[2, 38], [2, 39]]],
  10: [26, [[4, 43], [1, 44]]],
  14: [24, [[4, 40], [5, 41]]],
};

const EXP: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP.push(x);
  x = x << 1 > 255 ? (x << 1) ^ 0x11d : x << 1;
}
const times = (a: number, b: number) => (a && b ? EXP[(EXP.indexOf(a) + EXP.indexOf(b)) % 255]! : 0);
/** A block is intact when its polynomial is zero at the first `ec` powers of 2. */
const intact = (block: number[], ec: number) => Array.from({ length: ec }, (_, i) => block.reduce((acc, b) => times(acc, EXP[i]!) ^ b, 0)).every((s) => s === 0);

function decode(m: QrMatrix): string {
  const size = m.length;
  const version = (size - 17) / 4;
  // Format information, read from both copies.
  const at = (x: number, y: number) => (m[y]![x] ? 1 : 0);
  const one = [at(8, 0), at(8, 1), at(8, 2), at(8, 3), at(8, 4), at(8, 5), at(8, 7), at(8, 8), at(7, 8), at(5, 8), at(4, 8), at(3, 8), at(2, 8), at(1, 8), at(0, 8)];
  const two = [...Array.from({ length: 8 }, (_, i) => at(size - 1 - i, 8)), ...Array.from({ length: 7 }, (_, i) => at(8, size - 7 + i))];
  expect(one).toEqual(two);
  const format = one.reduce((acc, b, i) => acc | (b << i), 0) ^ 0b101010000010010;
  expect(format >> 13).toBe(0b00); // level M
  const mask = (format >> 10) & 7;

  const bits = dataPath(fixedPatterns(version).fixed).map(([x, y]) => (m[y]![x]! !== MASKS[mask]!(x, y) ? 1 : 0));
  const words: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  const [ec, groups] = LAYOUT[version]!;
  const lens = groups.flatMap(([n, len]) => new Array<number>(n).fill(len));
  expect(words.length).toBe(lens.reduce((a, b) => a + b, 0) + ec * lens.length);
  const blocks = lens.map(() => [] as number[]);
  let k = 0;
  for (let i = 0; i < Math.max(...lens); i++) lens.forEach((len, b) => i < len && blocks[b]!.push(words[k++]!));
  const data = blocks.map((b) => [...b]);
  for (let i = 0; i < ec; i++) blocks.forEach((b) => b.push(words[k++]!));
  for (const b of blocks) expect(intact(b, ec)).toBe(true);

  const stream = data.flat().map((b) => b.toString(2).padStart(8, "0")).join("");
  expect(stream.slice(0, 4)).toBe("0100");
  const lengthBits = version < 10 ? 8 : 16;
  const n = parseInt(stream.slice(4, 4 + lengthBits), 2);
  const bytes = Array.from({ length: n }, (_, i) => parseInt(stream.slice(4 + lengthBits + i * 8, 12 + lengthBits + i * 8), 2));
  return Buffer.from(bytes).toString("utf8");
}

describe("QR encoder", () => {
  it("matches the standard's published values", () => {
    // ISO/IEC 18004's worked example: 01234567 as a 1-M symbol.
    const data = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    expect(errorCorrection(data, 10)).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
    expect(formatBits(0)).toBe(0b101010000010010);
    expect(formatBits(5)).toBe(0b100000011001110);
    expect(versionBits(7)).toBe(0b000111110010010100);
    expect(versionBits(40)).toBe(0b101000110001101001);
    // Byte capacities at level M, from the standard's table.
    expect([1, 2, 3, 4, 5, 6, 7, 9, 10, 20, 27, 40].map(capacity)).toEqual([14, 26, 42, 62, 84, 106, 122, 180, 213, 666, 1125, 2331]);
    expect(alignmentCentres(7)).toEqual([6, 22, 38]);
    expect(alignmentCentres(32)).toEqual([6, 34, 60, 86, 112, 138]);
    expect(alignmentCentres(40)).toEqual([6, 30, 58, 86, 114, 142, 170]);
  });

  it("draws the same modules as an independent encoder, for every mask", () => {
    // Made with qrcode-terminal's encoder (the one npm ships), level M, one mask at a time.
    const reference: Array<[string, string[]]> = [
      [LINK, ["09260f2d1deffc02", "ae49ff87e94028ea", "2c9283c7f21093a1", "d679047a7acd55b1", "8794220690862e76", "5546c426ffa8eaec", "849b8bc554879aaa", "3045b66829973a18"]],
      [LONG_LINK, ["aeb2352611d01aa9", "cb13bbf8f7fda81d", "f04aba36c7d2d291", "414fafed9a5f8973", "e544acaaff3796cc", "40a379db6e02afa6", "637d43094762b9ad", "8133fad1fb141b46"]],
      ["a".repeat(300), ["30325af82cf01634", "48dd11bfa68b09ee", "8bb955299d6a29bb", "bda9ef4ec2ba069c", "7de5e206ab593e73", "49024696067a938a", "8883874e546dbbe0", "6858491b3565ef2d"]],
      ["b".repeat(1200), ["258c65c98d2e55aa", "5c58649a4f8424fa", "bf70a8ebe8f13260", "66ffb3ec26446438", "ae7526decfc792b1", "6328793424d3472d", "18c2cc98835a46d9", "cd60b84d2c496da4"]],
    ];
    for (const [text, hashes] of reference) hashes.forEach((h, k) => expect(createHash("sha256").update(rows(encodeQr(text, k))).digest("hex").slice(0, 16), `${text.slice(0, 20)} mask ${k}`).toBe(h));
    expect(rows(encodeQr("PROFILE PILOT", 2)).replace(/1/g, "#").replace(/0/g, ".").split("\n").slice(7, 14)).toEqual(["........#.#..........", "#.#####....#..#####..", "###.##.##...#..##.##.", "#.##.##.#.#.#..#...#.", "..##.#.####.##...##..", "#...###.##.###....#..", "........#..##..#.#.#."]);
  });

  it("decodes back to the same text, at every size a review link could need", () => {
    for (const text of [LINK, LONG_LINK, "A", "x".repeat(14), "x".repeat(15), "é✓ naïve", ...[26, 42, 62, 84, 85, 106, 122, 150, 213, 360].map((n) => LINK.padEnd(n, "z9-_").slice(0, n))]) {
      expect(decode(encodeQr(text)), text).toBe(text);
    }
  });

  it("a damaged symbol fails the decoder, so the round trip above means something", () => {
    const m = encodeQr(LINK, 0);
    m[20]![20] = !m[20]![20];
    m[12]![24] = !m[12]![24];
    expect(() => decode(m)).toThrow();
  });

  it("refuses text that can't fit, and draws an SVG with a quiet zone, black on white", () => {
    expect(() => encodeQr("x".repeat(2332))).toThrow("Too long");
    const svg = qrSvg(LINK, 'Reviews for "A & B" <Plumbing>');
    const size = encodeQr(LINK).length + 8;
    expect(svg).toContain(`viewBox="0 0 ${size} ${size}"`);
    expect(svg).toContain('aria-label="Reviews for &#34;A &#38; B&#34; &#60;Plumbing&#62;"');
    expect(svg).toContain(`fill="#fff" d="M0 0h${size}v${size}H0z"`);
    // Redraw the path and compare: what's printed is what was encoded.
    const drawn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    for (const [, x, y, w] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) for (let i = 0; i < Number(w); i++) drawn[Number(y)]![Number(x) + i] = true;
    expect(drawn.slice(4, -4).map((r) => r.slice(4, -4))).toEqual(encodeQr(LINK));
    expect(drawn.slice(0, 4).flat().some(Boolean)).toBe(false);
  });
});
