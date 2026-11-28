/**
 * Download a vision-language dataset slice, verify and resize the images, and
 * write a prepared JSONL file plus an images folder for the admin VLM import.
 *
 * This script runs on the admin's computer. It never uses the service role key
 * and never talks to Supabase. Every image is downloaded once, checked against
 * the dataset sha256 when one is present, resized to WebP and cached. Rerunning
 * the same command resumes where it stopped.
 *
 * Example:
 *   npm run prep:vlm -- --rows 600 --samples 50 --out data/prep/pixmo-50 --dev
 *
 * `--limit` is accepted as an alias for `--rows`: the number of source rows to
 * scan. `--samples` is the number of grouped samples to keep.
 *
 * Every row keeps `image_source_sha256` for the original download and
 * `image_sha256` for the WebP file that was actually written. `--verify`
 * re-reads an existing output folder, decodes every image and checks it
 * against the JSONL without downloading anything.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import {
  DEFAULT_ATTRIBUTION,
  DEFAULT_CONCURRENCY,
  DEFAULT_LICENSE,
  DEFAULT_MAX_ANSWER_WORDS,
  DEFAULT_MAX_PAIRS,
  DEFAULT_MAX_QUESTION_WORDS,
  DEFAULT_MAX_SIDE,
  DEFAULT_SOURCE,
  DEFAULT_SOURCE_NAME,
  DEFAULT_WEBP_QUALITY,
  addDrop,
  emptyReport,
  buildLlavaRow,
  filterGroupPairs,
  filteredTurnCount,
  groupPixmoRows,
  imageOutputName,
  isHttpsUrl,
  reportToText,
  sha256Matches,
  type PrepCacheEntry,
  type PrepFilters,
  type PrepGroup,
  type PrepGroupResult,

  type PrepSourceRow,
} from "./lib/prep-vlm";

const DATASETS_ENDPOINT = "https://datasets-server.huggingface.co/rows";
const PAGE_ROWS = 100;
const MAX_REDIRECTS = 3;
const MAX_SOURCE_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_STORED_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 20_000_000;
const APP_NAME = "neuraflix-labeler-prep/0.1";

type Options = {
  source: string;
  sourceName: string;
  license: string;
  attribution: string;
  rows: number;
  samples: number;
  out: string;
  dev: boolean;
  seed: number | null;
  concurrency: number;
  timeoutMs: number;
  retries: number;
  maxImageBytes: number;
  maxQuestionWords: number;
  maxAnswerWords: number;
  maxPairs: number;
  maxSide: number;
  quality: number;
  retryDropped: boolean;
  verify: boolean;
};

type DownloadResult =
  | { status: "ok"; bytes: Uint8Array; contentType: string; sha256: string; downloaded: boolean }
  | { status: "dropped"; reason: "unsafe_url" | "dead_link" | "download_too_large" | "not_image"; detail: string | null };

type ProcessResult = {
  result: PrepGroupResult;
  output?: Record<string, unknown>;
  bytesWritten: number;
  bytesDownloaded: number;
  filteredTurns: number;
  capDropped: number;
};

function parseInteger(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseArgs(argv: string[]): Options {
  const values = new Map<string, string>();
  let dev = false;
  let retryDropped = false;
  let verify = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dev") {
      dev = true;
      continue;
    }
    if (arg === "--retry-dropped") {
      retryDropped = true;
      continue;
    }
    if (arg === "--verify") {
      verify = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }

    const name = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Missing value for --${name}`);
    }
    values.set(name, next);
    index += 1;
  }

  const out = values.get("out") ?? "data/prep/pixmo";
  const maxQuestionWords = Math.max(
    1,
    parseInteger(values.get("max-question-words"), DEFAULT_MAX_QUESTION_WORDS),
  );
  const maxAnswerWords = Math.max(
    1,
    parseInteger(values.get("max-answer-words"), DEFAULT_MAX_ANSWER_WORDS),
  );
  const maxPairs = Math.max(1, parseInteger(values.get("max-pairs"), DEFAULT_MAX_PAIRS));
  const maxSide = Math.max(64, parseInteger(values.get("max-side"), DEFAULT_MAX_SIDE));
  const quality = Math.min(
    100,
    Math.max(1, parseInteger(values.get("quality"), DEFAULT_WEBP_QUALITY)),
  );

  return {
    source: values.get("source") ?? DEFAULT_SOURCE,
    sourceName: values.get("source-name") ?? DEFAULT_SOURCE_NAME,
    license: values.get("license") ?? DEFAULT_LICENSE,
    attribution: values.get("attribution") ?? DEFAULT_ATTRIBUTION,
    rows: Math.max(
      1,
      parseInteger(values.get("rows") ?? values.get("limit"), dev ? 600 : 2000),
    ),
    samples: Math.max(0, parseInteger(values.get("samples"), dev ? 50 : 0)),
    out,
    dev,
    seed: values.has("seed")
      ? parseInteger(values.get("seed"), 0)
      : dev
        ? 20261115
        : null,
    concurrency: Math.min(
      16,
      Math.max(1, parseInteger(values.get("concurrency"), DEFAULT_CONCURRENCY)),
    ),
    timeoutMs: Math.max(
      1000,
      parseInteger(values.get("timeout-ms"), 15_000),
    ),
    retries: Math.min(8, Math.max(0, parseInteger(values.get("retries"), 3))),
    maxImageBytes: Math.max(
      1024,
      parseInteger(values.get("max-image-bytes"), MAX_SOURCE_IMAGE_BYTES),
    ),
    maxQuestionWords,
    maxAnswerWords,
    maxPairs,
    maxSide,
    quality,
    retryDropped,
    verify,
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function urlCacheName(url: string): string {
  return sha256Hex(Buffer.from(url, "utf8"));
}

function stateOptionsKey(options: Options, filters: PrepFilters): string {
  return sha256Hex(
    Buffer.from(
      JSON.stringify({
        source: options.source,
        sourceName: options.sourceName,
        license: options.license,
        attribution: options.attribution,
        filters,
        maxSide: options.maxSide,
        quality: options.quality,
      }),
      "utf8",
    ),
  );
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

function writeAtomic(path: string, bytes: Uint8Array): void {
  ensureDir(dirname(path));
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  try {
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Best effort only.
    }
    throw error;
  }
}

function writeTextAtomic(path: string, text: string): void {
  writeAtomic(path, Buffer.from(text, "utf8"));
}

function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function mulberry32(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], seed: number): T[] {
  const copy = [...items];
  const random = mulberry32(seed);
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

function toSourceRow(value: unknown, fallbackIndex: number): PrepSourceRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;

  const imageUrl =
    typeof row.image_url === "string"
      ? row.image_url
      : typeof row.imageUrl === "string"
        ? row.imageUrl
        : null;
  const question = typeof row.question === "string" ? row.question : "";
  const answer = typeof row.answer === "string" ? row.answer : "";
  if (!imageUrl) return null;

  const rowIdRaw = row.row_idx ?? row.rowId ?? row.id ?? fallbackIndex;
  const rowId = String(rowIdRaw);
  const shaRaw =
    typeof row.image_sha256 === "string"
      ? row.image_sha256
      : typeof row.imageSha256 === "string"
        ? row.imageSha256
        : null;
  const imageSha256 =
    shaRaw && /^[0-9a-f]{64}$/i.test(shaRaw) ? shaRaw.toLowerCase() : null;

  return { rowId, imageUrl, imageSha256, question, answer };
}

async function readLocalRows(path: string, limit: number): Promise<PrepSourceRow[]> {
  const text = readFileSync(path, "utf8");
  const trimmed = text.trim();
  if (trimmed === "") return [];

  const values: unknown[] = [];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) values.push(...parsed);
  } else {
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim() === "") continue;
      values.push(JSON.parse(line) as unknown);
    }
  }

  const rows: PrepSourceRow[] = [];
  for (let index = 0; index < values.length && rows.length < limit; index += 1) {
    const row = toSourceRow(values[index], index);
    if (row) rows.push(row);
  }
  return rows;
}

async function fetchDatasetPage(
  source: string,
  offset: number,
  length: number,
): Promise<{ rows: unknown[]; total: number }> {
  const params = new URLSearchParams({
    dataset: source,
    config: "default",
    split: "train",
    offset: String(offset),
    length: String(length),
  });

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
    try {
      const response = await fetch(`${DATASETS_ENDPOINT}?${params.toString()}`, {
        headers: { "user-agent": APP_NAME },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`rows endpoint returned ${response.status}`);
      }
      const data = (await response.json()) as {
        rows?: Array<{ row?: unknown }>;
        num_rows_total?: number;
      };
      return {
        rows: Array.isArray(data.rows) ? data.rows.map((entry) => entry.row) : [],
        total: typeof data.num_rows_total === "number" ? data.num_rows_total : 0,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }

  throw lastError ?? new Error("The dataset rows could not be read.");
}

async function readRemoteRows(
  source: string,
  limit: number,
  onProgress: (read: number, total: number) => void,
): Promise<PrepSourceRow[]> {
  const rows: PrepSourceRow[] = [];
  let offset = 0;
  let total = 0;

  while (rows.length < limit) {
    const page = await fetchDatasetPage(
      source,
      offset,
      Math.min(PAGE_ROWS, limit - rows.length),
    );
    total = page.total || total;
    if (page.rows.length === 0) break;

    for (let index = 0; index < page.rows.length && rows.length < limit; index += 1) {
      const row = toSourceRow(page.rows[index], offset + index);
      if (row) rows.push(row);
    }

    offset += page.rows.length;
    onProgress(rows.length, Math.min(limit, total || limit));
    if (offset >= total) break;
  }

  return rows;
}

async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.length > maxBytes ? null : buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function downloadImage(
  url: string,
  options: Options,
  active: Set<AbortController>,
): Promise<DownloadResult> {
  if (!isHttpsUrl(url)) {
    return {
      status: "dropped",
      reason: "unsafe_url",
      detail: "Only https image URLs are allowed.",
    };
  }

  let current = url;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    if (attempt > 0) await sleep(750 * 2 ** (attempt - 1));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    active.add(controller);

    try {
      let response: Response | null = null;
      for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
        response = await fetch(current, {
          redirect: "manual",
          headers: { "user-agent": APP_NAME, accept: "image/*" },
          signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (!location || redirect === MAX_REDIRECTS) {
            throw new Error("too many redirects");
          }
          const next = new URL(location, current);
          if (next.protocol !== "https:") {
            return {
              status: "dropped",
              reason: "unsafe_url",
              detail: "A redirect left https.",
            };
          }
          current = next.toString();
          continue;
        }
        break;
      }

      if (!response) throw new Error("no response");
      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          throw new Error(`image returned ${response.status}`);
        }
        return {
          status: "dropped",
          reason: "dead_link",
          detail: `HTTP ${response.status}`,
        };
      }

      const contentType = (response.headers.get("content-type") ?? "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (!contentType.startsWith("image/")) {
        return {
          status: "dropped",
          reason: "not_image",
          detail: contentType || "missing content type",
        };
      }

      const lengthHeader = response.headers.get("content-length");
      if (lengthHeader && Number(lengthHeader) > options.maxImageBytes) {
        return {
          status: "dropped",
          reason: "download_too_large",
          detail: `${lengthHeader} bytes`,
        };
      }

      const bytes = await readCapped(response, options.maxImageBytes);
      if (!bytes) {
        return {
          status: "dropped",
          reason: "download_too_large",
          detail: `over ${options.maxImageBytes} bytes`,
        };
      }

      return {
        status: "ok",
        bytes,
        contentType,
        sha256: sha256Hex(bytes),
        downloaded: true,
      };
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (controller.signal.aborted) break;
    } finally {
      clearTimeout(timer);
      active.delete(controller);
    }
  }

  return {
    status: "dropped",
    reason: "dead_link",
    detail: lastError?.message.slice(0, 120) ?? "download failed",
  };
}

function rawCachePath(cacheDir: string, group: PrepGroup): string {
  const key = group.imageSha256
    ? `sha-${group.imageSha256.toLowerCase()}`
    : `url-${urlCacheName(group.imageUrl)}`;
  return join(cacheDir, "images", `${key}.bin`);
}

function readRawCache(path: string, expectedSha: string | null): Uint8Array | null {
  try {
    const bytes = readFileSync(path);
    if (bytes.length < 1 || bytes.length > MAX_SOURCE_IMAGE_BYTES) return null;
    if (expectedSha && !sha256Matches(expectedSha, sha256Hex(bytes))) return null;
    return bytes;
  } catch {
    return null;
  }
}

async function encodeImage(
  bytes: Uint8Array,
  options: Options,
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  try {
    const image = sharp(bytes, {
      failOn: "error",
      limitInputPixels: MAX_PIXELS,
      animated: false,
    })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({
        width: options.maxSide,
        height: options.maxSide,
        fit: "inside",
        withoutEnlargement: true,
      });

    const output = await image
      .webp({ quality: options.quality, effort: 4 })
      .toBuffer({ resolveWithObject: true });

    if (output.data.length < 1 || output.data.length > MAX_STORED_IMAGE_BYTES) {
      return null;
    }

    return {
      bytes: new Uint8Array(output.data),
      width: output.info.width,
      height: output.info.height,
    };
  } catch {
    return null;
  }
}

function licensesText(): string {
  try {
    const root = readFileSync(resolve(process.cwd(), "LICENSES.md"), "utf8").trim();
    if (root !== "") return `${root}\n`;
  } catch {
    // Fall through to the compact copy below.
  }

  return [
    "# Dataset licenses",
    "",
    `- Dataset: ${DEFAULT_SOURCE_NAME}, Allen Institute for AI.`,
    `- License: ${DEFAULT_LICENSE}. Attribution: ${DEFAULT_ATTRIBUTION}.`,
    "- The dataset card states a research and educational intent. It is not a license.",
    "- Answers in the source dataset were generated by Claude under Anthropic's terms, which are separate from the ODC-BY-1.0 license on the collection.",
    "- Khowar translations are our contribution and are credited to the labeler.",
    "",
  ].join("\n");
}

async function processGroup(
  group: PrepGroup,
  options: Options,
  filters: PrepFilters,
  cacheDir: string,
  active: Set<AbortController>,
  onDownload: (bytes: number) => void,
): Promise<ProcessResult> {
  const filter = filterGroupPairs(group, filters);
  const filteredTurns = filteredTurnCount(filter);
  const capDropped = filter.capDropped;

  if (filter.pairs.length === 0) {
    return {
      result: { status: "dropped", reason: "no_pairs", detail: null },
      bytesWritten: 0,
      bytesDownloaded: 0,
      filteredTurns,
      capDropped,
    };
  }

  if (!isHttpsUrl(group.imageUrl)) {
    return {
      result: {
        status: "dropped",
        reason: "unsafe_url",
        detail: "Only https image URLs are allowed.",
      },
      bytesWritten: 0,
      bytesDownloaded: 0,
      filteredTurns,
      capDropped,
    };
  }

  const cachePath = rawCachePath(cacheDir, group);
  let bytes = readRawCache(cachePath, group.imageSha256);
  let bytesDownloaded = 0;

  if (!bytes) {
    const download = await downloadImage(group.imageUrl, options, active);
    if (download.status === "dropped") {
      return {
        result: {
          status: "dropped",
          reason: download.reason,
          detail: download.detail,
        },
        bytesWritten: 0,
        bytesDownloaded: 0,
        filteredTurns,
        capDropped,
      };
    }

    bytes = download.bytes;
    bytesDownloaded = bytes.length;
    onDownload(bytes.length);
    ensureDir(join(cacheDir, "images"));
    writeAtomic(cachePath, bytes);
  }

  const actualSha = sha256Hex(bytes);
  if (!sha256Matches(group.imageSha256, actualSha)) {
    return {
      result: {
        status: "dropped",
        reason: "sha_mismatch",
        detail: `expected ${(group.imageSha256 ?? "").slice(0, 12)}, got ${actualSha.slice(0, 12)}`,
      },
      bytesWritten: 0,
      bytesDownloaded,
      filteredTurns,
      capDropped,
    };
  }

  const encoded = await encodeImage(bytes, options);
  if (!encoded) {
    return {
      result: {
        status: "dropped",
        reason: "image_error",
        detail: "decode or WebP encode failed",
      },
      bytesWritten: 0,
      bytesDownloaded,
      filteredTurns,
      capDropped,
    };
  }

  const imageSourceSha256 = group.imageSha256 ?? actualSha;
  const imageSha256 = sha256Hex(encoded.bytes);
  const imagePath = imageOutputName(imageSourceSha256, 1);
  const outputPath = join(options.out, imagePath);
  ensureDir(join(options.out, "images"));
  writeAtomic(outputPath, encoded.bytes);

  const output = buildLlavaRow({
    group: { ...group, imageSha256: imageSourceSha256 },
    imagePath,
    imageSha256,
    pairs: filter.pairs,
    sourceName: options.sourceName,
    license: options.license,
    attribution: options.attribution,
  });

  return {
    result: {
      status: "kept",
      imagePath,
      imageBytes: encoded.bytes.length,
      imageWidth: encoded.width,
      imageHeight: encoded.height,
      imageSourceSha256,
      imageSha256,
      pairs: filter.pairs.length,
    },
    output,
    bytesWritten: encoded.bytes.length,
    bytesDownloaded,
    filteredTurns,
    capDropped,
  };
}

type State = {
  version: 1;
  optionsKey: string;
  results: Record<string, PrepCacheEntry>;
};

function isUsableCacheEntry(entry: PrepCacheEntry): boolean {
  if (entry.result.status !== "kept") return true;
  return /^[0-9a-f]{64}$/i.test(entry.result.imageSha256 ?? "");
}

function loadState(path: string, optionsKey: string): State {
  const raw = readJsonFile(path);
  if (raw && typeof raw === "object") {
    const state = raw as Partial<State>;
    if (
      state.version === 1 &&
      state.optionsKey === optionsKey &&
      state.results &&
      typeof state.results === "object"
    ) {
      // V2 changed the meaning of `image_sha256` from the source hash to the
      // final WebP hash. Drop old kept entries so they are rebuilt from the raw
      // image cache, while dropped entries stay cached.
      const results: Record<string, PrepCacheEntry> = {};
      for (const [key, entry] of Object.entries(state.results)) {
        if (entry && typeof entry === "object" && isUsableCacheEntry(entry)) {
          results[key] = entry;
        }
      }
      return { version: 1, optionsKey, results };
    }
  }
  return { version: 1, optionsKey, results: {} };
}

function stateForResult(key: string, processed: ProcessResult): PrepCacheEntry {
  return {
    key,
    result: processed.result,
    ...(processed.output ? { output: processed.output } : {}),
    filteredTurns: processed.filteredTurns,
    capDropped: processed.capDropped,
  };
}

type VerifyIssue = {
  line: number;
  imagePath: string;
  reason:
    | "invalid_json"
    | "missing_image"
    | "unsafe_path"
    | "missing_sha256"
    | "invalid_sha256"
    | "missing_file"
    | "read_failed"
    | "sha256_mismatch"
    | "decode_failed";
  detail: string | null;
};

type VerifyResult = {
  rows: number;
  images: number;
  bytes: number;
  ok: boolean;
  issues: VerifyIssue[];
};

/**
 * Re-reads the written JSONL and images, then checks every file against the
 * `image_sha256` stored next to it. It decodes each image with sharp and never
 * touches the network or the download cache.
 */
async function verifyOutput(out: string): Promise<VerifyResult> {
  const issues: VerifyIssue[] = [];
  let text: string;
  try {
    text = readFileSync(join(out, "prepared.jsonl"), "utf8");
  } catch (error) {
    return {
      rows: 0,
      images: 0,
      bytes: 0,
      ok: false,
      issues: [
        {
          line: 0,
          imagePath: "",
          reason: "read_failed",
          detail: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  let images = 0;
  let bytes = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = index + 1;
    let row: unknown;
    try {
      row = JSON.parse(lines[index]) as unknown;
    } catch {
      issues.push({
        line,
        imagePath: "",
        reason: "invalid_json",
        detail: null,
      });
      continue;
    }

    if (!row || typeof row !== "object" || Array.isArray(row)) {
      issues.push({
        line,
        imagePath: "",
        reason: "invalid_json",
        detail: "The row is not an object.",
      });
      continue;
    }

    const record = row as Record<string, unknown>;
    const image = typeof record.image === "string" ? record.image.trim() : "";
    const expected =
      typeof record.image_sha256 === "string"
        ? record.image_sha256.trim().toLowerCase()
        : "";

    if (image === "") {
      issues.push({
        line,
        imagePath: "",
        reason: "missing_image",
        detail: null,
      });
      continue;
    }

    const imagePath = image.replace(/\\/gu, "/");
    if (
      imagePath.startsWith("/") ||
      imagePath.split("/").includes("..") ||
      !imagePath.startsWith("images/")
    ) {
      issues.push({
        line,
        imagePath,
        reason: "unsafe_path",
        detail: "Expected a path under images/.",
      });
      continue;
    }

    if (expected === "") {
      issues.push({
        line,
        imagePath,
        reason: "missing_sha256",
        detail: null,
      });
      continue;
    }
    if (!/^[0-9a-f]{64}$/u.test(expected)) {
      issues.push({
        line,
        imagePath,
        reason: "invalid_sha256",
        detail: expected.slice(0, 12),
      });
      continue;
    }

    let fileBytes: Uint8Array;
    try {
      fileBytes = readFileSync(join(out, imagePath));
    } catch {
      issues.push({
        line,
        imagePath,
        reason: "missing_file",
        detail: null,
      });
      continue;
    }

    const actual = sha256Hex(fileBytes);
    if (actual !== expected) {
      issues.push({
        line,
        imagePath,
        reason: "sha256_mismatch",
        detail: `expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)}`,
      });
      continue;
    }

    try {
      await sharp(fileBytes, {
        failOn: "error",
        limitInputPixels: MAX_PIXELS,
        animated: false,
      })
        .raw()
        .toBuffer();
    } catch {
      issues.push({
        line,
        imagePath,
        reason: "decode_failed",
        detail: null,
      });
      continue;
    }

    images += 1;
    bytes += fileBytes.length;
  }

  return { rows: lines.length, images, bytes, ok: issues.length === 0, issues };
}

function printVerification(result: VerifyResult): void {
  if (result.ok) {
    console.log(
      `Verification passed: ${result.images} images, ${result.rows} rows, ${result.bytes} bytes.`,
    );
    return;
  }

  console.log(
    `Verification failed: ${result.issues.length} issue(s), ${result.images} good images of ${result.rows} rows.`,
  );
  for (const issue of result.issues.slice(0, 20)) {
    console.log(
      `[verify] line ${issue.line} ${issue.reason}${issue.imagePath ? ` ${issue.imagePath}` : ""}${issue.detail ? `: ${issue.detail}` : ""}`,
    );
  }
  if (result.issues.length > 20) {
    console.log(`[verify] ${result.issues.length - 20} more issue(s) not shown.`);
  }
}

async function run(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const out = resolve(options.out);

  if (options.verify) {
    console.log(`Verifying: ${out}`);
    const verification = await verifyOutput(out);
    printVerification(verification);
    if (!verification.ok) process.exitCode = 1;
    return;
  }

  const filters: PrepFilters = {
    maxQuestionWords: options.maxQuestionWords,
    maxAnswerWords: options.maxAnswerWords,
    maxPairs: options.maxPairs,
  };
  const optionsKey = stateOptionsKey(options, filters);
  const cacheDir = join(out, ".cache");
  const statePath = join(cacheDir, "prep-state.json");
  ensureDir(out);
  ensureDir(join(cacheDir, "images"));

  let stopping = false;
  const active = new Set<AbortController>();
  const stop = (): void => {
    if (stopping) {
      process.exit(130);
    }
    stopping = true;
    console.log("\nStopping after the active downloads. Press Ctrl+C again to force.");
    for (const controller of active) controller.abort();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(`Output: ${out}`);
  console.log(`Source: ${options.source}`);
  console.log(
    `Limits: ${options.rows} rows, ${options.samples || "all"} samples, question <= ${filters.maxQuestionWords} words, answer <= ${filters.maxAnswerWords} words, ${filters.maxPairs} pairs per image`,
  );
  console.log(
    `Images: WebP quality ${options.quality}, long edge <= ${options.maxSide}px, ${options.concurrency} downloads at a time`,
  );

  const isLocal = /\.(jsonl|json)$/i.test(options.source);
  const rows = isLocal
    ? await readLocalRows(resolve(options.source), options.rows)
    : await readRemoteRows(options.source, options.rows, (read, total) => {
        process.stdout.write(`\rReading dataset rows: ${read}/${total}`);
      });
  if (!isLocal) process.stdout.write("\n");

  const ordered = options.seed === null ? rows : shuffle(rows, options.seed);
  const groups = groupPixmoRows(ordered);
  console.log(`Rows read: ${rows.length}. Image groups: ${groups.length}.`);

  const report = emptyReport();
  report.rowsRead = rows.length;
  report.groupsSeen = groups.length;

  const state = loadState(statePath, optionsKey);
  const processed = new Map<string, ProcessResult>();
  const pending: PrepGroup[] = [];

  for (const group of groups) {
    const cached = state.results[group.key];
    const cachedKept =
      cached?.result.status === "kept" &&
      /^[0-9a-f]{64}$/i.test(cached.result.imageSha256 ?? "") &&
      existsSync(join(out, cached.result.imagePath));
    const canUseCache =
      cached &&
      (cached.result.status === "kept" ? cachedKept : !options.retryDropped);

    if (canUseCache) {
      if (cached.result.status === "dropped") {
        report.groupsDropped += 1;
        addDrop(report, cached.result.reason);
      } else {
        report.groupsKept += 1;
        report.samples += 1;
        report.bytesWritten += cached.result.imageBytes;
        const output = cached.output as { conversations?: unknown[] } | undefined;
        report.turns += Array.isArray(output?.conversations)
          ? Math.trunc(output.conversations.length / 2) * 2
          : 0;
        processed.set(group.key, {
          result: cached.result,
          output: cached.output as Record<string, unknown> | undefined,
          bytesWritten: 0,
          bytesDownloaded: 0,
          filteredTurns: cached.filteredTurns ?? 0,
          capDropped: cached.capDropped ?? 0,
        });
      }
      report.filteredTurns += cached.filteredTurns ?? 0;
      report.pairsDroppedByCap += cached.capDropped ?? 0;
    } else {
      pending.push(group);
    }
  }

  const target = options.samples > 0 ? options.samples : Number.POSITIVE_INFINITY;
  let kept = report.groupsKept;
  let cursor = 0;
  let done = 0;
  const total = pending.length;
  const startedAt = Date.now();

  const worker = async (): Promise<void> => {
    while (!stopping && kept < target) {
      const index = cursor;
      cursor += 1;
      if (index >= pending.length) return;
      const group = pending[index];

      const result = await processGroup(
        group,
        options,
        filters,
        cacheDir,
        active,
        (bytes) => {
          report.bytesDownloaded += bytes;
        },
      );

      processed.set(group.key, result);
      state.results[group.key] = stateForResult(group.key, result);
      writeTextAtomic(statePath, `${JSON.stringify(state)}\n`);

      done += 1;
      if (result.result.status === "kept") {
        kept += 1;
        report.groupsKept += 1;
        report.samples += 1;
        report.bytesWritten += result.bytesWritten;
        const conversations = Array.isArray(result.output?.conversations)
          ? result.output.conversations
          : [];
        report.turns += conversations.length;
        console.log(
          `[${kept}/${options.samples || "all"}] kept ${result.result.imagePath} (${result.result.pairs} pairs, ${Math.round(result.result.imageBytes / 1024)} KB)`,
        );
      } else {
        report.groupsDropped += 1;
        addDrop(report, result.result.reason);
        console.log(
          `[drop] ${result.result.reason}${result.result.detail ? `: ${result.result.detail}` : ""}`,
        );
      }
      report.filteredTurns += result.filteredTurns;
      report.pairsDroppedByCap += result.capDropped;

      if (done % 10 === 0 || done === total) {
        const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        console.log(
          `Progress ${done}/${total} groups, ${kept} kept, ${elapsed}s`,
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(options.concurrency, pending.length || 1) }, () =>
      worker(),
    ),
  );

  // Rebuild the JSONL from cached and fresh results, in source order. The row
  // limit makes a rerun deterministic even when the worker pool overshot.
  const outputs: Array<Record<string, unknown>> = [];
  let finalImageBytes = 0;
  for (const group of groups) {
    const item = processed.get(group.key);
    if (item?.result.status === "kept" && item.output) {
      outputs.push(item.output);
      finalImageBytes += item.result.imageBytes;
    }
    if (options.samples > 0 && outputs.length >= options.samples) break;
  }
  report.bytesWritten = finalImageBytes;

  const jsonl = outputs.map((row) => JSON.stringify(row)).join("\n");
  writeTextAtomic(join(out, "prepared.jsonl"), jsonl === "" ? "" : `${jsonl}\n`);
  writeTextAtomic(join(out, "LICENSES.md"), licensesText());

  // The worker pool can finish a few extra groups after the target is reached.
  // Remove those images so the folder matches the JSONL exactly.
  const referenced = new Set(
    outputs
      .map((row) => (typeof row.image === "string" ? row.image : ""))
      .filter(Boolean),
  );
  try {
    for (const name of readdirSync(join(out, "images"))) {
      const relative = `images/${name}`;
      if (!referenced.has(relative)) unlinkSync(join(out, "images", name));
    }
  } catch {
    // A missing images folder is handled by the empty output above.
  }

  const verification = await verifyOutput(out);

  report.samples = outputs.length;
  report.groupsKept = outputs.length;
  report.turns = outputs.reduce((sum, row) => {
    const conversations = Array.isArray(row.conversations) ? row.conversations : [];
    return sum + conversations.length;
  }, 0);
  report.groupsDropped = report.groupsSeen - report.groupsKept;

  // These counts come from the rows, not from the download cache, so a resumed
  // run reports the same filter totals as the first run.
  report.filteredTurns = 0;
  report.pairsDroppedByCap = 0;
  for (const group of groups) {
    const filtered = filterGroupPairs(group, filters);
    report.filteredTurns += filteredTurnCount(filtered);
    report.pairsDroppedByCap += filtered.capDropped;
  }

  const reportJson = {
    generatedAt: new Date().toISOString(),
    options: {
      source: options.source,
      sourceName: options.sourceName,
      license: options.license,
      attribution: options.attribution,
      rows: options.rows,
      samples: options.samples,
      maxQuestionWords: filters.maxQuestionWords,
      maxAnswerWords: filters.maxAnswerWords,
      maxPairs: filters.maxPairs,
      maxSide: options.maxSide,
      quality: options.quality,
      seed: options.seed,
    },
    report,
    verification,
    files: {
      jsonl: "prepared.jsonl",
      images: "images/",
      licenses: "LICENSES.md",
    },
  };
  writeTextAtomic(
    join(out, "prep-report.json"),
    `${JSON.stringify(reportJson, null, 2)}\n`,
  );

  console.log("");
  console.log(reportToText(report));
  console.log(`JSONL: ${join(out, "prepared.jsonl")}`);
  console.log(`Images: ${join(out, "images")}`);
  console.log(`Report: ${join(out, "prep-report.json")}`);
  printVerification(verification);

  if (stopping) {
    console.log("Stopped early. Rerun the same command to continue.");
    process.exitCode = 130;
  } else if (!verification.ok) {
    process.exitCode = 1;
  } else if (options.samples > 0 && outputs.length < options.samples) {
    console.log(
      `Only ${outputs.length} of ${options.samples} requested samples survived. Increase --rows or relax the filters.`,
    );
  }
}

run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
