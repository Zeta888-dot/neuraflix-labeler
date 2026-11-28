/**
 * Minimal ZIP reader for the VLM import. No dependency is added: the central
 * directory is parsed here, stored entries are copied, and deflated entries use
 * the browser's DecompressionStream("deflate-raw").
 *
 * The reader never writes to disk and never trusts a path. Entries that leave
 * the archive root, are encrypted, use ZIP64, or exceed the caps are rejected
 * before any image is decoded.
 */

export const ZIP_MAX_BYTES = 500 * 1024 * 1024;
export const ZIP_MAX_ENTRIES = 5000;
export const ZIP_MAX_ENTRY_BYTES = 15 * 1024 * 1024;
export const ZIP_MAX_TOTAL_UNCOMPRESSED = 500 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const CENTRAL_HEADER_BYTES = 46;
const LOCAL_HEADER_BYTES = 30;

export class ZipError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
}

export type VlmZipEntry = {
  /** Normalized path inside the archive, forward slashes. */
  path: string;
  /** File name without directories. */
  name: string;
  method: 0 | 8;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localHeaderOffset: number;
  /** Byte offset where the compressed data starts. */
  dataOffset: number;
};

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function decodeName(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

function normalizeEntryPath(raw: string): string | null {
  const name = raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/{2,}/g, "/");
  if (name === "" || name.endsWith("/")) return null;
  if (name.startsWith("/") || /^[a-z]:/i.test(name)) return null;
  if (name.split("/").some((part) => part === ".." || part === "")) return null;
  if (name.includes("\u0000")) return null;
  return name;
}

function findEocd(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.length - (EOCD_MIN_BYTES + 0xffff));
  for (let offset = bytes.length - EOCD_MIN_BYTES; offset >= start; offset -= 1) {
    if (readUInt32LE(bytes, offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

function hasZip64(values: readonly number[]): boolean {
  return values.some((value) => value === 0xffffffff || value === 0xffff);
}

/**
 * Reads and validates the central directory. `bytes` is the whole zip file.
 * Entry data is not decompressed until `readZipEntry` is called.
 */
export function readZipEntries(bytes: Uint8Array): VlmZipEntry[] {
  if (bytes.length < EOCD_MIN_BYTES) {
    throw new ZipError("not_zip", "This file is too small to be a zip archive.");
  }
  if (bytes.length > ZIP_MAX_BYTES) {
    throw new ZipError(
      "zip_too_large",
      `The zip is larger than ${Math.round(ZIP_MAX_BYTES / 1048576)} MB. Split it.`,
    );
  }

  const eocd = findEocd(bytes);
  if (eocd < 0) {
    throw new ZipError("not_zip", "This file is not a zip archive.");
  }

  const disk = readUInt16LE(bytes, eocd + 4);
  const cdDisk = readUInt16LE(bytes, eocd + 6);
  const entriesOnDisk = readUInt16LE(bytes, eocd + 8);
  const totalEntries = readUInt16LE(bytes, eocd + 10);
  const cdSize = readUInt32LE(bytes, eocd + 12);
  const cdOffset = readUInt32LE(bytes, eocd + 16);

  if (hasZip64([entriesOnDisk, totalEntries, cdSize, cdOffset])) {
    throw new ZipError("zip64", "ZIP64 archives are not supported. Extract the folder instead.");
  }
  if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipError("multi_disk", "Multi-disk zip archives are not supported.");
  }
  if (totalEntries > ZIP_MAX_ENTRIES) {
    throw new ZipError(
      "too_many_entries",
      `The zip has more than ${ZIP_MAX_ENTRIES} entries. Split it.`,
    );
  }
  if (cdOffset + cdSize > bytes.length) {
    throw new ZipError("bad_central_directory", "The zip central directory is truncated.");
  }

  const entries: VlmZipEntry[] = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CENTRAL_HEADER_BYTES > bytes.length) {
      throw new ZipError("bad_central_directory", "A zip entry header is truncated.");
    }
    if (readUInt32LE(bytes, cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError("bad_central_directory", "A zip entry header is not valid.");
    }

    const flags = readUInt16LE(bytes, cursor + 8);
    const method = readUInt16LE(bytes, cursor + 10);
    const crc32 = readUInt32LE(bytes, cursor + 16);
    const compressedSize = readUInt32LE(bytes, cursor + 20);
    const uncompressedSize = readUInt32LE(bytes, cursor + 24);
    const nameLength = readUInt16LE(bytes, cursor + 28);
    const extraLength = readUInt16LE(bytes, cursor + 30);
    const commentLength = readUInt16LE(bytes, cursor + 32);
    const localHeaderOffset = readUInt32LE(bytes, cursor + 42);

    if ((flags & 0x0001) !== 0) {
      throw new ZipError("encrypted", "This zip is encrypted. Use an unencrypted zip.");
    }
    if (method !== 0 && method !== 8) {
      throw new ZipError(
        "unsupported_method",
        "This zip uses a compression method that is not supported. Use a stored or deflated zip.",
      );
    }
    if (hasZip64([compressedSize, uncompressedSize, localHeaderOffset])) {
      throw new ZipError("zip64", "ZIP64 entries are not supported. Extract the folder instead.");
    }
    if (uncompressedSize > ZIP_MAX_ENTRY_BYTES) {
      throw new ZipError(
        "entry_too_large",
        `One file in the zip is larger than ${Math.round(ZIP_MAX_ENTRY_BYTES / 1048576)} MB.`,
      );
    }

    const nameStart = cursor + CENTRAL_HEADER_BYTES;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLength > bytes.length) {
      throw new ZipError("bad_central_directory", "A zip entry name is truncated.");
    }

    const rawName = decodeName(bytes.subarray(nameStart, nameEnd));
    cursor = nameEnd + extraLength + commentLength;

    if (rawName.endsWith("/")) continue;

    const path = normalizeEntryPath(rawName);
    if (path === null) {
      throw new ZipError("unsafe_path", "A zip entry has an unsafe path.");
    }

    if (localHeaderOffset + LOCAL_HEADER_BYTES > bytes.length) {
      throw new ZipError("bad_local_header", `The zip entry ${path} is truncated.`);
    }
    if (readUInt32LE(bytes, localHeaderOffset) !== LOCAL_SIGNATURE) {
      throw new ZipError("bad_local_header", `The zip entry ${path} has no local header.`);
    }

    const localNameLength = readUInt16LE(bytes, localHeaderOffset + 26);
    const localExtraLength = readUInt16LE(bytes, localHeaderOffset + 28);
    const dataOffset =
      localHeaderOffset + LOCAL_HEADER_BYTES + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > bytes.length) {
      throw new ZipError("bad_local_header", `The zip entry ${path} is truncated.`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > ZIP_MAX_TOTAL_UNCOMPRESSED) {
      throw new ZipError(
        "zip_too_large",
        "The uncompressed zip is larger than the allowed total. Split it.",
      );
    }

    entries.push({
      path,
      name: path.split("/").pop() ?? path,
      method,
      compressedSize,
      uncompressedSize,
      crc32,
      localHeaderOffset,
      dataOffset,
    });
  }

  return entries;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new ZipError(
      "no_decompression",
      "This browser cannot open a deflated zip. Extract the folder and select it, or use a stored zip.",
    );
  }

  const stream = new Blob([bytes as unknown as BlobPart]).stream().pipeThrough(
    new DecompressionStream("deflate-raw"),
  );
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/** Reads and verifies one entry. The returned bytes are a fresh copy. */
export async function readZipEntry(
  entry: VlmZipEntry,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  const compressed = bytes.subarray(
    entry.dataOffset,
    entry.dataOffset + entry.compressedSize,
  );
  const output =
    entry.method === 0 ? new Uint8Array(compressed) : await inflateRaw(compressed);

  if (output.length !== entry.uncompressedSize) {
    throw new ZipError(
      "bad_entry_size",
      `The zip entry ${entry.path} has the wrong size after decompression.`,
    );
  }
  if (crc32(output) !== entry.crc32) {
    throw new ZipError(
      "bad_crc",
      `The zip entry ${entry.path} failed its integrity check.`,
    );
  }

  return output;
}

export function isZipFile(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const signature = readUInt32LE(bytes, 0);
  return signature === 0x04034b50 || signature === EOCD_SIGNATURE;
}
