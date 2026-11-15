/**
 * Media is not priced in tokens (docs/MEDIA.md §8), so it cannot ride on
 * `Pricing`. Every generated, transcribed or spoken piece of media carries its
 * own cost, computed in integer micro-dollars exactly like the token side.
 *
 * Units, per the contract:
 *
 *   image generation   micro-$ per image
 *   video generation   micro-$ per second
 *   video understanding micro-$ per second of clip
 *   transcription      micro-$ per minute of audio
 *   speech synthesis   micro-$ per 1,000 characters
 *
 * The defaults are the example prices in §8, not a claim about any vendor.
 */

export interface MediaPricing {
  imageMicroUsd: number;
  videoMicroUsdPerSecond: number;
  /** video -> text. Fal lists $0.01 per 5 s, so 2,000 µ$ per second. */
  videoUnderstandingMicroUsdPerSecond: number;
  transcriptionMicroUsdPerMinute: number;
  speechMicroUsdPerKChar: number;
}

export const DEFAULT_MEDIA_PRICING: MediaPricing = {
  imageMicroUsd: 3_000,
  videoMicroUsdPerSecond: 40_000,
  videoUnderstandingMicroUsdPerSecond: 2_000,
  transcriptionMicroUsdPerMinute: 6_000,
  speechMicroUsdPerKChar: 15_000,
};

export function imageCostMicroUsd(images: number, pricing: MediaPricing = DEFAULT_MEDIA_PRICING): number {
  return Math.round(images * pricing.imageMicroUsd);
}

export function videoCostMicroUsd(durationMs: number, pricing: MediaPricing = DEFAULT_MEDIA_PRICING): number {
  return Math.round((Math.max(0, durationMs) / 1000) * pricing.videoMicroUsdPerSecond);
}

/** Prorated from the billed second: a 3-second clip is 3 × 2,000 µ$. */
export function videoUnderstandingCostMicroUsd(
  durationMs: number,
  pricing: MediaPricing = DEFAULT_MEDIA_PRICING,
): number {
  return Math.round((Math.max(0, durationMs) / 1000) * pricing.videoUnderstandingMicroUsdPerSecond);
}

/** Prorated from the billed minute: a 3-second clip costs 3/60 of a minute. */
export function transcriptionCostMicroUsd(
  durationMs: number,
  pricing: MediaPricing = DEFAULT_MEDIA_PRICING,
): number {
  return Math.round((Math.max(0, durationMs) / 60_000) * pricing.transcriptionMicroUsdPerMinute);
}

export function speechCostMicroUsd(chars: number, pricing: MediaPricing = DEFAULT_MEDIA_PRICING): number {
  return Math.round((Math.max(0, chars) / 1_000) * pricing.speechMicroUsdPerKChar);
}
