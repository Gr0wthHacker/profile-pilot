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
export function photoProblem(info: ImageInfo | null): string | null {
  if (!info) return "Google only takes JPG or PNG photos.";
  if (info.bytes < PHOTO_LIMITS.minBytes) return "That photo is too small for Google. Try sending it at full size.";
  if (info.bytes > PHOTO_LIMITS.maxBytes) return "That photo is over Google's 5 MB limit. Try a smaller one.";
  if (info.width < PHOTO_LIMITS.minSide || info.height < PHOTO_LIMITS.minSide) return "That photo is too small for Google (it needs at least 250 pixels a side).";
  return null;
}
