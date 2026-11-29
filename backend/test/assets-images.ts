import { crc32, deflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";

// Synthetic, structurally valid images (no real files, no real people). Enough structure for the container
// checks of src/modules/assets/image.ts; they are not meant to be pretty.
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
};
/** A valid PNG; `padBytes` of incompressible data in an ancillary chunk makes it as large as a test needs. */
export function makePng(width = 8, height = 8, padBytes = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows = Buffer.concat(Array.from({ length: Math.min(height, 64) }, () => Buffer.concat([Buffer.from([0]), randomBytes(Math.min(width, 64) * 3)])));
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (padBytes > 0) parts.push(chunk("tEXt", Buffer.concat([Buffer.from("pad\0"), randomBytes(padBytes)])));
  parts.push(chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
export function makeJpeg(width = 16, height = 16): Buffer {
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.set([0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46]), sof, Buffer.from([0xff, 0xda, 0x00, 0x02]), randomBytes(32), Buffer.from([0xff, 0xd9])]);
}
export function makeWebp(width = 10, height = 10): Buffer {
  const vp8l = Buffer.alloc(5 + 8);
  vp8l[0] = 0x2f;
  vp8l.writeUInt32LE(((width - 1) | ((height - 1) << 14)) >>> 0, 1);
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), Buffer.from("VP8L", "latin1"), Buffer.from([vp8l.length, 0, 0, 0]), vp8l]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "latin1");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
export const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

