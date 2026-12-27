import { describe, expect, it } from "vitest";
import { photoProblem, sniffImage, stripMetadata } from "../src/lib/image.js";

/** A real 16x16 JPEG made with Pillow: Exif with make, model, orientation 6 and a GPS position (30°16'N 97°44'W). */
const WITH_GPS = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/4QC8RXhpZgAATU0AKgAAAAgABAEPAAIAAAAGAAAAPgEQAAIAAAAKAAAARAESAAMAAAABAAYAAIglAAQAAAABAAAATgAAAABBcHBsZQBpUGhvbmUgMTcAAAQAAQACAAAAAk4AAAAAAgAFAAAAAwAAAIQAAwACAAAAAlcAAAAABAAFAAAAAwAAAJwAAAAAAAAAHgAAAAEAAAAQAAAAAQAAAAIAAAABAAAAYQAAAAEAAAAsAAAAAQAAACMAAAAB/9sAQwAbEhQXFBEbFxYXHhwbIChCKyglJShROj0wQmBVZWRfVV1baniZgWpxkHNbXYW1hpCeo6utq2eAvMm6pseZqKuk/9sAQwEcHh4oIyhOKytOpG5dbqSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSk/8AAEQgAEAAQAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/aAAwDAQACEQMRAD8ArUUUVian/9k=", "base64");

/** Every Exif block found in a JPEG, as latin1 text. */
const exif = (b: Buffer) => b.toString("latin1").split("Exif\0\0").slice(1);

describe("hidden data is taken out of photos", () => {
  it("removes the GPS position, make and model, and keeps which way up the photo is", () => {
    expect(WITH_GPS.toString("latin1")).toContain("Apple");
    const out = stripMetadata(WITH_GPS, "image/jpeg");
    expect(out.toString("latin1")).not.toContain("Apple");
    const blocks = exif(out);
    expect(blocks).toHaveLength(1);
    // One entry in the directory: tag 0x0112 (orientation), value 6. No pointer to a GPS block (0x8825).
    const tiff = Buffer.from(blocks[0]!.slice(0, 26), "latin1");
    expect(tiff.readUInt16BE(8)).toBe(1);
    expect(tiff.readUInt16BE(10)).toBe(0x0112);
    expect(tiff.readUInt16BE(18)).toBe(6);
    expect(sniffImage(out)).toMatchObject({ type: "image/jpeg", width: 16, height: 16 });
    // The picture data itself is untouched: everything from the first scan on is the same.
    const scan = Buffer.from([0xff, 0xda]);
    expect(out.subarray(out.indexOf(scan))).toEqual(WITH_GPS.subarray(WITH_GPS.indexOf(scan)));
  });

  it("drops comments, XMP, other maker blocks and anything after the end of the picture", () => {
    const seg = (marker: number, body: string) => {
      const b = Buffer.from(body, "latin1");
      return Buffer.concat([Buffer.from([0xff, marker, (b.length + 2) >> 8, (b.length + 2) & 0xff]), b]);
    };
    const dirty = Buffer.concat([WITH_GPS.subarray(0, 2), seg(0xe1, "http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude='30,16N'/>"), seg(0xed, "Photoshop 3.0\0Austin"), seg(0xfe, "at 12 Oak St"), seg(0xe2, "MPF\0second"), WITH_GPS.subarray(2), Buffer.from("ftypmp42 +30.26-097.74/")]);
    const out = stripMetadata(dirty, "image/jpeg").toString("latin1");
    for (const s of ["GPS", "Austin", "Oak", "MPF", "097.74"]) expect(out).not.toContain(s);
  });

  it("drops text and Exif chunks from a PNG", () => {
    const chunk = (type: string, body: string) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(body.length);
      return Buffer.concat([len, Buffer.from(type + body, "latin1"), Buffer.alloc(4)]);
    };
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", "\0\0\x01\0\0\0\x01\0\x08\x02\0\0\0"), chunk("tEXt", "Location\x0030.26"), chunk("eXIf", "MM gps"), chunk("IDAT", "pixels"), chunk("IEND", ""), Buffer.from("tail 97.74")]);
    const out = stripMetadata(png, "image/png").toString("latin1");
    expect(out).toContain("pixels");
    for (const s of ["30.26", "gps", "97.74"]) expect(out).not.toContain(s);
  });

  it("says what kind of picture was sent when Google won't take it", () => {
    const say = (b: Buffer) => photoProblem(sniffImage(b), b);
    expect(say(Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1", "latin1"))).toContain("iPhone HEIC format");
    expect(say(Buffer.from("GIF89a..........", "latin1"))).toContain("GIF");
    expect(say(Buffer.from("RIFF1234WEBPVP8 ", "latin1"))).toContain("WebP");
    expect(say(Buffer.from("\0\0\0\x18ftypmp42\0\0\0\0isom", "latin1"))).toContain("video");
    expect(say(Buffer.from("not a picture at all"))).toBe("Google only takes JPG or PNG photos.");
  });
});
