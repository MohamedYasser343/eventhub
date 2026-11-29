import { createHash } from "node:crypto";
import { Transform } from "node:stream";

// Lecture 24: "is this really an image?" is answered from the ACTUAL BYTES with a small, bounded parser.
// The client's Content-Type header is a claim, never evidence. This is not a full decoder: it checks
// the container's signature, reads the dimensions from the header, and checks that the file ends the way
// that format ends, which rejects empty, truncated and renamed-text files. It does NOT prove the image
// is harmless (decoder bugs, polyglots): serving it with nosniff + a fixed type and never as HTML is
// the second line of defence, and re-encoding would be the third (deferred).

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
export const EXTENSION: Record<ImageType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

export const MAX_DIMENSION = 8192; // pixels per side; bounds the memory any later decoder/thumbnailer needs
const HEAD_WINDOW = 128 * 1024; // the header must be found inside the first 128 KiB (JPEG may carry big EXIF)

export type SniffFailure = "empty" | "unsupported-type" | "malformed" | "too-large-dimensions" | "truncated";
export type Sniffed = { ok: true; type: ImageType; width: number; height: number } | { ok: false; reason: SniffFailure };

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]); // length 0, "IEND", fixed CRC

function dims(type: ImageType, width: number, height: number): Sniffed {
  if (width < 1 || height < 1) return { ok: false, reason: "malformed" };
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) return { ok: false, reason: "too-large-dimensions" };
  return { ok: true, type, width, height };
}

// `head` = the first bytes (up to HEAD_WINDOW), `tail` = the last 16 bytes, `total` = the byte count.
export function sniffImage(head: Buffer, tail: Buffer, total: number): Sniffed {
  if (total === 0) return { ok: false, reason: "empty" };
  // ---- PNG: signature, then IHDR must be the first chunk (length 13), and the file must end with IEND.
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIG)) {
    if (head.length < 33 || head.readUInt32BE(8) !== 13 || head.toString("latin1", 12, 16) !== "IHDR") return { ok: false, reason: "malformed" };
    if (!tail.subarray(tail.length - 12).equals(PNG_IEND)) return { ok: false, reason: "truncated" };
    return dims("image/png", head.readUInt32BE(16), head.readUInt32BE(20));
  }
  // ---- JPEG: SOI, then walk the marker segments to the first SOFn (which carries the size); must end with EOI.
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    if (tail.length < 2 || tail[tail.length - 2] !== 0xff || tail[tail.length - 1] !== 0xd9) return { ok: false, reason: "truncated" };
    let i = 2;
    while (i + 4 <= head.length) {
      if (head[i] !== 0xff) return { ok: false, reason: "malformed" };
      const marker = head[i + 1]!;
      if (marker === 0xff) { i++; continue; } // fill byte
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      const segLen = head.readUInt16BE(i + 2);
      if (isSof) {
        if (i + 9 > head.length) return { ok: false, reason: "malformed" };
        return dims("image/jpeg", head.readUInt16BE(i + 7), head.readUInt16BE(i + 5));
      }
      if (marker === 0xda || segLen < 2) return { ok: false, reason: "malformed" }; // SOS before any SOF
      i += 2 + segLen;
    }
    return { ok: false, reason: "malformed" };
  }
  // ---- WebP: "RIFF" <size> "WEBP"; the RIFF size must match the real length exactly (catches truncation).
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    if (head.readUInt32LE(4) + 8 !== total) return { ok: false, reason: "truncated" };
    const fourcc = head.toString("latin1", 12, 16);
    if (fourcc === "VP8X" && head.length >= 30) return dims("image/webp", 1 + head.readUIntLE(24, 3), 1 + head.readUIntLE(27, 3));
    if (fourcc === "VP8L" && head.length >= 25 && head[20] === 0x2f) {
      const bits = head.readUInt32LE(21);
      return dims("image/webp", 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
    }
    if (fourcc === "VP8 " && head.length >= 30 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      return dims("image/webp", head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff);
    }
    return { ok: false, reason: "malformed" };
  }
  return { ok: false, reason: "unsupported-type" };
}

export class UploadRejected extends Error {
  constructor(readonly code: "too-large" | "length-mismatch" | SniffFailure) {
    super(code);
    this.name = "UploadRejected";
  }
}

export interface Inspection {
  bytes: number;
  sha256: string;
  sniffed: Sniffed;
}

// A pass-through Transform that inspects bytes AS THEY STREAM BY with fixed memory: a running SHA-256, a byte
// counter, the first HEAD_WINDOW bytes and the last 16. Chunks are forwarded immediately, so memory does not
// grow with the file. Exceeding `maxBytes` destroys the stream with UploadRejected("too-large"): the consumer
// (the storage PUT) is aborted instead of being fed an unbounded body.
// Backpressure: a Transform only asks the source for more when its readable side has been consumed, so a slow
// storage PUT slows the HTTP request reader (and, through TCP flow control, the client). It does not stop
// the SDK/socket from holding a few buffers: expect a bounded, not a zero, memory cost.
export function inspectingStream(maxBytes: number): { stream: Transform; result: () => Inspection } {
  const hash = createHash("sha256");
  let bytes = 0;
  const head: Buffer[] = [];
  let headLen = 0;
  let tail: Buffer = Buffer.alloc(0);
  const stream = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > maxBytes) return cb(new UploadRejected("too-large"));
      hash.update(chunk);
      if (headLen < HEAD_WINDOW) {
        const part = chunk.subarray(0, HEAD_WINDOW - headLen);
        head.push(Buffer.from(part)); // copy: do not pin the (possibly pooled) chunk
        headLen += part.length;
      }
      tail = chunk.length >= 16 ? Buffer.from(chunk.subarray(chunk.length - 16)) : Buffer.concat([tail, chunk]).subarray(-16);
      cb(null, chunk);
    },
  });
  return {
    stream,
    result: () => ({ bytes, sha256: hash.copy().digest("hex"), sniffed: sniffImage(Buffer.concat(head), tail, bytes) }),
  };
}
