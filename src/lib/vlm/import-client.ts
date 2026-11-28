import type { EncodedVlmImage } from "./image-client";
import type { VlmSamplePayload } from "./admin";
import type { VlmRowError, VlmSample } from "./types";

/**
 * Pure glue between a parsed sample and the server action payload. The browser
 * adds the encoded image metadata; this function keeps the source provenance
 * and the turns unchanged.
 */

export type VlmSelectedImage = {
  path: string;
  size: number;
  load: () => Promise<Blob>;
};

/**
 * Checks the bytes the browser actually read against the prepared image hash.
 * The original source hash is provenance and is never compared to the prepared
 * WebP, which has a different hash after resizing.
 */
export function vlmImageHashError(
  preparedSha256: string | null | undefined,
  actualSha256: string,
): "image_sha256_mismatch" | null {
  if (!preparedSha256) return null;
  return preparedSha256.trim().toLowerCase() === actualSha256.trim().toLowerCase()
    ? null
    : "image_sha256_mismatch";
}

/**
 * The chunk reader puts row errors first, then the browser appends image
 * failures as it processes each sample. This summary is only for the image
 * failures, so a file with invalid rows still commits and a file whose images
 * all failed does not advance the batch.
 */
export function vlmUploadFailureSummary(
  errors: readonly VlmRowError[],
  previewErrorCount: number,
): string | null {
  const start = Math.max(0, previewErrorCount);
  const uploadErrors = errors.slice(start);
  if (uploadErrors.length === 0) return null;

  const first = uploadErrors[0];
  const detail = first.detail?.trim();
  const count = uploadErrors.length;
  return `${count} image${count === 1 ? "" : "s"} could not be prepared or uploaded. First: row ${first.rowIndex}, ${first.reason}${detail ? ` (${detail})` : ""}.`;
}

/** A chunk with no samples and at least one image failure must not advance. */
export function vlmChunkUploadFailed(
  sampleCount: number,
  uploadErrorCount: number,
): boolean {
  return sampleCount === 0 && uploadErrorCount > 0;
}

export function sampleToPayload(input: {
  sample: VlmSample;
  imagePath: string;
  originalImageName: string | null;
  encoded: EncodedVlmImage;
}): VlmSamplePayload {
  return {
    rowIndex: input.sample.rowIndex,
    kind: input.sample.kind,
    imagePath: input.imagePath,
    imageExt: input.encoded.ext,
    imageWidth: input.encoded.width,
    imageHeight: input.encoded.height,
    imageBytes: input.encoded.bytes,
    imageSha256: input.encoded.sha256,
    originalImageName: input.originalImageName?.slice(0, 255) ?? null,
    imageRef: input.sample.imageRef,
    imageSourceSha256: input.sample.meta.imageSourceSha256,
    turns: input.sample.turns,
    sourceRowIds: input.sample.sourceRowIds,
    sourceName: input.sample.meta.sourceName,
    sourceItemId: input.sample.meta.sourceItemId,
    imageUrl: input.sample.meta.imageUrl,
    license: input.sample.meta.license,
    attribution: input.sample.meta.attribution,
  };
}
