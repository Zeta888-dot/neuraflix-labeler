import {
  conversationHashSource,
  normalizeWhitespace,
} from "../khowar";
import { sha256Hex } from "../admin/upload/hash";
import type { VlmTurn } from "./types";

/**
 * The English hash for one VLM sample.
 *
 * Unlike instructions and conversations, the image is part of the identity:
 * the same question text can appear under two different images in the source
 * dataset. The hash source is the image key, a blank line, then the turn
 * sequence, exactly as public.vlm_english_hash in 0015_vlm_core.sql.
 */

export const SHA256_HEX = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value.toLowerCase());
}

/**
 * `sha256:<source hash>` when the dataset row has one, otherwise
 * `ref:<normalized image reference>`. Lowercase, whitespace normalized.
 */
export function vlmImageKey(input: {
  imageSourceSha256?: string | null;
  imageRef: string;
}): string {
  const sha = (input.imageSourceSha256 ?? "").trim().toLowerCase();
  if (SHA256_HEX.test(sha)) return `sha256:${sha}`;

  return `ref:${normalizeWhitespace(input.imageRef).toLowerCase()}`;
}

/** The string hashed for `vlm_items.english_hash`. */
export function vlmHashSource(
  imageKey: string,
  turns: readonly VlmTurn[],
): string {
  return `${normalizeWhitespace(imageKey)}\n\n${conversationHashSource([...turns])}`;
}

/** sha256 hex of the hash source. Uses Web Crypto on the client and Node. */
export async function vlmEnglishHash(
  imageKey: string,
  turns: readonly VlmTurn[],
): Promise<string> {
  return sha256Hex(vlmHashSource(imageKey, turns));
}
