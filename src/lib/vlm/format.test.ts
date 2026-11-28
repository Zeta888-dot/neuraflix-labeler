import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVlmChunk, buildVlmSamples, parseVlmRow, parseVlmRowRaw } from "./format";
import type { VlmParsedRow } from "./types";

const SHA = "a".repeat(64);

function parse(raw: unknown, rowIndex = 1, maxTurns?: number) {
  const result = parseVlmRow(raw, rowIndex, { maxTurns });
  assert.equal(result.ok, true, result.ok ? "" : `${result.reason}: ${result.detail ?? ""}`);
  if (!result.ok) throw new Error("unreachable");
  return result.row;
}

function errorFor(raw: string, rowIndex = 1, maxTurns?: number) {
  const result = parseVlmRowRaw(raw, rowIndex, { maxTurns });
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("expected a rejected row");
  return result.reason;
}

function llava(overrides: Record<string, unknown> = {}) {
  return {
    id: "x1",
    image: "images/a.jpg",
    conversations: [
      { from: "human", value: "<image>\nWhat is this?" },
      { from: "gpt", value: "A market street." },
    ],
    ...overrides,
  };
}

test("parses a LLaVA row with human and gpt turns", () => {
  const row = parse(llava());

  assert.equal(row.imageRef, "images/a.jpg");
  assert.equal(row.meta.sourceItemId, "x1");
  assert.equal(row.kind, "qa");
  assert.deepEqual(row.turns, [
    { role: "user", content: "<image>\nWhat is this?" },
    { role: "assistant", content: "A market street." },
  ]);
});

test("parses a question and answer row", () => {
  const row = parse({ image: "images/b.jpg", question: "What colour?", answer: "Blue." });

  assert.deepEqual(row.turns.map((turn) => turn.role), ["user", "assistant"]);
  assert.equal(row.turns[0].content, "What colour?");
});

test("parses a turns or messages row", () => {
  const row = parse({
    image: "images/c.jpg",
    messages: [
      { role: "user", content: "Who is this?" },
      { role: "assistant", content: "A child." },
    ],
  });

  assert.equal(row.turns[1].content, "A child.");
});

test("synthesizes the Khowar caption prompt from the setting", () => {
  const row = parse(
    { image: "images/d.jpg", caption: "A market street in the morning." },
    1,
  );

  assert.equal(row.kind, "caption");
  assert.equal(row.turns[0].content, "<image>\nدا انځور بیان کړئ.");

  const custom = parseVlmRow(
    { image: "images/d.jpg", caption: "A market street." },
    2,
    { captionPrompt: "دا عکس تشریح کړئ." },
  );
  assert.equal(custom.ok, true);
  if (!custom.ok) return;
  assert.equal(custom.row.turns[0].content, "<image>\nدا عکس تشریح کړئ.");
});

test("carries the source metadata and normalizes row ids to strings", () => {
  const fileSha = "b".repeat(64);
  const row = parse({
    ...llava(),
    source_name: "Ai2 PixMo-AskModelAnything",
    source_row_ids: [12, "13", 12],
    image_url: "https://example.org/a.jpg",
    image_source_sha256: SHA.toUpperCase(),
    image_sha256: fileSha.toUpperCase(),
    license: "ODC-BY-1.0",
    attribution: "Ai2 PixMo-AskModelAnything",
  });

  assert.equal(row.meta.sourceName, "Ai2 PixMo-AskModelAnything");
  assert.deepEqual(row.meta.sourceRowIds, ["12", "13"]);
  assert.equal(row.meta.imageUrl, "https://example.org/a.jpg");
  assert.equal(row.meta.imageSourceSha256, SHA);
  assert.equal(row.meta.imageSha256, fileSha);
  assert.equal(row.meta.license, "ODC-BY-1.0");
  assert.equal(row.meta.attribution, "Ai2 PixMo-AskModelAnything");
});

test("refuses an https image, a missing image and several images", () => {
  assert.equal(errorFor(JSON.stringify(llava({ image: "https://example.org/a.jpg" }))), "image_url_not_supported");
  assert.equal(errorFor(JSON.stringify({ conversations: [] })), "missing_image");
  assert.equal(
    errorFor(JSON.stringify(llava({ image: undefined, images: ["a.jpg", "b.jpg"] }))),
    "multiple_images",
  );
});

test("accepts a single entry images array", () => {
  const row = parse(llava({ image: undefined, images: ["images/e.jpg"] }));

  assert.equal(row.imageRef, "images/e.jpg");
});

test("rejects bad roles, odd turns and odd order", () => {
  assert.equal(
    errorFor(
      JSON.stringify({
        image: "a.jpg",
        conversations: [
          { from: "system", value: "x" },
          { from: "gpt", value: "y" },
        ],
      }),
    ),
    "invalid_role",
  );

  assert.equal(
    errorFor(
      JSON.stringify({
        image: "a.jpg",
        conversations: [
          { from: "human", value: "x" },
          { from: "gpt", value: "y" },
          { from: "human", value: "z" },
        ],
      }),
    ),
    "must_end_assistant",
  );

  assert.equal(
    errorFor(
      JSON.stringify({
        image: "a.jpg",
        conversations: [
          { from: "gpt", value: "x" },
          { from: "human", value: "y" },
        ],
      }),
    ),
    "roles_not_alternating",
  );
});

test("rejects an empty question, empty caption and empty value", () => {
  assert.equal(errorFor(JSON.stringify({ image: "a.jpg", question: " ", answer: "x" })), "empty_question");
  assert.equal(errorFor(JSON.stringify({ image: "a.jpg", caption: " " })), "empty_caption");
  assert.equal(
    errorFor(
      JSON.stringify({
        image: "a.jpg",
        conversations: [
          { from: "human", value: "x" },
          { from: "gpt", value: " " },
        ],
      }),
    ),
    "missing_content",
  );
});

test("rejects malformed json, empty lines and non objects", () => {
  assert.equal(errorFor("{oops"), "invalid_json");
  assert.equal(errorFor("  "), "empty_row");
  assert.equal(errorFor("[1,2,3]"), "not_an_object");
  assert.equal(errorFor(JSON.stringify({ image: "a.jpg", question: "q" })), "empty_answer");
});

test("rejects an invalid source sha256 and overlong source fields", () => {
  assert.equal(errorFor(JSON.stringify(llava({ image_sha256: "abc" }))), "invalid_image_sha256");
  assert.equal(
    errorFor(JSON.stringify(llava({ image_source_sha256: "abc" }))),
    "invalid_image_sha256",
  );
  assert.equal(
    errorFor(JSON.stringify(llava({ source_name: "x".repeat(161) }))),
    "source_too_long",
  );
  assert.equal(
    errorFor(JSON.stringify(llava({ source_row_ids: Array.from({ length: 201 }, (_, index) => index) }))),
    "source_row_ids_too_long",
  );
});

test("honours the max turn cap for a single row", () => {
  const long = {
    image: "a.jpg",
    conversations: [
      { from: "human", value: "q1" },
      { from: "gpt", value: "a1" },
      { from: "human", value: "q2" },
      { from: "gpt", value: "a2" },
    ],
  };

  assert.equal(errorFor(JSON.stringify(long), 1, 2), "too_many_turns");
  assert.equal(parse(long, 1, 4).turns.length, 4);
});

function row(
  question: string,
  answer: string,
  rowIndex: number,
  extra: { imageRef?: string } = {},
): VlmParsedRow {
  return {
    rowIndex,
    imageRef: extra.imageRef ?? "images/same.jpg",
    meta: {
      sourceName: "Ai2 PixMo-AskModelAnything",
      sourceRowIds: [String(rowIndex)],
      sourceItemId: null,
      imageUrl: null,
      imageSha256: null,
      imageSourceSha256: null,
      license: "ODC-BY-1.0",
      attribution: "Ai2 PixMo-AskModelAnything",
    },
    turns: [
      { role: "user", content: question },
      { role: "assistant", content: answer },
    ],
    kind: "qa",
  };
}

test("groups several question and answer rows into one many turn sample", () => {
  const rows: VlmParsedRow[] = [
    row("q1", "a1", 1),
    row("q2", "a2", 2),
    row("q3", "a3", 3),
  ];

  const { samples, errors } = buildVlmSamples(rows);

  assert.equal(errors.length, 0);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].turns.length, 6);
  assert.deepEqual(samples[0].sourceRowIds, ["1", "2", "3"]);
  assert.equal(samples[0].rowIndex, 1);
});

test("groups by the source sha256 even when the file path differs", () => {
  const left = row("q1", "a1", 1);
  left.meta.imageSourceSha256 = SHA;
  const right = row("q2", "a2", 2, { imageRef: "other/name.jpg" });
  right.meta.imageSourceSha256 = SHA;

  const { samples } = buildVlmSamples([left, right]);

  assert.equal(samples.length, 1);
  assert.equal(samples[0].imageRef, "images/same.jpg");
  assert.equal(samples[0].turns.length, 4);
});

test("keeps different images apart", () => {
  const left = row("q1", "a1", 1);
  const right = row("q1", "a1", 2, { imageRef: "images/other.jpg" });

  const { samples } = buildVlmSamples([left, right]);

  assert.equal(samples.length, 2);
  assert.equal(samples[0].turns.length, 2);
});

test("drops pairs past the turn cap and reports the row", () => {
  const rows = [row("q1", "a1", 1), row("q2", "a2", 2)];

  const { samples, errors } = buildVlmSamples(rows, { maxTurns: 2 });

  assert.equal(samples.length, 1);
  assert.equal(samples[0].turns.length, 2);
  assert.deepEqual(errors, [
    {
      rowIndex: 2,
      reason: "group_turn_limit",
      detail: "Image images/same.jpg is capped at 2 turns",
    },
  ]);
});

test("an identical repeated pair is skipped once and reported", () => {
  const rows = [row("q1", "a1", 1), row("q1", "a1", 2)];

  const { samples, errors } = buildVlmSamples(rows);

  assert.equal(samples.length, 1);
  assert.equal(samples[0].turns.length, 2);
  assert.deepEqual(errors, [
    { rowIndex: 2, reason: "duplicate_row", detail: "Repeated pair for image images/same.jpg" },
  ]);
});

test("parses and groups a chunk of raw rows, sorted errors", () => {
  const raws = [
    { rowIndex: 1, raw: JSON.stringify(llava()) },
    { rowIndex: 2, raw: "not json" },
    {
      rowIndex: 3,
      raw: JSON.stringify({
        image: "images/f.jpg",
        question: "q2",
        answer: "a2",
        source_name: "Ai2 PixMo-AskModelAnything",
      }),
    },
    { rowIndex: 4, raw: JSON.stringify(llava({ image: "https://example.org/x.jpg" })) },
  ];

  const { samples, errors } = buildVlmChunk(raws);

  assert.deepEqual(errors.map((error) => [error.rowIndex, error.reason]), [
    [2, "invalid_json"],
    [4, "image_url_not_supported"],
  ]);
  assert.equal(samples.length, 2);
  assert.equal(samples[0].imageRef, "images/a.jpg");
  assert.equal(samples[1].meta.sourceName, "Ai2 PixMo-AskModelAnything");
});

test("merges missing provenance across grouped rows", () => {
  const first = row("q1", "a1", 1);
  first.meta.sourceName = null;
  first.meta.license = null;
  const second = row("q2", "a2", 2);
  second.meta.sourceItemId = "pixmo-1";

  const { samples } = buildVlmSamples([first, second]);

  assert.equal(samples[0].meta.sourceName, "Ai2 PixMo-AskModelAnything");
  assert.equal(samples[0].meta.license, "ODC-BY-1.0");
  assert.equal(samples[0].meta.sourceItemId, "pixmo-1");
});

test("a caption row becomes a caption sample", () => {
  const caption = parse({
    image: "images/cap.jpg",
    caption: "A market street in the morning.",
  });

  const { samples } = buildVlmSamples([caption]);

  assert.equal(samples[0].kind, "caption");
  assert.equal(samples[0].turns[0].content, "<image>\nدا انځور بیان کړئ.");
});

test("rows that disagree about the sample kind are reported", () => {
  const first = row("q1", "a1", 1);
  const second = row("q2", "a2", 2);
  second.kind = "caption";

  const { samples, errors } = buildVlmSamples([first, second]);

  assert.equal(samples.length, 1);
  assert.deepEqual(errors.map((error) => [error.rowIndex, error.reason]), [
    [2, "mixed_kind"],
  ]);
});
