/**
 * Fixed limits for the VLM module. The database carries the same numbers in
 * supabase/migrations/0015_vlm_core.sql and settings. Change both together.
 */

export const VLM_MIN_TURNS = 2;
export const VLM_MAX_TURNS_LIMIT = 60;
export const VLM_DEFAULT_MAX_TURNS = 20;

export const VLM_MIN_SAMPLES_PER_CHUNK = 5;
export const VLM_MAX_SAMPLES_PER_CHUNK = 40;
export const VLM_DEFAULT_SAMPLES_PER_CHUNK = 20;
export const VLM_DEFAULT_MAX_ROWS_PER_CHUNK = 200;

export const VLM_MAX_ROW_BYTES = 524_288;
export const VLM_MAX_FILE_BYTES = 500 * 1024 * 1024;
export const VLM_MAX_SOURCE_IMAGE_BYTES = 15 * 1024 * 1024;
export const VLM_MAX_STORED_IMAGE_BYTES = 5 * 1024 * 1024;
export const VLM_MAX_IMAGE_PIXELS = 20_000_000;
export const VLM_MAX_IMAGE_SIDE = 1024;
export const VLM_WEBP_QUALITY = 0.8;

export const VLM_MAX_TURN_CHARS = 4000;
export const VLM_MAX_IMAGE_REF = 2000;
export const VLM_MAX_IMAGE_URL = 2000;
export const VLM_MAX_SOURCE_NAME = 160;
export const VLM_MAX_SOURCE_ITEM_ID = 120;
export const VLM_MAX_SOURCE_ROW_IDS = 200;
export const VLM_MAX_SOURCE_ROW_ID_CHARS = 200;
export const VLM_MAX_LICENSE = 120;
export const VLM_MAX_ATTRIBUTION = 300;
export const VLM_MAX_ORIGINAL_NAME = 255;

export const VLM_MIN_QUOTA_MB = 1;
export const VLM_DEFAULT_QUOTA_MB = 250;
export const VLM_WARN_PERCENT = 60;
export const VLM_PAUSE_PERCENT = 80;
export const VLM_DEFAULT_DAILY_CHUNKS = 40;
export const VLM_DEFAULT_OPEN_PAUSE = 100;

export const VLM_CAPTION_PROMPT_FALLBACK = "دا انځور بیان کړئ.";

/** Reasons the browser can produce before a chunk is committed. */
export const vlmRowReasons = [
  "invalid_json",
  "row_too_large",
  "empty_row",
  "not_an_object",
  "missing_image",
  "invalid_image",
  "invalid_image_sha256",
  "multiple_images",
  "image_url_not_supported",
  "image_not_found",
  "image_ambiguous",
  "unsupported_image_type",
  "image_too_large",
  "image_decode_failed",
  "invalid_conversation",
  "too_few_turns",
  "too_many_turns",
  "invalid_role",
  "missing_content",
  "content_too_long",
  "roles_not_alternating",
  "must_end_assistant",
  "empty_question",
  "empty_answer",
  "empty_caption",
  "source_too_long",
  "source_row_ids_too_long",
  "missing_image_identity",
  "group_turn_limit",
  "duplicate_row",
  "duplicate_hash",
  "unsupported_image_source",
  "mixed_kind",
] as const;

export type VlmRowReason = (typeof vlmRowReasons)[number];
