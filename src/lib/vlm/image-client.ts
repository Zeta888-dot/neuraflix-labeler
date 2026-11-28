"use client";

import {
  VLM_MAX_IMAGE_SIDE,
  VLM_MAX_SOURCE_IMAGE_BYTES,
  VLM_MAX_STORED_IMAGE_BYTES,
  VLM_WEBP_QUALITY,
} from "./limits";
import { isSafeSourceImage, vlmTargetSize } from "./image-size";
import { isValidStoragePath } from "./paths";
import type { VlmImageExt } from "./paths";
import { sha256Hex } from "../admin/upload/hash";
import type { createClient } from "../supabase/client";

/**
 * Browser only: decode, orient, resize and encode one source image, then upload
 * the encoded copy to the private bucket. The source is never uploaded. WebP
 * quality 0.8 is the target; a browser that returns PNG or cannot reach the
 * size cap falls back to JPEG at a lower quality.
 */

export const VLM_UPLOAD_RETRIES = 2;
const UPLOAD_BACKOFF_MS = 600;

export class VlmImageError extends Error {
  readonly code:
    | "not_image"
    | "source_too_large"
    | "image_too_large"
    | "image_decode_failed"
    | "encode_failed"
    | "storage_failed";

  constructor(code: VlmImageError["code"], message: string) {
    super(message);
    this.name = "VlmImageError";
    this.code = code;
  }
}

export type EncodedVlmImage = {
  blob: Blob;
  type: "image/webp" | "image/jpeg";
  ext: VlmImageExt;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
};

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function toBlob(
  canvas: HTMLCanvasElement,
  type: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(resolve, type, quality);
    } catch {
      resolve(null);
    }
  });
}

async function decode(blob: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    try {
      return await createImageBitmap(blob);
    } catch {
      throw new VlmImageError(
        "image_decode_failed",
        "This file could not be decoded as an image.",
      );
    }
  }
}

async function encodeCanvas(
  canvas: HTMLCanvasElement,
): Promise<{ blob: Blob; type: "image/webp" | "image/jpeg"; ext: VlmImageExt }> {
  const attempts: Array<{
    type: string;
    quality: number;
    out: "image/webp" | "image/jpeg";
    ext: VlmImageExt;
  }> = [
    { type: "image/webp", quality: VLM_WEBP_QUALITY, out: "image/webp", ext: "webp" },
    { type: "image/webp", quality: 0.7, out: "image/webp", ext: "webp" },
    { type: "image/jpeg", quality: 0.84, out: "image/jpeg", ext: "jpg" },
    { type: "image/jpeg", quality: 0.7, out: "image/jpeg", ext: "jpg" },
  ];

  for (const attempt of attempts) {
    const blob = await toBlob(canvas, attempt.type, attempt.quality);
    if (!blob || blob.size < 1 || blob.size > VLM_MAX_STORED_IMAGE_BYTES) {
      continue;
    }

    // Safari can return PNG when WebP is requested. Use the type it really
    // produced so the extension and the bucket MIME stay aligned.
    if (blob.type === "image/webp") {
      return { blob, type: "image/webp", ext: "webp" };
    }
    if (blob.type === "image/jpeg") {
      return { blob, type: "image/jpeg", ext: "jpg" };
    }
  }

  throw new VlmImageError(
    "image_too_large",
    "This image is still larger than 5 MB after resizing. Use a smaller image.",
  );
}

export async function encodeVlmImage(
  source: Blob,
  maxSide = VLM_MAX_IMAGE_SIDE,
): Promise<EncodedVlmImage> {
  if (source.size < 1) {
    throw new VlmImageError("not_image", "This image file is empty.");
  }
  if (source.size > VLM_MAX_SOURCE_IMAGE_BYTES) {
    throw new VlmImageError(
      "source_too_large",
      "This source image is larger than 15 MB.",
    );
  }
  if (source.type && !source.type.startsWith("image/")) {
    throw new VlmImageError("not_image", "This file is not an image.");
  }

  const bitmap = await decode(source);
  try {
    if (!isSafeSourceImage(bitmap.width, bitmap.height)) {
      throw new VlmImageError(
        "image_too_large",
        "This image has more than 20 million pixels.",
      );
    }

    const size = vlmTargetSize(bitmap.width, bitmap.height, maxSide);
    if (!size) {
      throw new VlmImageError("image_too_large", "This image is too large.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new VlmImageError(
        "image_decode_failed",
        "This browser cannot prepare the image.",
      );
    }

    // Flatten transparency to white so a WebP with alpha never looks dark on
    // the contributor page.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(bitmap, 0, 0, size.width, size.height);

    const encoded = await encodeCanvas(canvas);
    const bytes = new Uint8Array(await encoded.blob.arrayBuffer());
    const sha256 = await sha256Hex(bytes);

    return {
      blob: encoded.blob,
      type: encoded.type,
      ext: encoded.ext,
      width: size.width,
      height: size.height,
      bytes: encoded.blob.size,
      sha256,
    };
  } finally {
    bitmap.close();
  }
}

type BrowserSupabase = ReturnType<typeof createClient>;

function errorMessageOf(caught: unknown): string {
  if (caught && typeof caught === "object") {
    const message = (caught as { message?: unknown }).message;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return "The image upload failed.";
}

export async function uploadVlmImage(
  supabase: BrowserSupabase,
  path: string,
  image: EncodedVlmImage,
): Promise<void> {
  if (!isValidStoragePath(path)) {
    throw new VlmImageError("storage_failed", "The image path is not valid.");
  }

  let lastError: VlmImageError | null = null;
  for (let attempt = 0; attempt <= VLM_UPLOAD_RETRIES; attempt += 1) {
    if (attempt > 0) await wait(UPLOAD_BACKOFF_MS * 2 ** (attempt - 1));
    try {
      const { error } = await supabase.storage
        .from("vlm-images")
        .upload(path, image.blob, {
          contentType: image.type,
          cacheControl: "31536000",
          upsert: true,
        });
      if (!error) return;
      lastError = new VlmImageError("storage_failed", error.message);
    } catch (caught) {
      lastError = new VlmImageError("storage_failed", errorMessageOf(caught));
    }
  }

  throw (
    lastError ??
    new VlmImageError("storage_failed", "The image upload failed.")
  );
}
