import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyVlmDraft } from "./validate";
import type { VlmEnglish } from "./types";
import {
  buildVlmSubmission,
  deriveVlmTranslationSource,
  seedVlmDraftFromMachine,
  vlmClaimAdvanced,
  vlmEditDistance,
  vlmTurnComplete,
} from "./workspace";

const SOURCE: VlmEnglish = {
  turns: [
    { role: "user", content: "<image>\nWhat is this?" },
    { role: "assistant", content: "A market street." },
  ],
};

const KHOWAR = "دا یو بازار دی";
const KHOWAR_QUESTION = "دا څه دي؟";

function completeDraft() {
  const draft = emptyVlmDraft(SOURCE);
  draft.turns[0].parts[2] = KHOWAR_QUESTION;
  draft.turns[1].parts[0] = KHOWAR;
  return draft;
}

test("edit distance is exact and ignores whitespace-only changes", () => {
  assert.equal(vlmEditDistance("kitten", "sitting"), 3);
  assert.equal(vlmEditDistance("دا  متن", "دا متن"), 0);
  assert.equal(vlmEditDistance("", "abc"), 3);
  assert.equal(vlmEditDistance("abc", ""), 3);
  assert.equal(vlmEditDistance("same", "same"), 0);
});

test("no draft means human, a changed draft is ai_draft_edited", () => {
  assert.deepEqual(deriveVlmTranslationSource(null, KHOWAR), {
    ok: true,
    source: "human",
    editDistance: 0,
  });

  const edited = deriveVlmTranslationSource("دا بازار دی", KHOWAR);
  assert.equal(edited.ok, true);
  if (!edited.ok) return;
  assert.equal(edited.source, "ai_draft_edited");
  assert.ok(edited.editDistance > 0);
});

test("an unchanged machine draft is rejected instead of labelled human", () => {
  const result = deriveVlmTranslationSource(`  ${KHOWAR}  `, KHOWAR);

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "draft_unchanged");
  assert.equal(result.editDistance, 0);
});

test("a complete draft keeps the token and records the draft per turn", () => {
  const draft = completeDraft();
  draft.machineDrafts[1] = "دا یو بازار";

  const result = buildVlmSubmission(SOURCE, draft);
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.turns[0].content, `<image>\n${KHOWAR_QUESTION}`);
  assert.equal(result.turns[0].draft, null);
  assert.equal(result.turns[1].content, KHOWAR);
  assert.equal(result.turns[1].draft, "دا یو بازار");
});

test("submit refuses an empty turn and a changed token slot", () => {
  const missing = completeDraft();
  missing.turns[1].parts[0] = " ";
  const empty = buildVlmSubmission(SOURCE, missing);
  assert.equal(empty.ok, false);
  if (empty.ok) return;
  assert.equal(empty.code, "empty_part");
  assert.equal(empty.turnIndex, 1);

  const fixed = completeDraft();
  fixed.turns[0].parts[1] = "edited";
  const changed = buildVlmSubmission(SOURCE, fixed);
  assert.equal(changed.ok, false);
  if (changed.ok) return;
  assert.equal(changed.code, "fixed_part");
  assert.equal(changed.turnIndex, 0);
});

test("submit refuses a changed part count or role order", () => {
  const short = completeDraft();
  short.turns[0].parts = ["<image>"];
  const partCount = buildVlmSubmission(SOURCE, short);
  assert.equal(partCount.ok, false);
  if (partCount.ok) return;
  assert.equal(partCount.code, "part_count");

  const swapped = completeDraft();
  swapped.turns[0].role = "assistant";
  const roleOrder = buildVlmSubmission(SOURCE, swapped);
  assert.equal(roleOrder.ok, false);
  if (roleOrder.ok) return;
  assert.equal(roleOrder.code, "turn_order");
});

test("per-turn completion only counts editable parts", () => {
  const draft = emptyVlmDraft(SOURCE);
  assert.equal(vlmTurnComplete(SOURCE, draft, 0), false);
  assert.equal(vlmTurnComplete(SOURCE, draft, 1), false);

  draft.turns[0].parts[2] = KHOWAR_QUESTION;
  assert.equal(vlmTurnComplete(SOURCE, draft, 0), true);
  assert.equal(vlmTurnComplete(SOURCE, draft, 1), false);

  assert.equal(vlmTurnComplete(SOURCE, draft, 9), false);
});

test("skip advanced only when the item id changes or the queue is empty", () => {
  assert.equal(vlmClaimAdvanced("a", "b"), true);
  assert.equal(vlmClaimAdvanced("a", null), true);
  assert.equal(vlmClaimAdvanced("a", "a"), false);
});

test("a machine draft fills an empty turn and keeps the token in the draft", () => {
  const draft = emptyVlmDraft(SOURCE);
  draft.machineDrafts[0] = KHOWAR_QUESTION;
  draft.machineDrafts[1] = KHOWAR;

  const seeded = seedVlmDraftFromMachine(SOURCE, draft);
  assert.equal(seeded.turns[0].parts[2], KHOWAR_QUESTION);
  assert.equal(seeded.turns[1].parts[0], KHOWAR);
  assert.equal(seeded.machineDrafts[0], `<image>\n${KHOWAR_QUESTION}`);

  const built = buildVlmSubmission(SOURCE, seeded);
  assert.equal(built.ok, false);
  if (built.ok) return;
  assert.equal(built.code, "draft_unchanged");
});

test("a machine draft never overwrites typed text", () => {
  const draft = completeDraft();
  draft.machineDrafts[1] = "دا بل بازار دی";

  const seeded = seedVlmDraftFromMachine(SOURCE, draft);
  assert.equal(seeded.turns[1].parts[0], KHOWAR);
});
