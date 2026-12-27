import { describe, expect, it } from "vitest";
import { sniffImage, stripMetadata } from "../src/lib/image.js";
import { fakeJpeg } from "./helpers.js";

const MB = 1024 * 1024;
/** `pattern` over and over, after a start-of-image marker. */
function jpegOf(pattern: number[], bytes: number): Buffer {
  const b = Buffer.alloc(bytes, Buffer.from(pattern));
  b[0] = 0xff;
  b[1] = 0xd8;
  return b;
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
};

describe("photos made to break the parser", () => {
  it.each([
    ["literal ff bytes", [0xff, 0x00]],
    ["restart markers", [0xff, 0xd0]],
    ["padding", [0xff, 0xff, 0x00]],
    ["empty segments, every other one dropped", [0xff, 0xe1, 0, 2, 0xff, 0xdb, 0, 2]],
  ])("an 8 MB file of nothing but %s takes no more memory than the photo it claims to be", (_name, pattern) => {
    const file = jpegOf(pattern, 8 * MB);
    const before = process.memoryUsage().heapUsed;
    const out = stripMetadata(file, "image/jpeg");
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(150 * MB);
    expect(out.length).toBeGreaterThan(MB);
  });

  it("an ordinary photo comes out byte for byte, with only its hidden data gone", () => {
    const plain = fakeJpeg(1200, 900);
    expect(stripMetadata(plain, "image/jpeg").equals(plain)).toBe(true);
    const secret = Buffer.from("GPS 30.2672 -97.7431");
    const note = Buffer.concat([Buffer.from([0xff, 0xfe, 0, secret.length + 2]), secret]);
    const tagged = Buffer.concat([plain.subarray(0, 20), note, plain.subarray(20)]);
    expect(stripMetadata(tagged, "image/jpeg").equals(plain)).toBe(true);
  });

  it("a PNG that stops making sense part way isn't passed on with its hidden data", () => {
    const size = Buffer.alloc(13);
    size.writeUInt32BE(800, 0);
    size.writeUInt32BE(600, 4);
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), chunk("IDAT", Buffer.alloc(500, 7)), chunk("b1d!", Buffer.alloc(4)), chunk("eXIf", Buffer.from("GPS 30.2672 -97.7431")), chunk("IEND", Buffer.alloc(0))]);
    expect(sniffImage(png)).toMatchObject({ width: 800, height: 600 });
    expect(stripMetadata(png, "image/png").toString("latin1")).not.toContain("30.2672");
  });

  it("cut short or scrambled anywhere, a photo is read or refused, never a crash", () => {
    const base = fakeJpeg(600, 600, 400);
    for (let cut = 0; cut < base.length; cut++) {
      const b = Buffer.from(base.subarray(0, cut));
      for (const v of [0x00, 0xff]) {
        if (cut > 4) b[(cut * 7) % cut] = v;
        const seen = sniffImage(b);
        if (seen) expect(stripMetadata(b, seen.type).length).toBeLessThanOrEqual(b.length + 40);
      }
    }
  });
});
