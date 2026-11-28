import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildLlavaRow,
  countWords,
  emptyReport,
  filterGroupPairs,
  filteredTurnCount,
  groupPixmoRows,
  imageOutputName,
  isHttpsUrl,
  reportToText,
  sha256Matches,
  type PrepFilters,
  type PrepSourceRow,
} from "./prep-vlm";

const filters: PrepFilters = {
  maxQuestionWords: 30,
  maxAnswerWords: 80,
  maxPairs: 10,
};

function row(overrides: Partial<PrepSourceRow> = {}): PrepSourceRow {
  return {
    rowId: "1",
    imageUrl: "https://example.test/a.jpg",
    imageSha256: "a".repeat(64),
    question: "What is this?",
    answer: "A test image.",
    ...overrides,
  };
}

test("groups rows by image URL and keeps first-seen order", () => {
  const groups = groupPixmoRows([
    row({ rowId: "1" }),
    row({ rowId: "2", question: "And this?" }),
    row({ rowId: "3", imageUrl: "https://example.test/b.jpg" }),
  ]);

  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].rowIds, ["1", "2"]);
  assert.equal(groups[0].pairs.length, 2);
  assert.equal(groups[1].rowIds[0], "3");
});

test("drops empty and over-long pairs with separate counts", () => {
  const groups = groupPixmoRows([
    row({ rowId: "1", question: "one two three", answer: "short answer" }),
    row({ rowId: "2", question: "   ", answer: "answer" }),
    row({ rowId: "3", question: "question", answer: "   " }),
    row({
      rowId: "4",
      question: "one two three four",
      answer: "answer",
    }),
    row({
      rowId: "5",
      question: "question",
      answer: "one two three four five six",
    }),
  ]);

  const result = filterGroupPairs(groups[0], filters);
  assert.deepEqual(
    result.pairs.map((pair) => pair.rowId),
    ["1", "4", "5"],
  );
  assert.equal(result.dropped.empty_question, 1);
  assert.equal(result.dropped.empty_answer, 1);
  assert.equal(result.dropped.question_words, 0);
  assert.equal(result.dropped.answer_words, 0);
  assert.equal(filteredTurnCount(result), 2);
});

test("enforces the question and answer word caps", () => {
  const longQuestion = Array.from({ length: 31 }, (_, index) => `w${index}`).join(" ");
  const longAnswer = Array.from({ length: 81 }, (_, index) => `a${index}`).join(" ");
  const groups = groupPixmoRows([
    row({ rowId: "1", question: longQuestion }),
    row({ rowId: "2", answer: longAnswer }),
    row({ rowId: "3" }),
  ]);

  const result = filterGroupPairs(groups[0], filters);
  assert.equal(result.dropped.question_words, 1);
  assert.equal(result.dropped.answer_words, 1);
  assert.equal(result.pairs.length, 1);
  assert.equal(countWords(longQuestion), 31);
});

test("caps pairs per image and reports the dropped count", () => {
  const rows = Array.from({ length: 12 }, (_, index) =>
    row({ rowId: String(index + 1) }),
  );
  const groups = groupPixmoRows(rows);
  const result = filterGroupPairs(groups[0], { ...filters, maxPairs: 10 });

  assert.equal(result.pairs.length, 10);
  assert.equal(result.capDropped, 2);
});

test("writes one LLaVA row with the image only on the first user turn", () => {
  const groups = groupPixmoRows([
    row({ rowId: "7", question: "First?" }),
    row({ rowId: "8", question: "Second?" }),
  ]);
  const processedSha = "b".repeat(64);
  const output = buildLlavaRow({
    group: groups[0],
    imagePath: "images/aaaaaaaaaa_0001.webp",
    imageSha256: processedSha,
    pairs: groups[0].pairs,
  });

  assert.equal(output.id, "pixmo-7");
  assert.equal(output.image, "images/aaaaaaaaaa_0001.webp");
  assert.deepEqual(output.source_row_ids, ["7", "8"]);
  assert.equal(output.image_source_sha256, "a".repeat(64));
  assert.equal(output.image_sha256, processedSha);
  assert.notEqual(output.image_sha256, output.image_source_sha256);
  assert.equal(output.license, "ODC-BY-1.0");

  const conversations = output.conversations as Array<{
    from: string;
    value: string;
  }>;
  assert.equal(conversations[0].from, "human");
  assert.match(conversations[0].value, /^<image>\n/);
  assert.equal(conversations[1].from, "gpt");
  assert.equal(conversations[2].value, "Second?");
  assert.doesNotMatch(conversations[2].value, /<image>/);
});

test("naming is stable and short enough for a six digit import row", () => {
  const name = imageOutputName("sha256:ABCDEF1234567890", 1);
  assert.equal(name, "images/abcdef1234_0001.webp");
  assert.equal(imageOutputName("sha256:ABCDEF1234567890", 1), name);
});

test("https and sha checks reject unsafe input", () => {
  assert.equal(isHttpsUrl("https://example.test/a.jpg"), true);
  assert.equal(isHttpsUrl("http://example.test/a.jpg"), false);
  assert.equal(isHttpsUrl("file:///tmp/a.jpg"), false);
  assert.equal(sha256Matches("ABC", "abc"), true);
  assert.equal(sha256Matches("abc", "abd"), false);
  assert.equal(sha256Matches(null, "abc"), true);
});

test("the report counts add up and contains no URLs", () => {
  const report = emptyReport();
  report.rowsRead = 12;
  report.groupsSeen = 4;
  report.groupsKept = 2;
  report.groupsDropped = 2;
  report.deadLinks = 1;
  report.shaMismatches = 1;

  const text = reportToText(report);
  assert.match(text, /Rows read: 12/);
  assert.match(text, /Samples kept: 2/);
  assert.doesNotMatch(text, /https?:/);
});
