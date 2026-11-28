import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composeVlmTurns,
  countVlmParts,
  emptyVlmDraft,
  validateVlmDraft,
  vlmProgress,
  vlmTurnParts,
} from "./validate";
import type { VlmEnglish } from "./types";

const KHOWAR = "دا څه دي؟";
const KHOWAR_TWO = "دا یو بازار دی";
const PROMPT = "دا انځور بیان کړئ.";

const SOURCE: VlmEnglish = {
  turns: [
    { role: "user", content: "<image>\nWhat is this?" },
    { role: "assistant", content: "A market street." },
  ],
};

function draftFor(source: VlmEnglish) {
  return emptyVlmDraft(source);
}

test("an empty draft has one slot per part, including tokens", () => {
  const draft = draftFor(SOURCE);

  assert.equal(draft.turns.length, 2);
  assert.deepEqual(draft.turns[0].parts, ["", "", ""]);
  assert.deepEqual(draft.turns[1].parts, [""]);
  assert.equal(vlmTurnParts(SOURCE.turns[0]).length, 3);
});

test("counts only editable parts", () => {
  assert.equal(countVlmParts(SOURCE), 2);
});

test("accepts a complete translation and rebuilds the turns", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts[2] = KHOWAR;
  draft.turns[1].parts[0] = KHOWAR_TWO;

  const result = validateVlmDraft(SOURCE, draft);

  assert.equal(result.success, true);
  if (!result.success) return;

  assert.deepEqual(result.turns, [
    { role: "user", content: `<image>\n${KHOWAR}` },
    { role: "assistant", content: KHOWAR_TWO },
  ]);
  assert.deepEqual(result.warnings, []);
});

test("reports a missing field on its own part", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts[2] = KHOWAR;

  const result = validateVlmDraft(SOURCE, draft);

  assert.equal(result.success, false);
  if (result.success) return;

  assert.equal(result.errors.form, null);
  assert.ok(result.errors.parts["1:0"]);
  assert.equal(result.errors.parts["0:2"], undefined);
});

test("rejects Latin text in a slot", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts[2] = "What is this?";
  draft.turns[1].parts[0] = KHOWAR_TWO;

  const result = validateVlmDraft(SOURCE, draft);

  assert.equal(result.success, false);
  if (result.success) return;
  assert.match(result.errors.parts["0:2"] ?? "", /Perso-Arabic|Latin/);
});

test("rejects text written into a token slot", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts[1] = "<image>";
  draft.turns[0].parts[2] = KHOWAR;
  draft.turns[1].parts[0] = KHOWAR_TWO;

  const result = validateVlmDraft(SOURCE, draft);

  assert.equal(result.success, false);
  if (result.success) return;
  assert.match(result.errors.parts["0:1"] ?? "", /fixed/i);
});

test("a prompt that is already Khowar stays locked and is copied as is", () => {
  const source: VlmEnglish = {
    turns: [
      { role: "user", content: `<image>\n${PROMPT}` },
      { role: "assistant", content: "A market street." },
    ],
  };
  const draft = draftFor(source);
  draft.turns[1].parts[0] = KHOWAR_TWO;

  const result = validateVlmDraft(source, draft);

  assert.equal(result.success, true);
  if (!result.success) return;

  assert.equal(result.turns[0].content, `<image>\n${PROMPT}`);
  assert.equal(result.turns[1].content, KHOWAR_TWO);
  assert.equal(countVlmParts(source), 1);
});

test("a locked part must stay empty", () => {
  const source: VlmEnglish = {
    turns: [
      { role: "user", content: `<image>\n${PROMPT}` },
      { role: "assistant", content: "A market street." },
    ],
  };
  const draft = draftFor(source);
  draft.turns[0].parts[2] = KHOWAR;
  draft.turns[1].parts[0] = KHOWAR_TWO;

  const result = validateVlmDraft(source, draft);

  assert.equal(result.success, false);
  if (result.success) return;
  assert.match(result.errors.parts["0:2"] ?? "", /fixed/i);
});

test("rejects a changed part count or role order", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts.pop();

  const result = validateVlmDraft(SOURCE, draft);

  assert.equal(result.success, false);
  if (result.success) return;
  assert.match(result.errors.form ?? "", /fields changed/i);
});

test("progress counts filled editable parts and complete turns", () => {
  const draft = draftFor(SOURCE);

  let progress = vlmProgress(SOURCE, draft);
  assert.deepEqual(progress, { filled: 0, total: 2, turnsComplete: 0, percent: 0 });

  draft.turns[0].parts[2] = KHOWAR;
  progress = vlmProgress(SOURCE, draft);
  assert.deepEqual(progress, { filled: 1, total: 2, turnsComplete: 1, percent: 50 });

  draft.turns[1].parts[0] = KHOWAR_TWO;
  progress = vlmProgress(SOURCE, draft);
  assert.equal(progress.filled, 2);
  assert.equal(progress.turnsComplete, 2);
  assert.equal(progress.percent, 100);
});

test("composeVlmTurns refuses an incomplete draft", () => {
  const draft = draftFor(SOURCE);
  draft.turns[0].parts[2] = KHOWAR;

  assert.equal(composeVlmTurns(SOURCE, draft), null);

  draft.turns[1].parts[0] = KHOWAR_TWO;
  const turns = composeVlmTurns(SOURCE, draft);

  assert.deepEqual(turns, [
    { role: "user", content: `<image>\n${KHOWAR}` },
    { role: "assistant", content: KHOWAR_TWO },
  ]);
});

test("empty draft keeps multi turn boundaries", () => {
  const source: VlmEnglish = {
    turns: [
      { role: "user", content: "<image>\nFirst question?" },
      { role: "assistant", content: "First answer." },
      { role: "user", content: "Second question?" },
      { role: "assistant", content: "Second answer." },
    ],
  };
  const draft = draftFor(source);

  assert.equal(draft.turns.length, 4);
  assert.equal(countVlmParts(source), 4);
  assert.deepEqual(
    draft.turns.map((turn) => turn.role),
    ["user", "assistant", "user", "assistant"],
  );
});
