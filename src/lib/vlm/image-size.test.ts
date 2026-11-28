import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSafeSourceImage,
  vlmTargetSize,
  VLM_MAX_SOURCE_PIXELS,
} from "./image-size";

test("keeps a small image unchanged", () => {
  assert.deepEqual(vlmTargetSize(800, 600, 1024), {
    width: 800,
    height: 600,
    scale: 1,
  });
});

test("scales the long edge to 1024 and keeps the aspect ratio", () => {
  const size = vlmTargetSize(4000, 3000, 1024);
  assert.ok(size);
  assert.equal(size.width, 1024);
  assert.equal(size.height, 768);
  assert.equal(size.scale, 0.256);
});

test("scales a portrait image on its height", () => {
  const size = vlmTargetSize(800, 2000, 1024);
  assert.ok(size);
  assert.equal(size.width, 410);
  assert.equal(size.height, 1024);
});

test("rejects empty and oversized pixel counts", () => {
  assert.equal(isSafeSourceImage(0, 10), false);
  assert.equal(isSafeSourceImage(10, 0), false);
  assert.equal(isSafeSourceImage(10_000, 10_000), false);
  assert.equal(VLM_MAX_SOURCE_PIXELS, 20_000_000);
});
