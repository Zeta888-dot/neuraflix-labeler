import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildVlmImageIndex,
  imageExtension,
  resolveVlmImage,
} from "./image-source";

const files = [
  { path: "pixmo-50/images/a.webp", size: 10 },
  { path: "pixmo-50/images/b.jpg", size: 20 },
  { path: "pixmo-50/extra/b.jpg", size: 30 },
  { path: "pixmo-50/images/c.png", size: 40 },
];

test("matches an exact prepared path after removing the selected folder root", () => {
  const index = buildVlmImageIndex(files);
  const match = resolveVlmImage(index, "images/a.webp");
  assert.equal(match.ok, true);
  if (match.ok) assert.equal(match.entry.path, "pixmo-50/images/a.webp");
});

test("matches a base name when it is unique", () => {
  const index = buildVlmImageIndex(files);
  const match = resolveVlmImage(index, "c.png");
  assert.equal(match.ok, true);
  if (match.ok) assert.equal(match.entry.path, "pixmo-50/images/c.png");
});

test("matches a stem and the row id fallback", () => {
  const index = buildVlmImageIndex(files);
  const byStem = resolveVlmImage(index, "images/c");
  assert.equal(byStem.ok, true);

  const byId = resolveVlmImage(index, "missing.webp", "b");
  assert.equal(byId.ok, false);
  if (!byId.ok) assert.equal(byId.reason, "image_ambiguous");

  const idOnly = resolveVlmImage(
    buildVlmImageIndex([{ path: "images/row-7.png" }]),
    "missing-ref",
    "row-7",
  );
  assert.equal(idOnly.ok, true);
});

test("reports an ambiguous base name with both paths", () => {
  const index = buildVlmImageIndex(files);
  const match = resolveVlmImage(index, "b.jpg");
  assert.equal(match.ok, false);
  if (!match.ok) {
    assert.equal(match.reason, "image_ambiguous");
    assert.match(match.detail ?? "", /pixmo-50\/images\/b\.jpg/);
    assert.match(match.detail ?? "", /pixmo-50\/extra\/b\.jpg/);
  }
});

test("reports a missing file and an unsupported extension", () => {
  const index = buildVlmImageIndex(files);
  const missing = resolveVlmImage(index, "images/nope.webp");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, "image_not_found");

  const svg = resolveVlmImage(buildVlmImageIndex([{ path: "images/a.svg" }]), "images/a.svg");
  assert.equal(svg.ok, false);
  if (!svg.ok) assert.equal(svg.reason, "unsupported_image_type");
});

test("extension parsing is case-insensitive and ignores query strings", () => {
  assert.equal(imageExtension("images/A.JPEG"), "jpeg");
  assert.equal(imageExtension("images/a.webp?x=1"), null);
  assert.equal(imageExtension("images/a"), null);
});
