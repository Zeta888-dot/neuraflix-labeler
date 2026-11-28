import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { conversationHashSource, normalizeWhitespace } from "../khowar";
import { isSha256Hex, vlmEnglishHash, vlmHashSource, vlmImageKey } from "./hash";
import type { VlmTurn } from "./types";

const SHA = "a".repeat(64);
const OTHER_SHA = "b".repeat(64);
const TURNS: VlmTurn[] = [
  { role: "user", content: "<image>\nWhat is this?" },
  { role: "assistant", content: "A market street." },
];

test("image key prefers the source sha256 and lowercases it", () => {
  assert.equal(
    vlmImageKey({ imageSourceSha256: SHA.toUpperCase(), imageRef: "images/a.webp" }),
    `sha256:${SHA}`,
  );
});

test("image key falls back to the normalized reference", () => {
  assert.equal(
    vlmImageKey({ imageSourceSha256: null, imageRef: "  images/A.webp " }),
    "ref:images/a.webp",
  );
  assert.equal(
    vlmImageKey({ imageSourceSha256: "not-a-hash", imageRef: "images/a.webp" }),
    "ref:images/a.webp",
  );
});

test("sha256 detection only accepts 64 hex characters", () => {
  assert.equal(isSha256Hex(SHA), true);
  assert.equal(isSha256Hex(SHA.toUpperCase()), true);
  assert.equal(isSha256Hex("abc"), false);
  assert.equal(isSha256Hex(null), false);
});

test("hash source is the image key, a blank line, then the turns", () => {
  const source = vlmHashSource(`sha256:${SHA}`, TURNS);

  assert.equal(source, `sha256:${SHA}\n\n${conversationHashSource(TURNS)}`);
  assert.match(source, /\n\nuser\n<image> What is this\?/);
});

test("hash source normalizes whitespace the way the SQL helper does", () => {
  const spaced = vlmHashSource(" ref: images/  a.webp ", [
    { role: "user", content: "  What   is\nthis? " },
    { role: "assistant", content: " A  street. " },
  ]);

  assert.equal(
    spaced,
    `${normalizeWhitespace(" ref: images/  a.webp ")}\n\nuser\nWhat is this?\n\nassistant\nA street.`,
  );
});

test("different images give different hashes for the same turns", async () => {
  const left = await vlmEnglishHash(vlmImageKey({ imageSourceSha256: SHA, imageRef: "a" }), TURNS);
  const right = await vlmEnglishHash(
    vlmImageKey({ imageSourceSha256: OTHER_SHA, imageRef: "a" }),
    TURNS,
  );

  assert.notEqual(left, right);
});

test("turn order changes the hash", async () => {
  const key = vlmImageKey({ imageSourceSha256: SHA, imageRef: "a" });
  const reversed = [...TURNS].reverse();

  assert.notEqual(await vlmEnglishHash(key, TURNS), await vlmEnglishHash(key, reversed));
});

test("vlmEnglishHash is sha256 of the hash source", async () => {
  const key = vlmImageKey({ imageSourceSha256: SHA, imageRef: "a" });
  const expected = createHash("sha256").update(vlmHashSource(key, TURNS)).digest("hex");

  assert.equal(await vlmEnglishHash(key, TURNS), expected);
  assert.match(await vlmEnglishHash(key, TURNS), /^[0-9a-f]{64}$/);
});
