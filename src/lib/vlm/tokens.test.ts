import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alreadyKhowar,
  composeTurn,
  countEditableParts,
  emptyPartValues,
  isEditablePart,
  splitParts,
  tokenSequence,
  tokensMatch,
} from "./tokens";

const KHOWAR = "دا څه دي؟";
const PROMPT = "دا انځور بیان کړئ.";

test("splits text around a token and keeps every separator", () => {
  const parts = splitParts("Look at <image>\nWhat is this?");

  assert.deepEqual(
    parts.map((part) => [part.kind, part.value]),
    [
      ["text", "Look at "],
      ["token", "<image>"],
      ["text", "\nWhat is this?"],
    ],
  );
});

test("keeps empty text parts so a turn rebuilds byte for byte", () => {
  const parts = splitParts("<image>");

  assert.equal(parts.length, 3);
  assert.deepEqual(parts[0], { kind: "text", value: "" });
  assert.deepEqual(parts[1], { kind: "token", value: "<image>" });
  assert.deepEqual(parts[2], { kind: "text", value: "" });
});

test("a turn without tokens is one text part", () => {
  const parts = splitParts("Plain question");

  assert.deepEqual(parts, [{ kind: "text", value: "Plain question" }]);
  assert.deepEqual(tokenSequence(parts), []);
});

test("finds several tokens in order", () => {
  const parts = splitParts("<image> and <|endoftext|> and </s>");

  assert.deepEqual(tokenSequence(parts), ["<image>", "<|endoftext|>", "</s>"]);
});

test("tells editable text from tokens, blanks and Khowar", () => {
  const parts = splitParts(`<image>\n${PROMPT}`);

  assert.equal(isEditablePart(parts[0]), false);
  assert.equal(isEditablePart(parts[1]), false);
  assert.equal(isEditablePart(parts[2]), false);
  assert.equal(countEditableParts(parts), 0);

  const english = splitParts("<image>\nDescribe this image.");
  assert.equal(isEditablePart(english[2]), true);
  assert.equal(countEditableParts(english), 1);
});

test("recognizes text that is already Khowar", () => {
  assert.equal(alreadyKhowar(PROMPT), true);
  assert.equal(alreadyKhowar(KHOWAR), true);
  assert.equal(alreadyKhowar("Describe the image."), false);
  assert.equal(alreadyKhowar(""), false);
});

test("composes a turn with the token in its exact place", () => {
  const parts = splitParts("<image>\nWhat is this?");
  const values = emptyPartValues(parts);
  values[2] = KHOWAR;

  assert.equal(composeTurn(parts, values), `<image>\n${KHOWAR}`);
});

test("refuses to write into a fixed token slot", () => {
  const parts = splitParts("<image>\nWhat is this?");
  const values = emptyPartValues(parts);
  values[0] = "x";
  values[2] = KHOWAR;

  assert.equal(composeTurn(parts, values), null);
});

test("refuses a slot count that does not match the parts", () => {
  const parts = splitParts("<image>\nWhat is this?");

  assert.equal(composeTurn(parts, []), null);
});

test("compares token sequences and catches edits", () => {
  const english = splitParts("<image>\nWhat is this?");

  assert.equal(tokensMatch(english, `<image>\n${KHOWAR}`), true);
  assert.equal(tokensMatch(english, KHOWAR), false);
  assert.equal(tokensMatch(english, `<image><image>\n${KHOWAR}`), false);
  assert.equal(tokensMatch(english, `<|endoftext|>\n${KHOWAR}`), false);
});

test("token text is matched the same way the SQL helper joins it", () => {
  const parts = splitParts("<image> and <image>");

  assert.equal(tokenSequence(parts).join("|"), "<image>|<image>");
});
