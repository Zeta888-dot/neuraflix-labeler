import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVlmRow } from "./format";
import {
  vlmChunkUploadFailed,
  vlmImageHashError,
  vlmUploadFailureSummary,
} from "./import-client";

const SOURCE_SHA = "a".repeat(64);
const PROCESSED_SHA = "b".repeat(64);
const TAMPERED_SHA = "c".repeat(64);

function preparedRow() {
  return {
    id: "pixmo-1",
    image: "images/aaaaaaaaaa_0001.webp",
    image_source_sha256: SOURCE_SHA,
    image_sha256: PROCESSED_SHA,
    conversations: [
      { from: "human", value: "<image>\nWhat is this?" },
      { from: "gpt", value: "A test image." },
    ],
  };
}

test("a processed image hash different from the source hash imports", () => {
  const parsed = parseVlmRow(preparedRow(), 1);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.equal(parsed.row.meta.imageSourceSha256, SOURCE_SHA);
  assert.equal(parsed.row.meta.imageSha256, PROCESSED_SHA);
  assert.notEqual(parsed.row.meta.imageSha256, parsed.row.meta.imageSourceSha256);

  // The old check compared the prepared file to the source hash and always
  // failed after resizing. The import check must use the processed hash.
  assert.equal(vlmImageHashError(parsed.row.meta.imageSha256, PROCESSED_SHA), null);
  assert.equal(
    vlmImageHashError(parsed.row.meta.imageSourceSha256, PROCESSED_SHA),
    "image_sha256_mismatch",
  );
});

test("a tampered processed file fails the prepared hash check", () => {
  const parsed = parseVlmRow(preparedRow(), 1);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.equal(
    vlmImageHashError(parsed.row.meta.imageSha256, TAMPERED_SHA),
    "image_sha256_mismatch",
  );
});

test("an upload failure is summarised for the admin instead of failing silently", () => {
  const errors = [
    { rowIndex: 1, reason: "invalid_turns", detail: null },
    {
      rowIndex: 2,
      reason: "storage_failed",
      detail: "The storage request returned 520.",
    },
  ];

  assert.equal(
    vlmUploadFailureSummary(
      [{ rowIndex: 1, reason: "invalid_turns", detail: null }],
      1,
    ),
    null,
  );
  assert.equal(
    vlmUploadFailureSummary(errors.slice(1), 0),
    "1 image could not be prepared or uploaded. First: row 2, storage_failed (The storage request returned 520.).",
  );
  assert.equal(
    vlmUploadFailureSummary(
      [
        ...errors.slice(0, 1),
        errors[1],
        { rowIndex: 3, reason: "image_decode_failed", detail: null },
      ],
      1,
    ),
    "2 images could not be prepared or uploaded. First: row 2, storage_failed (The storage request returned 520.).",
  );
});

test("a chunk with no samples and an upload failure must not advance", () => {
  assert.equal(vlmChunkUploadFailed(0, 1), true);
  assert.equal(vlmChunkUploadFailed(0, 0), false);
  assert.equal(vlmChunkUploadFailed(1, 1), false);
});
