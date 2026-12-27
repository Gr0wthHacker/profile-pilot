/**
 * Google's media rules for a profile photo: JPG or PNG, 10 KB to 5 MB, at least 250 px on each side.
 * We read dimensions from the file header so no image library is needed.
 */
export type ImageInfo = { type: "image/jpeg" | "image/png"; width: number; height: number; bytes: number };

export function sniffImage(buf: Buffer): ImageInfo | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return { type: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off++;
        continue;
      }
      const marker = buf[off + 1]!;
      if (marker === 0xff) {
        off++; // padding before a marker
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = buf.readUInt16BE(off + 2);
      // SOF markers carry the frame size (skip DHT c4, JPG c8, DAC cc)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { type: "image/jpeg", height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7), bytes: buf.length };
      }
      off += 2 + len;
    }
  }
  return null;
}

export const PHOTO_LIMITS = { minBytes: 10 * 1024, maxBytes: 5 * 1024 * 1024, minSide: 250 };

/** Returns a short owner-facing reason when the photo can't go to Google, or null when it's fine. */
export function photoProblem(info: ImageInfo | null, buf?: Buffer): string | null {
  if (!info) return otherImageKind(buf) ?? "Google only takes JPG or PNG photos.";
  if (info.bytes < PHOTO_LIMITS.minBytes) return "That photo is too small for Google. Try sending it at full size.";
  if (info.bytes > PHOTO_LIMITS.maxBytes) return "That photo is over Google's 5 MB limit. Try a smaller one.";
  if (info.width < PHOTO_LIMITS.minSide || info.height < PHOTO_LIMITS.minSide) return "That photo is too small for Google (it needs at least 250 pixels a side).";
  return null;
}

/** Say what they sent and what to do about it. A screenshot of a photo is always a JPG or PNG. */
function otherImageKind(buf: Buffer | undefined): string | null {
  if (!buf || buf.length < 12) return null;
  const tag = buf.toString("latin1", 0, 12);
  const fix = "Take a screenshot of it and text me that instead.";
  if (tag.slice(4, 8) === "ftyp") {
    return /^(?:hei|hev|mif|msf|avi)/.test(tag.slice(8, 11)) ? `That photo is in the iPhone HEIC format, and Google only takes JPG or PNG. ${fix}` : "That looks like a video. Google posts need a photo.";
  }
  if (tag.startsWith("GIF8")) return `That's a GIF, and Google only takes JPG or PNG. ${fix}`;
  if (tag.startsWith("RIFF") && tag.slice(8) === "WEBP") return `That photo is in WebP format, and Google only takes JPG or PNG. ${fix}`;
  return null;
}

/**
 * Remove everything a camera or phone tucks into a photo besides the picture: GPS position, time,
 * device, serial numbers, captions, embedded previews and any video appended after the image. A job
 * photo is taken at a customer's home, so its location must never be stored or published.
 * Kept: the picture itself, its colour profile, and which way up it is (without that, a phone photo
 * would show sideways). The picture is copied byte for byte, never re-encoded.
 */
export function stripMetadata(buf: Buffer, type: ImageInfo["type"]): Buffer {
  return type === "image/png" ? stripPng(buf) : stripJpeg(buf);
}

/**
 * Collects the stretches of a file to keep, straight into one buffer. A list of pieces would do for a real photo,
 * but a file made to have millions of them would take hundreds of megabytes and stop the worker.
 */
function keeper(buf: Buffer) {
  const out = Buffer.allocUnsafe(buf.length);
  let size = 0;
  let from = 0;
  let to = 0;
  const flush = () => {
    size += buf.copy(out, size, from, to);
  };
  return {
    add(a: number, b: number) {
      if (a !== to) {
        flush();
        from = a;
      }
      to = b;
    },
    done(): Buffer {
      flush();
      return out.subarray(0, size);
    },
  };
}

function stripJpeg(buf: Buffer): Buffer {
  const kept = keeper(buf);
  kept.add(0, 2);
  let orientation = 1;
  let off = 2;
  while (off < buf.length) {
    if (buf[off] !== 0xff) {
      // Picture data (or padding): copy through to the next marker.
      const next = buf.indexOf(0xff, off);
      const end = next < 0 ? buf.length : next;
      kept.add(off, end);
      off = end;
      continue;
    }
    const marker = buf[off + 1];
    if (marker === undefined) break;
    if (marker === 0xff) {
      kept.add(off, off + 1); // padding before a marker
      off++;
      continue;
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      kept.add(off, off + 2); // a literal ff inside picture data, or a restart marker: no length follows
      off += 2;
      continue;
    }
    if (marker === 0xd9) {
      kept.add(off, off + 2);
      break; // end of the picture: anything after it (a motion photo's video, a second image) is dropped
    }
    if (off + 4 > buf.length) break;
    const end = off + 2 + buf.readUInt16BE(off + 2);
    if (end < off + 4 || end > buf.length) break;
    const seg = buf.subarray(off, end);
    if (marker === 0xe1) orientation = exifOrientation(seg) ?? orientation;
    if (keepSegment(marker, seg)) kept.add(off, end);
    off = end;
  }
  const out = kept.done();
  return orientation === 1 ? out : Buffer.concat([out.subarray(0, 2), orientationSegment(orientation), out.subarray(2)]);
}

/** Everything that isn't an application or comment segment draws the picture. Of those, only three affect how it looks. */
function keepSegment(marker: number, seg: Buffer): boolean {
  if (marker === 0xfe) return false;
  if (marker < 0xe0 || marker > 0xef) return true;
  const name = seg.toString("latin1", 4, 16);
  return (marker === 0xe0 && name.startsWith("JFIF\0")) || (marker === 0xe2 && name.startsWith("ICC_PROFILE\0")) || (marker === 0xee && name.startsWith("Adobe"));
}

function exifOrientation(seg: Buffer): number | null {
  if (seg.toString("latin1", 4, 10) !== "Exif\0\0") return null;
  const t = seg.subarray(10);
  if (t.length < 14) return null;
  const le = t.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const ifd = le ? t.readUInt32LE(4) : t.readUInt32BE(4);
  if (ifd + 2 > t.length) return null;
  const n = u16(ifd);
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    if (e + 12 > t.length) return null;
    if (u16(e) === 0x0112) {
      const v = u16(e + 8);
      return v >= 1 && v <= 8 ? v : null;
    }
  }
  return null;
}

/** The smallest Exif block there is: one field, the orientation. */
function orientationSegment(o: number): Buffer {
  return Buffer.from([0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);
}

const PNG_DROP = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function stripPng(buf: Buffer): Buffer {
  const kept = keeper(buf);
  kept.add(0, 8);
  let off = 8;
  while (off + 12 <= buf.length) {
    const type = buf.toString("latin1", off + 4, off + 8);
    const end = off + 12 + buf.readUInt32BE(off);
    // Not a readable PNG from here on. What follows can't be checked for hidden data, so it isn't kept.
    if (!/^[A-Za-z]{4}$/.test(type) || end > buf.length) break;
    if (!PNG_DROP.has(type)) kept.add(off, end);
    off = end;
    if (type === "IEND") break;
  }
  return kept.done();
}
