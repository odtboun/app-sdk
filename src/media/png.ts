/**
 * A PNG encoder, written by hand.
 *
 * Why here rather than a dependency: the package has none, and the mock media
 * provider has to produce a *real* file — MEDIA.md §10 invariant 6 says the tests
 * assert bytes, not promises. `node:zlib` is stdlib, so the only thing left is
 * the container: signature, IHDR, IDAT, IEND, and a CRC32 that this file owns
 * because a wrong CRC is exactly the kind of bug that only shows up in a decoder.
 */

import { deflateSync } from "node:zlib";

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Standard CRC-32 (the one PNG uses over chunk type + data). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u32(value: number): Uint8Array {
  return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([...type].map((ch) => ch.charCodeAt(0)));
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const out = new Uint8Array(8 + data.length + 4);
  out.set(u32(data.length), 0);
  out.set(body, 4);
  out.set(u32(crc32(body)), 8 + data.length);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface PngOptions {
  width: number;
  height: number;
  /** RGBA, row-major, exactly width × height × 4 bytes. */
  rgba: Uint8Array;
}

/** 8-bit RGBA, no interlacing, one IDAT. Decodable by anything that reads PNG. */
export function encodePng(options: PngOptions): Uint8Array {
  const { width, height, rgba } = options;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`encodePng: bad dimensions ${String(width)}×${String(height)}`);
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError(`encodePng: expected ${String(width * height * 4)} bytes of RGBA, got ${String(rgba.length)}`);
  }

  const ihdr = concat([u32(width), u32(height), new Uint8Array([8, 6, 0, 0, 0])]);

  // Every scanline carries a filter byte. 0 (None) keeps the encoder honest and
  // the output small enough that the deflate does the work.
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }

  return concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}
