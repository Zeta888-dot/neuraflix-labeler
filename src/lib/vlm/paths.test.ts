import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bucketObjectPath,
  exportImageFile,
  extensionForMime,
  imageRefBaseName,
  imageRefStem,
  isOwnStoragePath,
  isValidStoragePath,
  isUrlImageRef,
  isUuid,
  localImageFile,
  mimeForExtension,
  normalizeImageRef,
  paddedRowIndex,
  parseStoragePath,
  storageImagePath,
  VLM_BUCKET,
} from "./paths";

const UPLOADER = "11111111-2222-3333-4444-555555555555";
const BATCH = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ITEM = "99999999-8888-7777-6666-555555555555";

test("storage path is uploader, batch, six digit row, extension", () => {
  const path = storageImagePath({
    uploaderId: UPLOADER,
    batchId: BATCH,
    rowIndex: 42,
    ext: "webp",
  });

  assert.equal(path, `${UPLOADER}/${BATCH}/000042.webp`);
  assert.equal(bucketObjectPath(path), `vlm-images/${path}`);
});

test("row index must be a positive integer inside six digits", () => {
  assert.equal(paddedRowIndex(1), "000001");
  assert.throws(() => paddedRowIndex(0));
  assert.throws(() => paddedRowIndex(1_000_000));
  assert.throws(() => paddedRowIndex(1.5));
});

test("storage path needs real uuids", () => {
  assert.throws(() =>
    storageImagePath({ uploaderId: "me", batchId: BATCH, rowIndex: 1, ext: "webp" }),
  );
  assert.throws(() =>
    storageImagePath({ uploaderId: UPLOADER, batchId: "../x", rowIndex: 1, ext: "webp" }),
  );
});

test("parsed storage path round trips", () => {
  const path = storageImagePath({
    uploaderId: UPLOADER,
    batchId: BATCH,
    rowIndex: 7,
    ext: "jpg",
  });
  const parsed = parseStoragePath(path);

  assert.deepEqual(parsed, {
    uploaderId: UPLOADER,
    batchId: BATCH,
    rowIndex: 7,
    ext: "jpg",
  });
});

test("rejects traversal and unexpected names", () => {
  assert.equal(isValidStoragePath("../x/000001.webp"), false);
  assert.equal(isValidStoragePath(`${UPLOADER}/${BATCH}/1.webp`), false);
  assert.equal(isValidStoragePath(`${UPLOADER}/${BATCH}/000001.png`), false);
  assert.equal(isValidStoragePath(`${UPLOADER}/${BATCH}/000001.webp/extra`), false);
  assert.equal(isValidStoragePath(`${UPLOADER}/${BATCH}/000001.webp`), true);
});

test("own path check compares both ids", () => {
  const path = storageImagePath({
    uploaderId: UPLOADER,
    batchId: BATCH,
    rowIndex: 3,
    ext: "webp",
  });

  assert.equal(isOwnStoragePath(path, UPLOADER, BATCH), true);
  assert.equal(isOwnStoragePath(path, UPLOADER, ITEM), false);
  assert.equal(isOwnStoragePath(path, ITEM, BATCH), false);
  assert.equal(isOwnStoragePath("nonsense", UPLOADER, BATCH), false);
});

test("local and export paths use the item id", () => {
  assert.equal(localImageFile(ITEM, "webp"), `${ITEM}/image.webp`);
  assert.equal(exportImageFile(ITEM, "jpg"), `images/${ITEM}.jpg`);
  assert.throws(() => localImageFile("not-a-uuid", "webp"));
});

test("normalizes an image reference without changing case", () => {
  assert.equal(normalizeImageRef(".\\images//A.webp"), "images/A.webp");
  assert.equal(normalizeImageRef("./images/a.webp"), "images/a.webp");
  assert.equal(normalizeImageRef("  images/a.webp  "), "images/a.webp");
  assert.equal(normalizeImageRef("/"), "");
  assert.equal(imageRefBaseName("images/deep/a.webp"), "a.webp");
  assert.equal(imageRefStem("images/deep/a.webp"), "a");
  assert.equal(imageRefStem("a"), "a");
});

test("url image references are recognized", () => {
  assert.equal(isUrlImageRef("https://example.org/a.jpg"), true);
  assert.equal(isUrlImageRef("HTTP://example.org/a.jpg"), true);
  assert.equal(isUrlImageRef("file:///C:/a.jpg"), true);
  assert.equal(isUrlImageRef("images/a.jpg"), false);
});

test("mime and extension helpers agree", () => {
  assert.equal(extensionForMime("image/webp"), "webp");
  assert.equal(extensionForMime("image/jpeg; charset=binary"), "jpg");
  assert.equal(extensionForMime("image/jpg"), "jpg");
  assert.equal(extensionForMime("image/png"), null);
  assert.equal(mimeForExtension("webp"), "image/webp");
  assert.equal(mimeForExtension("jpg"), "image/jpeg");
  assert.equal(VLM_BUCKET, "vlm-images");
  assert.equal(isUuid(UPLOADER), true);
  assert.equal(isUuid("nope"), false);
});
