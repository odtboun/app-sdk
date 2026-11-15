/**
 * A GIF89a writer: indexed colour, a global palette, one or more frames, LZW.
 *
 * A single-frame GIF is legal, but a "playable GIF" that does not animate is a
 * worse demo than two frames, and two frames is the same code. The LZW encoder
 * follows the palette-compress variant every decoder implements: clear code at
 * `1 << minCodeSize`, a code width that grows when the next free code no longer
 * fits, and a hard reset at 4096.
 */

export interface GifFrame {
  /** One palette index per pixel, row-major, width × height entries. */
  indices: Uint8Array;
  /** Frame delay in 1/100 s units, rounded from milliseconds. Default 100 ms. */
  delayMs?: number;
}

export interface GifOptions {
  width: number;
  height: number;
  /** 2..256 entries; padded to a power of two the way the format requires. */
  palette: Array<[number, number, number]>;
  frames: GifFrame[];
}

class ByteSink {
  private readonly bytes: number[] = [];
  private accumulator = 0;
  private bitCount = 0;

  writeByte(value: number): void {
    this.bytes.push(value & 0xff);
  }

  writeBytes(values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i += 1) this.writeByte(values[i] as number);
  }

  writeAscii(text: string): void {
    for (let i = 0; i < text.length; i += 1) this.writeByte(text.charCodeAt(i));
  }

  writeU16(value: number): void {
    this.writeByte(value & 0xff);
    this.writeByte((value >>> 8) & 0xff);
  }

  /** LSB-first bit packing, which is how GIF codes are laid out. */
  writeCode(code: number, bits: number): void {
    this.accumulator |= code << this.bitCount;
    this.bitCount += bits;
    while (this.bitCount >= 8) {
      this.bytes.push(this.accumulator & 0xff);
      this.accumulator >>>= 8;
      this.bitCount -= 8;
    }
  }

  flushBits(): void {
    if (this.bitCount > 0) {
      this.bytes.push(this.accumulator & 0xff);
      this.accumulator = 0;
      this.bitCount = 0;
    }
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** The raw LZW code stream for one frame, before sub-block framing. */
export function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const sink = new ByteSink();
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let maxCode = (1 << codeSize) - 1;
  let freeCode = clearCode + 2;
  const dictionary = new Map<number, number>();

  const emit = (code: number): void => {
    sink.writeCode(code, codeSize);
    if (freeCode > maxCode && codeSize < 12) {
      codeSize += 1;
      maxCode = (1 << codeSize) - 1;
    }
  };

  emit(clearCode);
  if (indices.length === 0) {
    emit(endCode);
    sink.flushBits();
    return sink.toUint8Array();
  }

  let current = indices[0] as number;
  for (let i = 1; i < indices.length; i += 1) {
    const next = indices[i] as number;
    const key = (current << 8) | next;
    const found = dictionary.get(key);
    if (found !== undefined) {
      current = found;
      continue;
    }
    emit(current);
    if (freeCode < 4096) {
      dictionary.set(key, freeCode);
      freeCode += 1;
    } else {
      // The code space is full: tell the decoder to reset, then start over.
      emit(clearCode);
      dictionary.clear();
      freeCode = clearCode + 2;
      codeSize = minCodeSize + 1;
      maxCode = (1 << codeSize) - 1;
    }
    current = next;
  }

  emit(current);
  emit(endCode);
  sink.flushBits();
  return sink.toUint8Array();
}

function writeSubBlocks(sink: ByteSink, payload: Uint8Array): void {
  for (let offset = 0; offset < payload.length; offset += 255) {
    const slice = payload.subarray(offset, Math.min(offset + 255, payload.length));
    sink.writeByte(slice.length);
    sink.writeBytes(slice);
  }
  sink.writeByte(0);
}

export function encodeGif(options: GifOptions): Uint8Array {
  const { width, height, palette, frames } = options;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`encodeGif: bad dimensions ${String(width)}×${String(height)}`);
  }
  if (palette.length < 2 || palette.length > 256) {
    throw new RangeError(`encodeGif: a palette needs 2..256 entries, got ${String(palette.length)}`);
  }
  if (frames.length === 0) throw new RangeError("encodeGif: no frames");

  // A global colour table is a power of two, so pad with black rather than lie
  // about the size.
  let tableBits = 1;
  while (1 << tableBits < palette.length) tableBits += 1;
  const tableSize = 1 << tableBits;
  const minCodeSize = Math.max(2, tableBits);

  const sink = new ByteSink();
  sink.writeAscii("GIF89a");
  sink.writeU16(width);
  sink.writeU16(height);
  sink.writeByte(0x80 | ((tableBits - 1) << 4) | (tableBits - 1)); // GCT, colour resolution, sort, size
  sink.writeByte(0); // background colour index
  sink.writeByte(0); // pixel aspect ratio

  for (let i = 0; i < tableSize; i += 1) {
    const [r, g, b] = palette[i] ?? [0, 0, 0];
    sink.writeByte(r);
    sink.writeByte(g);
    sink.writeByte(b);
  }

  if (frames.length > 1) {
    sink.writeByte(0x21);
    sink.writeByte(0xff);
    sink.writeByte(0x0b);
    sink.writeAscii("NETSCAPE2.0");
    sink.writeByte(0x03);
    sink.writeByte(0x01);
    sink.writeU16(0); // loop forever
    sink.writeByte(0);
  }

  for (const frame of frames) {
    if (frame.indices.length !== width * height) {
      throw new RangeError(
        `encodeGif: frame has ${String(frame.indices.length)} indices, expected ${String(width * height)}`,
      );
    }
    const delay = Math.max(0, Math.round((frame.delayMs ?? 100) / 10));
    sink.writeByte(0x21);
    sink.writeByte(0xf9);
    sink.writeByte(0x04);
    sink.writeByte(0x04); // disposal: do not dispose
    sink.writeU16(delay);
    sink.writeByte(0); // transparent colour index (unused)
    sink.writeByte(0);

    sink.writeByte(0x2c);
    sink.writeU16(0);
    sink.writeU16(0);
    sink.writeU16(width);
    sink.writeU16(height);
    sink.writeByte(0); // no local table, not interlaced

    sink.writeByte(minCodeSize);
    writeSubBlocks(sink, lzwEncode(frame.indices, minCodeSize));
  }

  sink.writeByte(0x3b);
  return sink.toUint8Array();
}
