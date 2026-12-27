/**
 * A small QR code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to 40.
 * Written here because it is the only thing we'd need a package for. Checked in test/owner-tools-qr.test.ts
 * against published vectors, an independent encoder's output, and by decoding what it draws.
 */

/** Level M: error correction bytes per block, and number of blocks, by version (index 0 unused). */
const EC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49];

/** True is a dark module. Rows of columns, without the quiet zone. */
export type QrMatrix = boolean[][];

// ---------- Reed-Solomon over GF(256), polynomial x^8 + x^4 + x^3 + x^2 + 1 ----------

function mul(a: number, b: number): number {
  let r = 0;
  for (let i = 7; i >= 0; i--) {
    r = (r << 1) ^ ((r >>> 7) * 0x11d);
    r ^= ((b >>> i) & 1) * a;
  }
  return r;
}

function generator(degree: number): number[] {
  const g = [...new Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) g[j] = mul(g[j]!, root) ^ (g[j + 1] ?? 0);
    root = mul(root, 2);
  }
  return g;
}

export function errorCorrection(data: number[], degree: number): number[] {
  const g = generator(degree);
  const rem = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i]! ^= mul(g[i]!, factor);
  }
  return rem;
}

// ---------- Sizes ----------

export function alignmentCentres(version: number): number[] {
  if (version === 1) return [];
  const n = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let pos = version * 4 + 10; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

/** Data and error correction bytes that fit in a version, after the fixed patterns are taken out. */
function totalBytes(version: number): number {
  let bits = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const n = Math.floor(version / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (version >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

const dataBytes = (version: number) => totalBytes(version) - EC_PER_BLOCK[version]! * BLOCKS[version]!;
const lengthBits = (version: number) => (version < 10 ? 8 : 16);
/** Longest text, in bytes, a version holds. */
export const capacity = (version: number) => Math.floor((dataBytes(version) * 8 - 4 - lengthBits(version)) / 8);

// ---------- Text to codewords ----------

function codewords(bytes: Buffer, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(bytes.length, lengthBits(version));
  for (const b of bytes) put(b, 8);
  const room = dataBytes(version) * 8;
  put(0, Math.min(4, room - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < room; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));

  // Split into blocks (the first ones may be a byte shorter), add error correction, then interleave.
  const blocks = BLOCKS[version]!;
  const ec = EC_PER_BLOCK[version]!;
  const short = blocks - (totalBytes(version) % blocks);
  const shortLen = Math.floor(totalBytes(version) / blocks) - ec;
  const parts: Array<{ data: number[]; ec: number[] }> = [];
  for (let i = 0, at = 0; i < blocks; i++) {
    const d = data.slice(at, (at += shortLen + (i < short ? 0 : 1)));
    parts.push({ data: d, ec: errorCorrection(d, ec) });
  }
  const out: number[] = [];
  for (let i = 0; i <= shortLen; i++) for (const p of parts) if (i < p.data.length) out.push(p.data[i]!);
  for (let i = 0; i < ec; i++) for (const p of parts) out.push(p.ec[i]!);
  return out;
}

// ---------- Drawing ----------

export const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Level M is 00, then the mask, then 10 BCH bits, all XORed with the fixed pattern. */
export function formatBits(mask: number): number {
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((mask << 10) | rem) ^ 0x5412;
}

export function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

/** The fixed patterns, and which modules they take. */
export function fixedPatterns(version: number): { m: QrMatrix; fixed: QrMatrix } {
  const size = version * 4 + 17;
  const grid = () => Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const m = grid();
  const fixed = grid();
  const set = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    m[y]![x] = dark;
    fixed[y]![x] = true;
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(cx + dx, cy + dy, d !== 2 && d !== 4);
    }
  }
  const c = alignmentCentres(version);
  const last = c.length - 1;
  c.forEach((cx, i) => c.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // the finder patterns sit there
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  drawFormat(0, size, set); // reserved now, written again with the mask
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  return { m, fixed };
}

function drawFormat(mask: number, size: number, set: (x: number, y: number, dark: boolean) => void): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true);
}

/** Every module that carries data, in the order it is filled: two columns at a time, right to left, up then down. */
export function dataPath(fixed: QrMatrix): Array<[number, number]> {
  const size = fixed.length;
  const out: Array<[number, number]> = [];
  let up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // the timing column
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) if (!fixed[y]![x]) out.push([x, y]);
    }
    up = !up;
  }
  return out;
}

/** The standard's penalty score: lower scans better. */
function penalty(m: QrMatrix): number {
  const size = m.length;
  let score = 0;
  let dark = 0;
  const cols = m.map((_r, x) => m.map((row) => row[x]!));
  for (const line of [...m, ...cols]) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) score += run - 2;
        run = 1;
      }
    }
    // Looks like a finder pattern: 1011101 with four light modules on one side.
    const s = line.map((d) => (d ? "1" : "0")).join("");
    for (let i = 0; i + 11 <= size; i++) {
      const w = s.slice(i, i + 11);
      if (w === "10111010000" || w === "00001011101") score += 40;
    }
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y]![x]) dark++;
    if (x && y && m[y]![x] === m[y]![x - 1] && m[y]![x] === m[y - 1]![x] && m[y]![x] === m[y - 1]![x - 1]) score += 3;
  }
  return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
}

/** `mask` is only for tests; normally the best-scoring one is used. */
export function encodeQr(text: string, mask?: number): QrMatrix {
  const bytes = Buffer.from(text, "utf8");
  let version = 1;
  while (version <= 40 && capacity(version) < bytes.length) version++;
  if (version > 40) throw new Error("Too long for a QR code");
  const { m, fixed } = fixedPatterns(version);
  const words = codewords(bytes, version);
  const path = dataPath(fixed);
  let best: QrMatrix | null = null;
  let bestScore = Infinity;
  for (const k of mask === undefined ? MASKS.keys() : [mask]) {
    const out = m.map((row) => [...row]);
    path.forEach(([x, y], i) => {
      const bit = i < words.length * 8 && ((words[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1; // a few modules at the end stay empty
      out[y]![x] = bit !== MASKS[k]!(x, y);
    });
    drawFormat(k, out.length, (x, y, d) => (out[y]![x] = d));
    const score = penalty(out);
    if (score < bestScore) [best, bestScore] = [out, score];
  }
  return best!;
}

/** Light modules kept clear on every side; scanners need four. */
export const QUIET_ZONE = 4;

/** An SVG that fills its box: always black on white, whatever the page's colours are. */
export function qrSvg(text: string, label: string): string {
  const m = encodeQr(text);
  const size = m.length + QUIET_ZONE * 2;
  let d = "";
  m.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      const from = x;
      while (row[x + 1]) x++;
      d += `M${from + QUIET_ZONE} ${y + QUIET_ZONE}h${x - from + 1}v1h-${x - from + 1}z`;
    }
  });
  const safe = label.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" role="img" aria-label="${safe}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${d}"/></svg>`;
}
