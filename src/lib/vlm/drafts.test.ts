import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VLM_DRAFT_SCHEMA_VERSION,
  parseVlmDraftRecord,
} from "./drafts";
import type { VlmEnglish } from "./types";

const SOURCE: VlmEnglish = {
  turns: [
    { role: "user", content: "<image>\nWhat is this?" },
    { role: "assistant", content: "A market street." },
  ],
};

function record(overrides: Record<string, unknown> = {}) {
  return {
    key: "vlm-draft:user:item",
    schemaVersion: VLM_DRAFT_SCHEMA_VERSION,
    userId: "user",
    itemId: "item",
    updatedAt: 1,
    turns: [
      { role: "user", parts: ["", "", "دا څه دي؟"] },
      { role: "assistant", parts: ["دا یو بازار دی"] },
    ],
    machineDrafts: [null, "دا یو بازار"],
    ...overrides,
  };
}

test("parses a matching draft and keeps the machine drafts", () => {
  const draft = parseVlmDraftRecord(record(), SOURCE);

  assert.ok(draft);
  assert.deepEqual(draft.turns[0].parts, ["", "", "دا څه دي؟"]);
  assert.deepEqual(draft.machineDrafts, [null, "دا یو بازار"]);
});

test("a stored record with no text is not restored", () => {
  const empty = record({
    turns: [
      { role: "user", parts: ["", "", ""] },
      { role: "assistant", parts: [""] },
    ],
    machineDrafts: [null, null],
  });

  assert.equal(parseVlmDraftRecord(empty, SOURCE), null);
});

test("rejects a different turn count, role or part count", () => {
  assert.equal(parseVlmDraftRecord(record({ turns: [] }), SOURCE), null);

  const wrongRole = record();
  wrongRole.turns[0].role = "assistant";
  assert.equal(parseVlmDraftRecord(wrongRole, SOURCE), null);

  const wrongParts = record();
  wrongParts.turns[0].parts = ["", ""];
  assert.equal(parseVlmDraftRecord(wrongParts, SOURCE), null);
});

test("rejects an overlong part or machine draft", () => {
  const long = "ا".repeat(4001);
  const part = record();
  part.turns[1].parts[0] = long;
  assert.equal(parseVlmDraftRecord(part, SOURCE), null);

  const draft = record({ machineDrafts: [null, long] });
  assert.equal(parseVlmDraftRecord(draft, SOURCE), null);
});

test("defaults missing machine drafts to null for older records", () => {
  const legacy = record();
  delete (legacy as Record<string, unknown>).machineDrafts;

  const draft = parseVlmDraftRecord(legacy, SOURCE);
  assert.ok(draft);
  assert.deepEqual(draft.machineDrafts, [null, null]);
});

test("rejects an unknown schema version and a non object", () => {
  assert.equal(
    parseVlmDraftRecord(record({ schemaVersion: 2 }), SOURCE),
    null,
  );
  assert.equal(parseVlmDraftRecord("nope", SOURCE), null);
});
