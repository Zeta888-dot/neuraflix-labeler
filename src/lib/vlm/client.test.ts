import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseVlmClaimRow,
  vlmPauseMessage,
  vlmRpcError,
} from "./client";

const UPLOADER = "5e8da10c-76bd-4f84-b166-06da40548acd";
const BATCH = "375f70aa-0083-4270-bd66-7fc1965590b5";
const PATH = `${UPLOADER}/${BATCH}/000001.webp`;

function claim(overrides: Record<string, unknown> = {}) {
  return {
    out_item_id: "4cf3025e-b3f3-4e9a-8c28-fef01199b28b",
    out_english: {
      turns: [
        { role: "user", content: "<image>\nWhat is this?" },
        { role: "assistant", content: "A market street." },
      ],
    },
    out_source: "test",
    out_image_path: PATH,
    out_image_width: 800,
    out_image_height: 600,
    out_target_count: 2,
    out_claimed_until: "2026-11-16T12:00:00.000Z",
    out_kind: "caption",
    ...overrides,
  };
}

test("parses a claim row and keeps the sample kind", () => {
  const item = parseVlmClaimRow(claim());
  assert.ok(item);
  assert.equal(item.kind, "caption");
  assert.equal(item.imagePath, PATH);
  assert.equal(item.targetCount, 2);
  assert.equal(item.english.turns.length, 2);
});

test("an absent kind defaults to qa for a V1 function", () => {
  const item = parseVlmClaimRow(claim({ out_kind: undefined }));
  assert.ok(item);
  assert.equal(item.kind, "qa");
});

test("rejects a bad path and a malformed English payload", () => {
  assert.equal(
    parseVlmClaimRow(claim({ out_image_path: "../escape.webp" })),
    null,
  );
  assert.equal(
    parseVlmClaimRow(claim({ out_english: { turns: [] } })),
    null,
  );
  assert.equal(parseVlmClaimRow(claim({ out_english: null })), null);
});

test("pause messages name the reason and what to do", () => {
  assert.match(vlmPauseMessage("database"), /paused by the database/);
  assert.match(vlmPauseMessage("storage"), /storage budget is full/);
  assert.match(vlmPauseMessage("rate"), /submission limit/);
});

test("RPC errors become readable messages with retry", () => {
  assert.equal(vlmRpcError("VLM_PAUSE_DB").code, "VLM_PAUSE_DB");
  assert.match(vlmRpcError("VLM_PAUSE_DB").message, /database pause/);
  assert.equal(vlmRpcError("RATE_LIMIT").code, "RATE_LIMIT");
  assert.match(vlmRpcError("RATE_LIMIT").message, /submission limit/);

  const expired = vlmRpcError("CLAIM_EXPIRED");
  assert.equal(expired.code, "CLAIM_EXPIRED");
  assert.equal(expired.retry, true);
  assert.match(expired.message, /claim expired/);

  const unchanged = vlmRpcError("DRAFT_UNCHANGED");
  assert.equal(unchanged.code, "DRAFT_UNCHANGED");
  assert.equal(unchanged.retry, false);
  assert.match(unchanged.message, /machine draft is unchanged/);

  const script = vlmRpcError("KHOWAR_SCRIPT: turn 2");
  assert.match(script.message, /script check/);

  const fallback = vlmRpcError("something unexpected");
  assert.equal(fallback.code, null);
  assert.equal(fallback.retry, true);
  assert.match(fallback.message, /request failed/);
});
