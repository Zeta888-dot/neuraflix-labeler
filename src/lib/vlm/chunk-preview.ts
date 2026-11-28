import {
  VLM_DEFAULT_MAX_ROWS_PER_CHUNK,
  VLM_DEFAULT_SAMPLES_PER_CHUNK,
  VLM_MAX_ROW_BYTES,
} from "./limits";
import { buildVlmChunk, parseVlmRowRaw, type VlmParseOptions } from "./format";
import { vlmImageKey } from "./hash";
import type { ByteSource } from "../admin/upload/hash";
import { sha256Hex } from "../admin/upload/hash";
import type { VlmRowError, VlmSample } from "./types";

/**
 * Byte reader for the VLM import. A prepared file has one image per JSONL row,
 * so a chunk is normally 20 rows. A raw question and answer file repeats the
 * image across rows, so the reader keeps reading the same image group past the
 * row cap and always stops on the first row of a new group.
 *
 * The anchor is the row range plus a sha256 of the exact row text. No byte
 * offset is stored in the database; a resume finds the offset again by scanning
 * the file for the saved row number.
 */

const READ_WINDOW_BYTES = 1024 * 1024;
const HARD_MAX_ROWS = 5000;

export type VlmReadOptions = {
  chunkSamples?: number;
  maxRows?: number;
  /** Passed to parseVlmRowRaw for the group boundary check. */
  parse?: VlmParseOptions;
};

export type VlmRawRow = {
  raw: string;
  /** One based, counted only over non-blank rows. */
  rowIndex: number;
  startOffset: number;
  endOffset: number;
  byteLength: number;
};

export type VlmRowChunk = {
  rows: VlmRawRow[];
  startRow: number;
  endRow: number;
  startOffset: number;
  endOffset: number;
  done: boolean;
};

export type VlmChunkPreview = VlmRowChunk & {
  contentHash: string;
  samples: VlmSample[];
  errors: VlmRowError[];
};

type Line = { raw: string; startOffset: number; endOffset: number };

function indexOfByte(bytes: Uint8Array, value: number, from: number): number {
  for (let index = from; index < bytes.length; index += 1) {
    if (bytes[index] === value) return index;
  }
  return -1;
}

function isBlank(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

class RowLineReader {
  private buffer = new Uint8Array(0);
  private bufferStart: number;
  private cursor = 0;
  private eof = false;
  private pending: Line | null = null;

  constructor(
    private readonly source: ByteSource,
    offset: number,
  ) {
    this.bufferStart = offset;
  }

  private async fill(): Promise<boolean> {
    if (this.eof) return false;
    const nextStart = this.bufferStart + this.buffer.length;
    if (nextStart >= this.source.size) {
      this.eof = true;
      return false;
    }

    const next = await this.source.read(
      nextStart,
      Math.min(this.source.size, nextStart + READ_WINDOW_BYTES),
    );
    if (next.length === 0) {
      this.eof = true;
      return false;
    }

    if (this.cursor > 0) {
      this.bufferStart += this.cursor;
      this.buffer = this.buffer.subarray(this.cursor);
      this.cursor = 0;
    }

    const combined = new Uint8Array(this.buffer.length + next.length);
    combined.set(this.buffer, 0);
    combined.set(next, this.buffer.length);
    this.buffer = combined;
    return true;
  }

  async next(): Promise<Line | null> {
    if (this.pending) {
      const line = this.pending;
      this.pending = null;
      return line;
    }

    while (true) {
      const newline = indexOfByte(this.buffer, 0x0a, this.cursor);
      if (newline >= 0) {
        const start = this.bufferStart + this.cursor;
        const end = this.bufferStart + newline + 1;
        let contentEnd = newline;
        if (contentEnd > this.cursor && this.buffer[contentEnd - 1] === 0x0d) {
          contentEnd -= 1;
        }
        const raw = new TextDecoder("utf-8").decode(
          this.buffer.subarray(this.cursor, contentEnd),
        );
        this.cursor = newline + 1;
        return { raw, startOffset: start, endOffset: end };
      }

      if (this.bufferStart + this.buffer.length >= this.source.size) {
        if (this.cursor < this.buffer.length) {
          const start = this.bufferStart + this.cursor;
          const raw = new TextDecoder("utf-8").decode(
            this.buffer.subarray(this.cursor),
          );
          this.cursor = this.buffer.length;
          return { raw, startOffset: start, endOffset: this.source.size };
        }
        return null;
      }

      if (this.buffer.length - this.cursor > VLM_MAX_ROW_BYTES) {
        throw new Error(
          "A row in this file is longer than the chunk limit. Split the file.",
        );
      }

      if (!(await this.fill())) return null;
    }
  }

  async nextNonBlank(): Promise<Line | null> {
    while (true) {
      const line = await this.next();
      if (!line) return null;
      if (!isBlank(new TextEncoder().encode(line.raw))) return line;
    }
  }

  /** Leaves the line for the next chunk without losing its offset. */
  putBack(line: Line): void {
    if (this.pending) throw new Error("Only one line can be put back.");
    this.pending = line;
  }
}

function rowKey(
  raw: string,
  rowIndex: number,
  parse: VlmParseOptions | undefined,
): string | null {
  const parsed = parseVlmRowRaw(raw, rowIndex, parse);
  if (!parsed.ok) return null;
  return vlmImageKey({
    imageSourceSha256: parsed.row.meta.imageSourceSha256,
    imageRef: parsed.row.imageRef,
  });
}

export async function readVlmRowChunk(
  source: ByteSource,
  startOffset: number,
  startRow: number,
  options: VlmReadOptions = {},
): Promise<VlmRowChunk> {
  const chunkSamples = Math.max(
    1,
    Math.min(40, Math.trunc(options.chunkSamples ?? VLM_DEFAULT_SAMPLES_PER_CHUNK)),
  );
  const maxRows = Math.max(
    1,
    Math.min(
      HARD_MAX_ROWS,
      Math.trunc(options.maxRows ?? VLM_DEFAULT_MAX_ROWS_PER_CHUNK),
    ),
  );

  if (startOffset >= source.size) {
    return {
      rows: [],
      startRow,
      endRow: startRow,
      startOffset,
      endOffset: source.size,
      done: true,
    };
  }

  const reader = new RowLineReader(source, startOffset);
  const rows: VlmRawRow[] = [];
  const seenKeys = new Set<string>();
  let lastKey: string | null = null;
  let endOffset = startOffset;

  while (true) {
    const line = await reader.nextNonBlank();
    if (!line) break;

    const rowIndex = startRow + rows.length + 1;
    const key = rowKey(line.raw, rowIndex, options.parse);

    if (rows.length >= HARD_MAX_ROWS) {
      reader.putBack(line);
      break;
    }

    if (rows.length >= maxRows && key === null) {
      reader.putBack(line);
      break;
    }

    if (rows.length > 0 && rows.length >= maxRows && key !== lastKey) {
      reader.putBack(line);
      break;
    }

    if (key !== null && !seenKeys.has(key) && seenKeys.size >= chunkSamples) {
      reader.putBack(line);
      break;
    }

    rows.push({
      raw: line.raw,
      rowIndex,
      startOffset: line.startOffset,
      endOffset: line.endOffset,
      byteLength: line.endOffset - line.startOffset,
    });
    endOffset = line.endOffset;

    if (key !== null) {
      seenKeys.add(key);
      lastKey = key;
    }
  }

  const next = await reader.nextNonBlank();
  if (next) reader.putBack(next);
  const done = next === null;
  const finalOffset = next ? next.startOffset : source.size;

  return {
    rows,
    startRow,
    endRow: startRow + rows.length,
    startOffset,
    endOffset: Math.max(finalOffset, endOffset, startOffset),
    done,
  };
}

/** Reads an exact saved row range, used to re-check the resume anchor. */
export async function readVlmRowRange(
  source: ByteSource,
  startRow: number,
  endRow: number,
): Promise<VlmRawRow[] | null> {
  if (endRow < startRow) return null;
  if (endRow === startRow) return [];

  const offset = await findVlmRowOffset(source, startRow);
  const reader = new RowLineReader(source, offset);
  const rows: VlmRawRow[] = [];
  const wanted = endRow - startRow;

  while (rows.length < wanted) {
    const line = await reader.nextNonBlank();
    if (!line) return null;
    rows.push({
      raw: line.raw,
      rowIndex: startRow + rows.length + 1,
      startOffset: line.startOffset,
      endOffset: line.endOffset,
      byteLength: line.endOffset - line.startOffset,
    });
  }

  return rows;
}

/** The same sha256 the chunk preview stores, recomputed for one saved range. */
export async function vlmRowsHash(
  source: ByteSource,
  startRow: number,
  endRow: number,
): Promise<string | null> {
  const rows = await readVlmRowRange(source, startRow, endRow);
  if (!rows) return null;
  return sha256Hex(rows.map((row) => row.raw).join("\n"));
}

/** Finds the byte offset of a saved data row, skipping blank lines. */
export async function findVlmRowOffset(
  source: ByteSource,
  targetRow: number,
): Promise<number> {
  if (targetRow <= 0) {
    const reader = new RowLineReader(source, 0);
    const first = await reader.nextNonBlank();
    return first ? first.startOffset : source.size;
  }

  const reader = new RowLineReader(source, 0);
  let seen = 0;
  while (true) {
    const line = await reader.nextNonBlank();
    if (!line) return source.size;
    seen += 1;
    if (seen === targetRow) {
      const next = await reader.nextNonBlank();
      return next ? next.startOffset : source.size;
    }
  }
}

export async function buildVlmChunkPreview(
  source: ByteSource,
  startOffset: number,
  startRow: number,
  options: VlmReadOptions = {},
): Promise<VlmChunkPreview> {
  const read = await readVlmRowChunk(source, startOffset, startRow, options);
  const built = buildVlmChunk(read.rows, options.parse);
  const contentHash = await sha256Hex(
    read.rows.map((row) => row.raw).join("\n"),
  );

  return {
    ...read,
    contentHash,
    samples: built.samples,
    errors: built.errors,
  };
}
