/**
 * Electron-side raster downscaling for a fresh prompt's images.
 *
 * Only the prompt path downscales. `nativeImage` is a main-process API, while
 * restored history is hydrated inside the Node sidecar, which has no decoder —
 * `image-dimensions.ts` reads headers and deliberately keeps one out. A history
 * image past the request's image budget therefore travels as an `@path`
 * reference instead of being re-encoded.
 */

import { nativeImage } from "electron";

export type DownscaledImage = { bytes: Buffer; mimeType: string };

/** Below this width a screenshot stops being readable; fall back to `@path`. */
const MIN_TARGET_WIDTH = 96;

/** Qualities tried per size before shrinking again. */
const JPEG_QUALITIES = [80, 60, 40];

/**
 * Re-encode `bytes` as JPEG under `maxBytes`, shrinking the frame by 25% per
 * pass and taking the first quality that fits. Returns `undefined` when no
 * readable size fits, so the caller keeps the text fallback.
 */
export function downscaleImageWithNativeImage(
  bytes: Buffer,
  maxBytes: number,
): DownscaledImage | undefined {
  if (maxBytes <= 0) return undefined;
  const source = nativeImage.createFromBuffer(bytes);
  if (source.isEmpty()) return undefined;
  const { width, height } = source.getSize();
  if (width <= 0 || height <= 0) return undefined;

  let targetWidth = width;
  let targetHeight = height;
  for (;;) {
    const scaled = source.resize({ width: targetWidth, height: targetHeight });
    for (const quality of JPEG_QUALITIES) {
      const encoded = scaled.toJPEG(quality);
      if (encoded.byteLength > 0 && encoded.byteLength <= maxBytes) {
        return { bytes: encoded, mimeType: "image/jpeg" };
      }
    }
    if (targetWidth <= MIN_TARGET_WIDTH) return undefined;
    const nextWidth = Math.max(MIN_TARGET_WIDTH, Math.floor(targetWidth * 0.75));
    const ratio = nextWidth / targetWidth;
    targetWidth = nextWidth;
    targetHeight = Math.max(1, Math.round(targetHeight * ratio));
  }
}