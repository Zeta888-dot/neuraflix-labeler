import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildVlmChunkPreview,
  findVlmRowOffset,
  readVlmRowRange,
  readVlmRowChunk,
  vlmRowsHash,
} from "./chunk-preview";
import type { ByteSource } from "../admin/upload/hash";

function sourceOf(text: string): ByteSource {
  const bytes = new TextEncoder().encode(text);
  return {
    size: bytes.length,
    async read(start, end) {
      return bytes.slice(start, end);
    },
  };
}

function llava(image: string, question: string, answer = "answer"): string {
  return JSON.stringify({
    id: `${image}-row`,
    image,
    conversations: [
      { from: "human", value: `<image>\n${question}` },
      { from: "gpt", value: answer },
    ],
  });
}

test("reads one prepared row per sample and advances the row range", async () => {
  const text = [
    llava("images/a.webp", "First?"),
    llava("images/b.webp", "Second?"),
    llava("images/c.webp", "Third?"),
  ].join("\n");
  const source = sourceOf(text);

  const chunk = await readVlmRowChunk(source, 0, 0, { chunkSamples: 2 });
  assert.equal(chunk.rows.length, 2);
  assert.equal(chunk.startRow, 0);
  assert.equal(chunk.endRow, 2);
  assert.equal(chunk.done, false);

  const next = await readVlmRowChunk(source, chunk.endOffset, chunk.endRow, {
    chunkSamples: 2,
  });
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].rowIndex, 3);
  assert.equal(next.done, true);
});

test("recomputes the saved row range for the resume anchor", async () => {
  const rows = [
    llava("images/a.webp", "First?"),
    llava("images/b.webp", "Second?"),
    llava("images/c.webp", "Third?"),
  ];
  const source = sourceOf(rows.join("\n"));

  const range = await readVlmRowRange(source, 1, 3);
  assert.ok(range);
  assert.equal(range.length, 2);
  assert.equal(range[0].rowIndex, 2);
  assert.equal(range[1].rowIndex, 3);

  const hash = await vlmRowsHash(source, 1, 3);
  assert.ok(hash);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(await vlmRowsHash(source, 1, 5), null);
});

test("never splits a repeated image group at the row cap", async () => {
  const text = [
    llava("images/a.webp", "a1"),
    llava("images/a.webp", "a2"),
    llava("images/a.webp", "a3"),
    llava("images/b.webp", "b1"),
  ].join("\n");
  const source = sourceOf(text);

  const chunk = await readVlmRowChunk(source, 0, 0, {
    chunkSamples: 1,
    maxRows: 1,
  });
  assert.equal(chunk.rows.length, 3);
  assert.equal(chunk.endRow, 3);
  assert.equal(chunk.done, false);

  const preview = await buildVlmChunkPreview(source, 0, 0, {
    chunkSamples: 1,
    maxRows: 1,
  });
  assert.equal(preview.samples.length, 1);
  assert.equal(preview.samples[0].turns.length, 6);
});

test("groups a raw question and answer file into one sample", async () => {
  const rows = [
    { image: "images/a.webp", question: "q1", answer: "a1" },
    { image: "images/a.webp", question: "q2", answer: "a2" },
    { image: "images/b.webp", question: "q3", answer: "a3" },
  ];
  const text = rows.map((row) => JSON.stringify(row)).join("\n");
  const preview = await buildVlmChunkPreview(sourceOf(text), 0, 0, {
    chunkSamples: 2,
  });

  assert.equal(preview.samples.length, 2);
  assert.equal(preview.samples[0].turns.length, 4);
  assert.deepEqual(preview.samples[0].sourceRowIds, ["1", "2"]);
  assert.equal(preview.samples[1].turns.length, 2);
});

test("logs bad rows and still advances when every row is bad", async () => {
  const text = ["not json", "{}", "{\"image\":\"https://x.test/a.jpg\"}"].join("\n");
  const preview = await buildVlmChunkPreview(sourceOf(text), 0, 0, {
    chunkSamples: 20,
  });

  assert.equal(preview.samples.length, 0);
  assert.equal(preview.errors.length, 3);
  assert.equal(preview.done, true);
  assert.equal(preview.endRow, 3);
  assert.ok(preview.contentHash.length === 64);
});

test("finds the offset of a saved row and skips blank lines", async () => {
  const text = [
    llava("images/a.webp", "one"),
    "",
    llava("images/b.webp", "two"),
    "",
    llava("images/c.webp", "three"),
  ].join("\n");
  const source = sourceOf(text);

  const offset = await findVlmRowOffset(source, 2);
  const chunk = await readVlmRowChunk(source, offset, 2, { chunkSamples: 1 });
  assert.equal(chunk.rows[0].rowIndex, 3);
  assert.match(chunk.rows[0].raw, /three/);
});

test("the content hash is stable for the same rows and changes with the text", async () => {
  const one = sourceOf(llava("images/a.webp", "one"));
  const two = sourceOf(llava("images/a.webp", "one"));
  const three = sourceOf(llava("images/a.webp", "different"));

  const first = await buildVlmChunkPreview(one, 0, 0);
  const second = await buildVlmChunkPreview(two, 0, 0);
  const third = await buildVlmChunkPreview(three, 0, 0);

  assert.equal(first.contentHash, second.contentHash);
  assert.notEqual(first.contentHash, third.contentHash);
});
