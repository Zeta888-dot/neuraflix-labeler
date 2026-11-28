/**
 * Pure helpers for scripts/prep-vlm-dataset.ts. No network, no file system and
 * no image library, so the grouping, filtering and naming rules run under
 * `node --test` with fixtures.
 */

export const DEFAULT_SOURCE = "allenai/pixmo-ask-model-anything";
export const DEFAULT_SOURCE_NAME = "Ai2 PixMo-AskModelAnything";
export const DEFAULT_LICENSE = "ODC-BY-1.0";
export const DEFAULT_ATTRIBUTION = "Ai2 PixMo-AskModelAnything";
export const DEFAULT_MAX_QUESTION_WORDS = 30;
export const DEFAULT_MAX_ANSWER_WORDS = 80;
export const DEFAULT_MAX_PAIRS = 10;
export const DEFAULT_MAX_SIDE = 1024;
export const DEFAULT_WEBP_QUALITY = 80;
export const DEFAULT_CONCURRENCY = 8;

export type PrepSourceRow = {
  /** One based source row id from the dataset, kept as a string. */
  rowId: string;
  imageUrl: string;
  imageSha256: string | null;
  question: string;
  answer: string;
};

export type PrepPair = {
  rowId: string;
  question: string;
  answer: string;
};

export type PrepGroup = {
  key: string;
  imageUrl: string;
  imageSha256: string | null;
  rowIds: string[];
  pairs: PrepPair[];
};

export type PairDropReason =
  | "empty_question"
  | "empty_answer"
  | "question_words"
  | "answer_words";

export type PairFilterResult = {
  pairs: PrepPair[];
  dropped: Record<PairDropReason, number>;
  capDropped: number;
};

export type PrepFilters = {
  maxQuestionWords: number;
  maxAnswerWords: number;
  maxPairs: number;
};

export type PrepDropReason =
  | "unsafe_url"
  | "dead_link"
  | "download_too_large"
  | "not_image"
  | "sha_mismatch"
  | "image_error"
  | "no_pairs";

export type PrepReport = {
  rowsRead: number;
  groupsSeen: number;
  groupsKept: number;
  groupsDropped: number;
  deadLinks: number;
  shaMismatches: number;
  unsafeUrls: number;
  downloadTooLarge: number;
  notImages: number;
  imageErrors: number;
  noPairs: number;
  filteredTurns: number;
  pairsDroppedByCap: number;
  bytesDownloaded: number;
  bytesWritten: number;
  samples: number;
  turns: number;
};

export type PrepKeptResult = {
  status: "kept";
  imagePath: string;
  imageBytes: number;
  imageWidth: number;
  imageHeight: number;
  /** Sha256 of the original downloaded image, or of the cached source file. */
  imageSourceSha256: string;
  /** Sha256 of the final WebP file written to the images folder. */
  imageSha256: string;
  pairs: number;
};

export type PrepDroppedResult = {
  status: "dropped";
  reason: PrepDropReason;
  detail: string | null;
};

export type PrepGroupResult = PrepKeptResult | PrepDroppedResult;

export type PrepCacheEntry = {
  key: string;
  result: PrepGroupResult;
  output?: Record<string, unknown>;
  filteredTurns?: number;
  capDropped?: number;
};

export function emptyReport(): PrepReport {
  return {
    rowsRead: 0,
    groupsSeen: 0,
    groupsKept: 0,
    groupsDropped: 0,
    deadLinks: 0,
    shaMismatches: 0,
    unsafeUrls: 0,
    downloadTooLarge: 0,
    notImages: 0,
    imageErrors: 0,
    noPairs: 0,
    filteredTurns: 0,
    pairsDroppedByCap: 0,
    bytesDownloaded: 0,
    bytesWritten: 0,
    samples: 0,
    turns: 0,
  };
}

export function addDrop(report: PrepReport, reason: PrepDropReason): void {
  switch (reason) {
    case "unsafe_url":
      report.unsafeUrls += 1;
      break;
    case "dead_link":
      report.deadLinks += 1;
      break;
    case "download_too_large":
      report.downloadTooLarge += 1;
      break;
    case "not_image":
      report.notImages += 1;
      break;
    case "sha_mismatch":
      report.shaMismatches += 1;
      break;
    case "image_error":
      report.imageErrors += 1;
      break;
    case "no_pairs":
      report.noPairs += 1;
      break;
  }
}

export function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "") return 0;
  return trimmed.split(/\s+/u).length;
}

export function sha256Matches(expected: string | null, actual: string): boolean {
  if (!expected) return true;
  return expected.trim().toLowerCase() === actual.trim().toLowerCase();
}

export function groupKey(row: PrepSourceRow): string {
  return row.imageSha256 && /^[0-9a-f]{64}$/i.test(row.imageSha256)
    ? `sha256:${row.imageSha256.toLowerCase()}`
    : `url:${row.imageUrl}`;
}

/** Groups source rows by image URL, keeping first-seen order. */
export function groupPixmoRows(rows: readonly PrepSourceRow[]): PrepGroup[] {
  const byUrl = new Map<string, PrepGroup>();

  for (const row of rows) {
    let group = byUrl.get(row.imageUrl);
    if (!group) {
      group = {
        key: groupKey(row),
        imageUrl: row.imageUrl,
        imageSha256: row.imageSha256,
        rowIds: [],
        pairs: [],
      };
      byUrl.set(row.imageUrl, group);
    }

    group.rowIds.push(row.rowId);
    if (!group.imageSha256 && row.imageSha256) group.imageSha256 = row.imageSha256;

    group.pairs.push({
      rowId: row.rowId,
      question: row.question.trim(),
      answer: row.answer.trim(),
    });
  }

  return [...byUrl.values()];
}

export function filterGroupPairs(
  group: PrepGroup,
  filters: PrepFilters,
): PairFilterResult {
  const dropped: Record<PairDropReason, number> = {
    empty_question: 0,
    empty_answer: 0,
    question_words: 0,
    answer_words: 0,
  };
  const kept: PrepPair[] = [];

  for (const pair of group.pairs) {
    const question = pair.question.trim();
    const answer = pair.answer.trim();

    if (question === "") {
      dropped.empty_question += 1;
      continue;
    }
    if (answer === "") {
      dropped.empty_answer += 1;
      continue;
    }
    if (countWords(question) > filters.maxQuestionWords) {
      dropped.question_words += 1;
      continue;
    }
    if (countWords(answer) > filters.maxAnswerWords) {
      dropped.answer_words += 1;
      continue;
    }

    kept.push({ ...pair, question, answer });
  }

  const cap = Math.max(1, Math.trunc(filters.maxPairs));
  const pairs = kept.slice(0, cap);
  return {
    pairs,
    dropped,
    capDropped: Math.max(0, kept.length - pairs.length),
  };
}

export function filteredTurnCount(result: PairFilterResult): number {
  return (
    result.dropped.empty_question +
    result.dropped.empty_answer +
    result.dropped.question_words +
    result.dropped.answer_words
  );
}

/** `images/<ten hex>_<index>.webp`, stable for the same group and order. */
export function imageOutputName(key: string, index: number): string {
  const safe = key
    .replace(/^sha256:/i, "")
    .replace(/[^a-z0-9]+/gi, "")
    .toLowerCase();
  const prefix = (safe || "image").slice(0, 10).padEnd(10, "0");
  return `images/${prefix}_${String(index).padStart(4, "0")}.webp`;
}

/** The exact `image` value used by a prepared JSONL row. */
export function buildLlavaRow(input: {
  group: PrepGroup;
  imagePath: string;
  /** Sha256 of the WebP file at `imagePath`, not the original download. */
  imageSha256: string;
  pairs: readonly PrepPair[];
  sourceName?: string;
  license?: string;
  attribution?: string;
}): Record<string, unknown> {
  const conversations: Array<{ from: "human" | "gpt"; value: string }> = [];

  input.pairs.forEach((pair, index) => {
    conversations.push({
      from: "human",
      value: index === 0 ? `<image>\n${pair.question}` : pair.question,
    });
    conversations.push({ from: "gpt", value: pair.answer });
  });

  return {
    id: `pixmo-${input.group.rowIds[0] ?? "0"}`,
    image: input.imagePath,
    source_name: input.sourceName ?? DEFAULT_SOURCE_NAME,
    source_row_ids: input.group.rowIds,
    image_url: input.group.imageUrl,
    ...(input.group.imageSha256
      ? { image_source_sha256: input.group.imageSha256.toLowerCase() }
      : {}),
    image_sha256: input.imageSha256.toLowerCase(),
    license: input.license ?? DEFAULT_LICENSE,
    attribution: input.attribution ?? DEFAULT_ATTRIBUTION,
    conversations,
  };
}

export function reportToText(report: PrepReport): string {
  return [
    `Rows read: ${report.rowsRead}`,
    `Groups seen: ${report.groupsSeen}`,
    `Samples kept: ${report.groupsKept} (${report.turns} turns)`,
    `Groups dropped: ${report.groupsDropped}`,
    `  Dead links: ${report.deadLinks}`,
    `  SHA256 mismatches: ${report.shaMismatches}`,
    `  Unsafe URLs: ${report.unsafeUrls}`,
    `  Download too large: ${report.downloadTooLarge}`,
    `  Not an image: ${report.notImages}`,
    `  Image errors: ${report.imageErrors}`,
    `  No surviving pairs: ${report.noPairs}`,
    `Filtered turns: ${report.filteredTurns}`,
    `Pairs dropped by cap: ${report.pairsDroppedByCap}`,
    `Bytes downloaded: ${report.bytesDownloaded}`,
    `Bytes written: ${report.bytesWritten}`,
  ].join("\n");
}
