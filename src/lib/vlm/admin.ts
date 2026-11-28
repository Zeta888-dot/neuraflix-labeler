/**
 * Serialisable shapes and parsers for the admin VLM import. The RPCs return
 * Postgres `out_*` columns or jsonb objects, so both spellings are accepted at
 * the boundary and converted to one camelCase shape for the client.
 */

import { isVlmImageExt, isValidStoragePath, type VlmImageExt } from "./paths";
import type { VlmItemKind, VlmRowError, VlmTurn } from "./types";

export type VlmBatchStatus =
  | "active"
  | "paused"
  | "completed"
  | "failed"
  | "abandoned";

export type VlmMeter = {
  usedBytes: number;
  quotaBytes: number;
  percent: number;
  warnBytes: number;
  pauseBytes: number;
  warning: boolean;
  paused: boolean;
  imagesStored: number;
};

export type VlmQueue = {
  open: number;
  pauseAt: number;
  warning: boolean;
  paused: boolean;
};

export type VlmAdminStatus = {
  generatedAt: string | null;
  db: VlmMeter;
  ocr: VlmMeter;
  vlm: VlmMeter;
  queue: VlmQueue;
  items: { open: number; complete: number; retired: number };
  translations: { submitted: number; approved: number; rejected: number };
  batches: { active: number; completed: number; chunksToday: number };
  settings: {
    chunkSamples: number;
    maxRowsPerChunk: number;
    maxTurns: number;
    dailyChunks: number;
    captionPrompt: string;
  };
};

export type VlmBatch = {
  id: string;
  fileName: string;
  sourceName: string | null;
  status: VlmBatchStatus;
  chunkSize: number;
  nextChunkIndex: number;
  nextRow: number;
  loadedSamples: number;
  loadedRows: number;
  skippedRows: number;
  invalidRows: number;
  chunkCount: number;
  resumed: boolean;
  lastChunkIndex: number | null;
  lastChunkStart: number | null;
  lastChunkEnd: number | null;
  lastChunkHash: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
};

export type VlmBatchError = VlmRowError & { createdAt?: string | null };

export type VlmBatchItem = {
  id: string;
  status: string;
  preview: string;
  imagePath: string | null;
  imagePurged: boolean;
  translationCount: number;
  claimCount: number;
  reviewCount: number;
  exportedCount: number;
  canDelete: boolean;
};

export type VlmItemDeletePreview = {
  itemId: string;
  batchId: string;
  fileName: string;
  status: string;
  imagePath: string | null;
  imagePurged: boolean;
  translationCount: number;
  exportedCount: number;
  claimCount: number;
  reviewCount: number;
  canDeleteSafe: boolean;
};

export type VlmDeletePreview = {
  batchId: string;
  fileName: string;
  fileHash: string | null;
  sourceName: string | null;
  status: VlmBatchStatus;
  totalItems: number;
  openItems: number;
  translatedItems: number;
  claimedItems: number;
  reviewedItems: number;
  exportedItems: number;
  safeItems: number;
  protectedItems: number;
  imagePaths: string[];
  safeImagePaths: string[];
};

export type VlmDeleteResult = {
  deletedItems: number;
  deletedTranslations: number;
  deletedExported: number;
  deletedClaims: number;
  deletedReviews: number;
  remainingItems: number;
  batchRemoved: boolean;
  imagePaths: string[];
};

export type VlmCommitResult = {
  loadedSamples: number;
  skippedSamples: number;
  invalidRows: number;
  nextRow: number;
  status: VlmBatchStatus;
  alreadyCommitted: boolean;
  errors: VlmBatchError[];
};

export type VlmSamplePayload = {
  rowIndex: number;
  kind: VlmItemKind;
  imagePath: string;
  imageExt: VlmImageExt;
  imageWidth: number;
  imageHeight: number;
  imageBytes: number;
  imageSha256: string;
  originalImageName: string | null;
  imageRef: string;
  imageSourceSha256: string | null;
  turns: VlmTurn[];
  sourceRowIds: string[];
  sourceName: string | null;
  sourceItemId: string | null;
  imageUrl: string | null;
  license: string | null;
  attribution: string | null;
};

const STATUSES: readonly VlmBatchStatus[] = [
  "active",
  "paused",
  "completed",
  "failed",
  "abandoned",
];

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function boolValue(value: unknown): boolean {
  return value === true;
}

function statusValue(value: unknown): VlmBatchStatus | null {
  return typeof value === "string" &&
    (STATUSES as readonly string[]).includes(value)
    ? (value as VlmBatchStatus)
    : null;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function storagePathList(value: unknown): string[] {
  return stringList(value).filter((path) => isValidStoragePath(path));
}

function meter(value: unknown): VlmMeter {
  const row = record(value) ?? {};
  return {
    usedBytes: numberValue(row.used_bytes) ?? 0,
    quotaBytes: numberValue(row.quota_bytes) ?? 0,
    percent: numberValue(row.percent) ?? 0,
    warnBytes: numberValue(row.warn_bytes) ?? 0,
    pauseBytes: numberValue(row.pause_bytes) ?? 0,
    warning: boolValue(row.warning),
    paused: boolValue(row.paused),
    imagesStored: numberValue(row.images_stored) ?? 0,
  };
}

export function parseVlmAdminStatus(value: unknown): VlmAdminStatus | null {
  const row = record(value);
  if (!row) return null;

  const queue = record(row.queue) ?? {};
  const items = record(row.items) ?? {};
  const translations = record(row.translations) ?? {};
  const batches = record(row.batches) ?? {};
  const settings = record(row.settings) ?? {};

  return {
    generatedAt: text(row.generated_at),
    db: meter(row.db),
    ocr: meter(row.ocr),
    vlm: meter(row.vlm),
    queue: {
      open: numberValue(queue.open) ?? 0,
      pauseAt: numberValue(queue.pause_at) ?? 100,
      warning: boolValue(queue.warning),
      paused: boolValue(queue.paused),
    },
    items: {
      open: numberValue(items.open) ?? 0,
      complete: numberValue(items.complete) ?? 0,
      retired: numberValue(items.retired) ?? 0,
    },
    translations: {
      submitted: numberValue(translations.submitted) ?? 0,
      approved: numberValue(translations.approved) ?? 0,
      rejected: numberValue(translations.rejected) ?? 0,
    },
    batches: {
      active: numberValue(batches.active) ?? 0,
      completed: numberValue(batches.completed) ?? 0,
      chunksToday: numberValue(batches.chunks_today) ?? 0,
    },
    settings: {
      chunkSamples: numberValue(settings.chunk_samples) ?? 20,
      maxRowsPerChunk: numberValue(settings.max_rows_per_chunk) ?? 200,
      maxTurns: numberValue(settings.max_turns) ?? 20,
      dailyChunks: numberValue(settings.daily_chunks) ?? 40,
      captionPrompt:
        text(settings.caption_prompt) ?? "دا انځور بیان کړئ.",
    },
  };
}

export function parseVlmBatch(value: unknown): VlmBatch | null {
  const row = record(value);
  if (!row) return null;

  const id = text(row.out_batch_id) ?? text(row.id) ?? text(row.batch_id);
  const fileName = text(row.out_file_name) ?? text(row.file_name);
  const status = statusValue(row.out_status) ?? statusValue(row.status);
  if (!id || !fileName || !status) return null;

  return {
    id,
    fileName,
    sourceName: text(row.out_source_name) ?? text(row.source_name),
    status,
    chunkSize: numberValue(row.out_chunk_size) ?? numberValue(row.chunk_size) ?? 20,
    nextChunkIndex:
      numberValue(row.out_next_chunk_index) ??
      numberValue(row.next_chunk_index) ??
      0,
    nextRow: numberValue(row.out_next_row) ?? numberValue(row.next_row) ?? 0,
    loadedSamples:
      numberValue(row.out_loaded_samples) ??
      numberValue(row.loaded_samples) ??
      0,
    loadedRows: numberValue(row.out_loaded_rows) ?? numberValue(row.loaded_rows) ?? 0,
    skippedRows:
      numberValue(row.out_skipped_rows) ?? numberValue(row.skipped_rows) ?? 0,
    invalidRows:
      numberValue(row.out_invalid_rows) ?? numberValue(row.invalid_rows) ?? 0,
    chunkCount: numberValue(row.out_chunk_count) ?? numberValue(row.chunk_count) ?? 0,
    resumed: boolValue(row.out_resumed) || boolValue(row.resumed),
    lastChunkIndex:
      numberValue(row.out_last_chunk_index) ?? numberValue(row.last_chunk_index),
    lastChunkStart:
      numberValue(row.out_last_chunk_start) ?? numberValue(row.last_chunk_start),
    lastChunkEnd:
      numberValue(row.out_last_chunk_end) ?? numberValue(row.last_chunk_end),
    lastChunkHash:
      text(row.out_last_chunk_hash) ?? text(row.last_chunk_hash),
    createdAt: text(row.out_created_at) ?? text(row.created_at),
    updatedAt: text(row.out_updated_at) ?? text(row.updated_at),
    completedAt: text(row.out_completed_at) ?? text(row.completed_at),
  };
}

export function parseVlmBatchError(value: unknown): VlmBatchError | null {
  const row = record(value);
  if (!row) return null;

  const rowIndex = numberValue(row.out_row_index) ?? numberValue(row.row_index);
  const reason = text(row.out_reason) ?? text(row.reason);
  if (rowIndex === null || !reason) return null;

  return {
    rowIndex,
    reason,
    detail: text(row.out_detail) ?? text(row.detail),
    createdAt: text(row.out_created_at) ?? text(row.created_at),
  };
}

export function parseVlmBatchItem(value: unknown): VlmBatchItem | null {
  const row = record(value);
  if (!row) return null;

  const id = text(row.out_item_id) ?? text(row.item_id) ?? text(row.id);
  const status = text(row.out_status) ?? text(row.status);
  if (!id || !status) return null;

  return {
    id,
    status,
    preview: text(row.out_preview) ?? text(row.preview) ?? "",
    imagePath: text(row.out_image_path) ?? text(row.image_path),
    imagePurged:
      boolValue(row.out_image_purged) || boolValue(row.image_purged),
    translationCount:
      numberValue(row.out_translation_count) ??
      numberValue(row.translation_count) ??
      0,
    claimCount:
      numberValue(row.out_claim_count) ?? numberValue(row.claim_count) ?? 0,
    reviewCount:
      numberValue(row.out_review_count) ?? numberValue(row.review_count) ?? 0,
    exportedCount:
      numberValue(row.out_exported_count) ?? numberValue(row.exported_count) ?? 0,
    canDelete: boolValue(row.out_can_delete) || boolValue(row.can_delete),
  };
}

export function parseVlmItemDeletePreview(
  value: unknown,
): VlmItemDeletePreview | null {
  const row = record(value);
  if (!row) return null;

  const itemId = text(row.item_id);
  const batchId = text(row.batch_id);
  const status = text(row.status);
  if (!itemId || !batchId || !status) return null;

  return {
    itemId,
    batchId,
    fileName: text(row.file_name) ?? "",
    status,
    imagePath: text(row.image_path),
    imagePurged: boolValue(row.image_purged),
    translationCount: numberValue(row.translation_count) ?? 0,
    exportedCount: numberValue(row.exported_count) ?? 0,
    claimCount: numberValue(row.claim_count) ?? 0,
    reviewCount: numberValue(row.review_count) ?? 0,
    canDeleteSafe: boolValue(row.can_delete_safe),
  };
}

export function parseVlmCommitResult(value: unknown): VlmCommitResult | null {
  const row = record(value);
  if (!row) return null;

  const status = statusValue(row.out_status) ?? statusValue(row.status);
  const nextRow = numberValue(row.out_next_row) ?? numberValue(row.next_row);
  if (!status || nextRow === null) return null;

  const errorsRaw = Array.isArray(row.out_errors)
    ? row.out_errors
    : Array.isArray(row.errors)
      ? row.errors
      : [];

  const errors: VlmBatchError[] = [];
  for (const entry of errorsRaw) {
    const error = parseVlmBatchError(entry);
    if (error) errors.push(error);
  }

  return {
    loadedSamples:
      numberValue(row.out_loaded_samples) ?? numberValue(row.loaded_samples) ?? 0,
    skippedSamples:
      numberValue(row.out_skipped_samples) ??
      numberValue(row.skipped_samples) ??
      0,
    invalidRows:
      numberValue(row.out_invalid_rows) ?? numberValue(row.invalid_rows) ?? 0,
    nextRow,
    status,
    alreadyCommitted:
      boolValue(row.out_already_committed) || boolValue(row.already_committed),
    errors,
  };
}

export function parseVlmDeletePreview(value: unknown): VlmDeletePreview | null {
  const row = record(value);
  if (!row) return null;

  const batchId = text(row.batch_id);
  const fileName = text(row.file_name);
  const status = statusValue(row.status);
  if (!batchId || !fileName || !status) return null;

  return {
    batchId,
    fileName,
    fileHash: text(row.file_hash),
    sourceName: text(row.source_name),
    status,
    totalItems: numberValue(row.total_items) ?? 0,
    openItems: numberValue(row.open_items) ?? 0,
    translatedItems: numberValue(row.translated_items) ?? 0,
    claimedItems: numberValue(row.claimed_items) ?? 0,
    reviewedItems: numberValue(row.reviewed_items) ?? 0,
    exportedItems: numberValue(row.exported_items) ?? 0,
    safeItems: numberValue(row.safe_items) ?? 0,
    protectedItems: numberValue(row.protected_items) ?? 0,
    imagePaths: storagePathList(row.image_paths),
    safeImagePaths: storagePathList(row.safe_image_paths),
  };
}

export function parseVlmDeleteResult(value: unknown): VlmDeleteResult | null {
  const row = record(value);
  if (!row) return null;

  if (numberValue(row.deleted_items) === null) return null;

  const singlePath = text(row.image_path);

  return {
    deletedItems: numberValue(row.deleted_items) ?? 0,
    deletedTranslations: numberValue(row.deleted_translations) ?? 0,
    deletedExported: numberValue(row.deleted_exported) ?? 0,
    deletedClaims: numberValue(row.deleted_claims) ?? 0,
    deletedReviews: numberValue(row.deleted_reviews) ?? 0,
    remainingItems: numberValue(row.remaining_items) ?? 0,
    batchRemoved: boolValue(row.batch_removed),
    imagePaths:
      singlePath !== null
        ? storagePathList([singlePath])
        : storagePathList(row.image_paths),
  };
}

export function isVlmBatchStatus(value: unknown): value is VlmBatchStatus {
  return typeof value === "string" && (STATUSES as readonly string[]).includes(value);
}

/**
 * A batch that loaded nothing is not complete, even when the RPC closed it.
 * Duplicates and row errors both mean no sample reached the queue.
 */
export function isVlmBatchAllFailed(batch: {
  loadedSamples: number;
  invalidRows: number;
  skippedRows: number;
}): boolean {
  return (
    batch.loadedSamples === 0 &&
    (batch.invalidRows > 0 || batch.skippedRows > 0)
  );
}

export function isVlmExt(value: unknown): value is VlmImageExt {
  return isVlmImageExt(value);
}
