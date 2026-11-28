import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isVlmBatchAllFailed,
  parseVlmAdminStatus,
  parseVlmBatch,
  parseVlmBatchItem,
  parseVlmCommitResult,
  parseVlmDeletePreview,
  parseVlmDeleteResult,
  parseVlmItemDeletePreview,
} from "./admin";

test("parses the admin status jsonb with the storage meter", () => {
  const status = parseVlmAdminStatus({
    generated_at: "2026-11-15T00:00:00Z",
    db: { used_bytes: 10, quota_bytes: 100, percent: 10, warning: false, paused: false },
    ocr: { used_bytes: 0, quota_bytes: 100, percent: 0 },
    vlm: {
      used_bytes: 50,
      quota_bytes: 250,
      percent: 20,
      warn_bytes: 150,
      pause_bytes: 200,
      warning: false,
      paused: false,
      images_stored: 3,
    },
    queue: { open: 2, pause_at: 100, warning: false, paused: false },
    items: { open: 2, complete: 1, retired: 0 },
    translations: { submitted: 1, approved: 1, rejected: 0 },
    batches: { active: 1, completed: 0, chunks_today: 2 },
    settings: {
      chunk_samples: 20,
      max_rows_per_chunk: 200,
      max_turns: 20,
      daily_chunks: 40,
      caption_prompt: "دا انځور بیان کړئ.",
    },
  });

  assert.ok(status);
  assert.equal(status.vlm.usedBytes, 50);
  assert.equal(status.vlm.quotaBytes, 250);
  assert.equal(status.settings.chunkSamples, 20);
  assert.equal(status.items.open, 2);
});

test("parses a create response and keeps the resume anchor", () => {
  const batch = parseVlmBatch({
    out_batch_id: "11111111-1111-4111-8111-111111111111",
    out_file_name: "prepared.jsonl",
    out_source_name: "Ai2 PixMo",
    out_status: "active",
    out_chunk_size: 20,
    out_next_chunk_index: 2,
    out_next_row: 40,
    out_loaded_samples: 38,
    out_loaded_rows: 40,
    out_skipped_rows: 1,
    out_invalid_rows: 1,
    out_resumed: true,
    out_last_chunk_index: 1,
    out_last_chunk_start: 20,
    out_last_chunk_end: 40,
    out_last_chunk_hash: "a".repeat(64),
  });

  assert.ok(batch);
  assert.equal(batch.status, "active");
  assert.equal(batch.resumed, true);
  assert.equal(batch.nextChunkIndex, 2);
  assert.equal(batch.lastChunkEnd, 40);
});

test("parses a commit result and its row errors", () => {
  const result = parseVlmCommitResult({
    out_loaded_samples: 0,
    out_skipped_samples: 0,
    out_invalid_rows: 2,
    out_next_row: 40,
    out_status: "completed",
    out_already_committed: false,
    out_errors: [
      { row_index: 39, reason: "image_not_found", detail: null },
      { row_index: 40, reason: "not_an_object", detail: null },
    ],
  });

  assert.ok(result);
  assert.equal(result.loadedSamples, 0);
  assert.equal(result.status, "completed");
  assert.equal(result.errors.length, 2);
  assert.equal(result.errors[0].rowIndex, 39);
});

test("parses delete preview paths and rejects unsafe paths", () => {
  const preview = parseVlmDeletePreview({
    batch_id: "11111111-1111-4111-8111-111111111111",
    file_name: "prepared.jsonl",
    status: "active",
    total_items: 2,
    open_items: 1,
    safe_items: 1,
    protected_items: 1,
    image_paths: [
      "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/000001.webp",
      "../secret.webp",
    ],
    safe_image_paths: [
      "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/000001.webp",
    ],
  });

  assert.ok(preview);
  assert.equal(preview.imagePaths.length, 1);
  assert.equal(preview.safeImagePaths.length, 1);
});

test("parses one batch item and its work counts", () => {
  const item = parseVlmBatchItem({
    out_item_id: "33333333-3333-4333-8333-333333333333",
    out_status: "open",
    out_preview: "<image> What is this?",
    out_image_path:
      "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/000001.webp",
    out_image_purged: false,
    out_translation_count: 0,
    out_claim_count: 0,
    out_review_count: 0,
    out_exported_count: 0,
    out_can_delete: true,
  });

  assert.ok(item);
  assert.equal(item.id, "33333333-3333-4333-8333-333333333333");
  assert.equal(item.preview, "<image> What is this?");
  assert.equal(item.canDelete, true);
});

test("parses one item delete preview and result", () => {
  const preview = parseVlmItemDeletePreview({
    item_id: "33333333-3333-4333-8333-333333333333",
    batch_id: "11111111-1111-4111-8111-111111111111",
    file_name: "prepared.jsonl",
    status: "open",
    image_path:
      "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/000001.webp",
    image_purged: false,
    translation_count: 0,
    exported_count: 0,
    claim_count: 0,
    review_count: 0,
    can_delete_safe: true,
  });
  assert.ok(preview);
  assert.equal(preview.canDeleteSafe, true);

  const result = parseVlmDeleteResult({
    deleted_items: 1,
    deleted_translations: 0,
    deleted_exported: 0,
    deleted_claims: 0,
    deleted_reviews: 0,
    remaining_items: 3,
    batch_removed: false,
    image_path:
      "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/000001.webp",
  });
  assert.ok(result);
  assert.equal(result.deletedItems, 1);
  assert.equal(result.imagePaths.length, 1);
});

test("a batch with no loaded samples and some failures is not complete", () => {
  assert.equal(
    isVlmBatchAllFailed({ loadedSamples: 0, invalidRows: 4, skippedRows: 0 }),
    true,
  );
  assert.equal(
    isVlmBatchAllFailed({ loadedSamples: 0, invalidRows: 0, skippedRows: 3 }),
    true,
  );
  assert.equal(
    isVlmBatchAllFailed({ loadedSamples: 1, invalidRows: 4, skippedRows: 0 }),
    false,
  );
  assert.equal(
    isVlmBatchAllFailed({ loadedSamples: 0, invalidRows: 0, skippedRows: 0 }),
    false,
  );
});

test("parses a delete result", () => {
  const result = parseVlmDeleteResult({
    deleted_items: 4,
    deleted_translations: 2,
    deleted_exported: 1,
    deleted_claims: 0,
    deleted_reviews: 1,
    remaining_items: 0,
    batch_removed: true,
    image_paths: [],
  });

  assert.ok(result);
  assert.equal(result.deletedItems, 4);
  assert.equal(result.batchRemoved, true);
});
