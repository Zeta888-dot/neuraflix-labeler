import assert from "node:assert/strict";
import { test } from "node:test";
import {
  crc32,
  readZipEntries,
  readZipEntry,
  ZipError,
  type VlmZipEntry,
} from "./zip";

type TestEntry = { path: string; bytes: Uint8Array; method: 0 | 8 };

function u16(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function u32(value: number): number[] {
  return [
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ];
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(
    new CompressionStream("deflate-raw"),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function buildZip(entries: TestEntry[]): Promise<Uint8Array> {
  const localParts: number[] = [];
  const centralParts: number[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.path);
    const compressed = entry.method === 0 ? entry.bytes : await deflate(entry.bytes);
    const crc = crc32(entry.bytes);

    const local = [
      ...u32(0x04034b50),
      ...u16(20),
      ...u16(0),
      ...u16(entry.method),
      ...u16(0),
      ...u16(0),
      ...u32(crc),
      ...u32(compressed.length),
      ...u32(entry.bytes.length),
      ...u16(name.length),
      ...u16(0),
      ...name,
      ...compressed,
    ];
    localParts.push(...local);

    centralParts.push(
      ...u32(0x02014b50),
      ...u16(20),
      ...u16(20),
      ...u16(0),
      ...u16(entry.method),
      ...u16(0),
      ...u16(0),
      ...u32(crc),
      ...u32(compressed.length),
      ...u32(entry.bytes.length),
      ...u16(name.length),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u16(0),
      ...u32(0),
      ...u32(offset),
      ...name,
    );

    offset += local.length;
  }

  const centralOffset = localParts.length;
  const centralSize = centralParts.length;
  const eocd = [
    ...u32(0x06054b50),
    ...u16(0),
    ...u16(0),
    ...u16(entries.length),
    ...u16(entries.length),
    ...u32(centralSize),
    ...u32(centralOffset),
    ...u16(0),
  ];

  return new Uint8Array([...localParts, ...centralParts, ...eocd]);
}

test("reads stored and deflated entries", async () => {
  const stored = new TextEncoder().encode("hello image");
  const deflated = new TextEncoder().encode("a deflated image needs this text");
  const zip = await buildZip([
    { path: "pixmo-50/images/a.webp", bytes: stored, method: 0 },
    { path: "pixmo-50/images/b.jpg", bytes: deflated, method: 8 },
  ]);

  const entries = readZipEntries(zip);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].path, "pixmo-50/images/a.webp");
  assert.equal(entries[0].method, 0);
  assert.equal(entries[1].method, 8);

  assert.deepEqual(await readZipEntry(entries[0], zip), stored);
  assert.deepEqual(await readZipEntry(entries[1], zip), deflated);
});

test("ignores directory entries and normalizes backslashes", async () => {
  const zip = await buildZip([
    { path: "pixmo-50/", bytes: new Uint8Array(0), method: 0 },
    { path: "pixmo-50\\images\\a.webp", bytes: new Uint8Array([1, 2, 3]), method: 0 },
  ]);

  const entries = readZipEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, "pixmo-50/images/a.webp");
  assert.equal(entries[0].name, "a.webp");
});

test("rejects a path that leaves the archive root", async () => {
  const zip = await buildZip([
    { path: "../secret.webp", bytes: new Uint8Array([1]), method: 0 },
  ]);

  assert.throws(
    () => readZipEntries(zip),
    (error: unknown) => error instanceof ZipError && error.code === "unsafe_path",
  );
});

test("rejects a truncated central directory", () => {
  assert.throws(
    () => readZipEntries(new Uint8Array([1, 2, 3])),
    (error: unknown) => error instanceof ZipError && error.code === "not_zip",
  );
});

test("rejects an encrypted entry flag", async () => {
  const zip = await buildZip([
    { path: "images/a.webp", bytes: new Uint8Array([1]), method: 0 },
  ]);
  // Bit 0 of the general purpose flag is at central header offset 8 and local
  // header offset 6. Set both so the reader sees an encrypted entry.
  const centralOffset = zip.findIndex(
    (_, index) =>
      index + 4 <= zip.length &&
      zip[index] === 0x50 &&
      zip[index + 1] === 0x4b &&
      zip[index + 2] === 0x01 &&
      zip[index + 3] === 0x02,
  );
  zip[centralOffset + 8] = 1;
  zip[6] = 1;

  assert.throws(
    () => readZipEntries(zip),
    (error: unknown) => error instanceof ZipError && error.code === "encrypted",
  );
});

test("rejects a bad crc", async () => {
  const zip = await buildZip([
    { path: "images/a.webp", bytes: new Uint8Array([1, 2, 3]), method: 0 },
  ]);
  const entries = readZipEntries(zip) as VlmZipEntry[];
  const dataOffset = entries[0].dataOffset;
  zip[dataOffset] = 9;

  await assert.rejects(
    () => readZipEntry(entries[0], zip),
    (error: unknown) => error instanceof ZipError && error.code === "bad_crc",
  );
});
