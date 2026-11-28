/**
 * Pure image sizing rules for the admin upload. The browser decodes the file,
 * then these functions decide whether it is safe and how large the stored copy
 * may be. No DOM and no image library, so they run under test.
 */

export const VLM_MAX_SOURCE_PIXELS = 20_000_000;

export type VlmTargetSize = {
  width: number;
  height: number;
  scale: number;
};

export function isSafeSourceImage(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  if (width < 1 || height < 1) return false;
  return width * height <= VLM_MAX_SOURCE_PIXELS;
}

/** Never upscales. A square or landscape image keeps its aspect ratio. */
export function vlmTargetSize(
  width: number,
  height: number,
  maxSide: number,
): VlmTargetSize | null {
  if (!isSafeSourceImage(width, height)) return null;
  const limit = Math.max(1, Math.trunc(maxSide));
  const longest = Math.max(width, height);
  if (longest <= limit) {
    return { width: Math.trunc(width), height: Math.trunc(height), scale: 1 };
  }

  const scale = limit / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}
