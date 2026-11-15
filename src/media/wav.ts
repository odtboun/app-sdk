/**
 * A RIFF/WAVE writer: 16-bit mono PCM, one `fmt ` chunk and one `data` chunk.
 *
 * Small enough to own, and owning it means the mock's audio output can be read
 * back by `sox`, `afplay` or any decoder — which is the whole point of invariant
 * 6. No resampling, no compression, no headers beyond what the format requires.
 */

export interface WavOptions {
  /** Samples in [-1, 1]. */
  samples: Float32Array;
  /** Default 8_000 Hz: speech-ish, and tiny in base64. */
  sampleRate?: number;
  channels?: number;
}

const HEADER_BYTES = 44;

function u32le(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

function u16le(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
}

function ascii(out: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) out[offset + i] = text.charCodeAt(i);
}

export function encodeWav(options: WavOptions): Uint8Array {
  const sampleRate = options.sampleRate ?? 8_000;
  const channels = options.channels ?? 1;
  const { samples } = options;

  const dataBytes = samples.length * 2;
  const out = new Uint8Array(HEADER_BYTES + dataBytes);

  ascii(out, 0, "RIFF");
  u32le(out, 4, 36 + dataBytes);
  ascii(out, 8, "WAVE");
  ascii(out, 12, "fmt ");
  u32le(out, 16, 16); // PCM fmt chunk size
  u16le(out, 20, 1); // format 1 = PCM
  u16le(out, 22, channels);
  u32le(out, 24, sampleRate);
  u32le(out, 28, sampleRate * channels * 2); // byte rate
  u16le(out, 32, channels * 2); // block align
  u16le(out, 34, 16); // bits per sample
  ascii(out, 36, "data");
  u32le(out, 40, dataBytes);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] as number));
    const value = Math.round(clamped * 32767);
    u16le(out, HEADER_BYTES + i * 2, value < 0 ? value + 0x10000 : value);
  }

  return out;
}

/** Duration of a PCM payload, in milliseconds. */
export function wavDurationMs(samples: number, sampleRate = 8_000): number {
  return Math.round((samples / sampleRate) * 1000);
}
