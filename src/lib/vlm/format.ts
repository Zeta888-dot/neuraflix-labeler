import {
  VLM_DEFAULT_MAX_TURNS,
  VLM_MAX_ATTRIBUTION,
  VLM_MAX_IMAGE_REF,
  VLM_MAX_IMAGE_URL,
  VLM_MAX_LICENSE,
  VLM_MAX_ROW_BYTES,
  VLM_MAX_SOURCE_ITEM_ID,
  VLM_MAX_SOURCE_NAME,
  VLM_MAX_SOURCE_ROW_ID_CHARS,
  VLM_MAX_SOURCE_ROW_IDS,
  VLM_MAX_TURN_CHARS,
  VLM_MAX_TURNS_LIMIT,
  VLM_MIN_TURNS,
  VLM_CAPTION_PROMPT_FALLBACK,
} from "./limits";
import { vlmImageKey } from "./hash";
import { isUrlImageRef, normalizeImageRef } from "./paths";
import type {
  VlmItemKind,
  VlmParsedRow,
  VlmRole,
  VlmRowError,
  VlmSample,
  VlmSourceMeta,
} from "./types";

/**
 * Row formats accepted by the VLM import:
 *
 *   1. LLaVA:  { id, image, conversations: [{ from: "human"|"gpt", value }] }
 *   2. Turns:  { id, image, turns|messages: [{ role: "user"|"assistant", content }] }
 *   3. Q and A: { id, image, question, answer }
 *   4. Caption: { id, image, caption }
 *
 * Plus our prepared shape, which is LLaVA with source metadata:
 * source_name, source_row_ids, image_url, image_source_sha256, image_sha256,
 * license, attribution. `image_source_sha256` is provenance for the original
 * download; `image_sha256` is the hash of the prepared WebP the browser reads.
 *
 * URLs are refused. The prep script downloads images; the app never fetches.
 */

export type VlmParseOptions = {
  /** Used when a row has no source of its own. */
  fileSourceName?: string | null;
  /** Khowar prompt for caption rows. Comes from the vlm_caption_prompt setting. */
  captionPrompt?: string;
  maxTurns?: number;
};

export type VlmRowParse =
  | { ok: true; row: VlmParsedRow }
  | { ok: false; reason: string; detail: string | null };

export type VlmSampleBuild = {
  samples: VlmSample[];
  errors: VlmRowError[];
};

function clampMaxTurns(value: number | undefined): number {
  const turns = value ?? VLM_DEFAULT_MAX_TURNS;
  if (!Number.isInteger(turns)) return VLM_DEFAULT_MAX_TURNS;
  return Math.min(VLM_MAX_TURNS_LIMIT, Math.max(VLM_MIN_TURNS, turns));
}

function trimmedText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function optionalText(value: unknown, max: number): string | null | "too_long" {
  const text = trimmedText(value);
  if (!text) return null;
  return text.length > max ? "too_long" : text;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readImageRef(
  record: Record<string, unknown>,
): { ok: true; ref: string } | { ok: false; reason: string } {
  let raw: unknown = record.image;

  if (record.images !== undefined && record.images !== null) {
    if (!Array.isArray(record.images)) return { ok: false, reason: "invalid_image" };
    if (record.images.length !== 1) return { ok: false, reason: "multiple_images" };
    raw = record.images[0];
  }

  if (typeof raw !== "string") return { ok: false, reason: "missing_image" };

  if (isUrlImageRef(raw)) return { ok: false, reason: "image_url_not_supported" };

  const ref = normalizeImageRef(raw);
  if (ref === "") return { ok: false, reason: "missing_image" };
  if (ref.length > VLM_MAX_IMAGE_REF) return { ok: false, reason: "invalid_image" };

  return { ok: true, ref };
}

const llavaRoles: Record<string, VlmRole> = {
  human: "user",
  user: "user",
  gpt: "assistant",
  assistant: "assistant",
};

type RawTurn = { role: VlmRole; content: string };

function readRawTurns(
  record: Record<string, unknown>,
  captionPrompt: string,
): { ok: true; turns: RawTurn[]; kind: VlmItemKind } | { ok: false; reason: string } {
  const conversations = record.conversations;

  if (Array.isArray(conversations)) {
    const turns: RawTurn[] = [];

    for (const entry of conversations) {
      const turn = recordOf(entry);
      if (!turn) return { ok: false, reason: "invalid_conversation" };

      const from = typeof turn.from === "string" ? turn.from.toLowerCase() : "";
      const role = llavaRoles[from];
      if (!role) return { ok: false, reason: "invalid_role" };

      if (typeof turn.value !== "string") {
        return { ok: false, reason: "missing_content" };
      }

      const content = turn.value.trim();
      if (content === "") return { ok: false, reason: "missing_content" };
      if (content.length > VLM_MAX_TURN_CHARS) {
        return { ok: false, reason: "content_too_long" };
      }

      turns.push({ role, content });
    }

    return { ok: true, turns, kind: "qa" };
  }

  const rawTurns = record.turns ?? record.messages;
  if (rawTurns !== undefined && rawTurns !== null) {
    if (!Array.isArray(rawTurns)) return { ok: false, reason: "invalid_conversation" };

    const turns: RawTurn[] = [];
    for (const entry of rawTurns) {
      const turn = recordOf(entry);
      if (!turn) return { ok: false, reason: "invalid_conversation" };

      if (turn.role !== "user" && turn.role !== "assistant") {
        return { ok: false, reason: "invalid_role" };
      }
      if (typeof turn.content !== "string") {
        return { ok: false, reason: "missing_content" };
      }

      const content = turn.content.trim();
      if (content === "") return { ok: false, reason: "missing_content" };
      if (content.length > VLM_MAX_TURN_CHARS) {
        return { ok: false, reason: "content_too_long" };
      }

      turns.push({ role: turn.role, content });
    }

    return { ok: true, turns, kind: "qa" };
  }

  if (record.question !== undefined) {
    if (typeof record.question !== "string" || record.question.trim() === "") {
      return { ok: false, reason: "empty_question" };
    }
    if (typeof record.answer !== "string" || record.answer.trim() === "") {
      return { ok: false, reason: "empty_answer" };
    }

    const question = record.question.trim();
    const answer = record.answer.trim();
    if (question.length > VLM_MAX_TURN_CHARS || answer.length > VLM_MAX_TURN_CHARS) {
      return { ok: false, reason: "content_too_long" };
    }

    return {
      ok: true,
      kind: "qa",
      turns: [
        { role: "user", content: question },
        { role: "assistant", content: answer },
      ],
    };
  }

  if (record.caption !== undefined) {
    if (typeof record.caption !== "string" || record.caption.trim() === "") {
      return { ok: false, reason: "empty_caption" };
    }

    const caption = record.caption.trim();
    if (caption.length > VLM_MAX_TURN_CHARS) {
      return { ok: false, reason: "content_too_long" };
    }

    return {
      ok: true,
      kind: "caption",
      turns: [
        { role: "user", content: `<image>\n${captionPrompt}` },
        { role: "assistant", content: caption },
      ],
    };
  }

  return { ok: false, reason: "invalid_conversation" };
}

function readSourceRowIds(value: unknown): { ok: true; ids: string[] } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, ids: [] };

  const list = Array.isArray(value) ? value : [value];
  if (list.length > VLM_MAX_SOURCE_ROW_IDS) return { ok: false };

  const ids: string[] = [];
  for (const entry of list) {
    if (typeof entry !== "string" && typeof entry !== "number") return { ok: false };

    const id = String(entry).trim();
    if (id === "" || id.length > VLM_MAX_SOURCE_ROW_ID_CHARS) return { ok: false };
    if (!ids.includes(id)) ids.push(id);
  }

  return { ok: true, ids };
}

function readMeta(
  record: Record<string, unknown>,
  options: VlmParseOptions,
): { ok: true; meta: VlmSourceMeta } | { ok: false; reason: string } {
  const sourceName = optionalText(
    record.source_name ?? record.sourceName ?? options.fileSourceName,
    VLM_MAX_SOURCE_NAME,
  );
  if (sourceName === "too_long") return { ok: false, reason: "source_too_long" };

  const sourceItemRaw = record.id ?? record.source_item_id ?? record.sourceItemId;
  const sourceItemId =
    typeof sourceItemRaw === "string" || typeof sourceItemRaw === "number"
      ? String(sourceItemRaw).trim()
      : null;
  if (sourceItemId !== null && sourceItemId.length > VLM_MAX_SOURCE_ITEM_ID) {
    return { ok: false, reason: "source_too_long" };
  }

  const license = optionalText(record.license, VLM_MAX_LICENSE);
  if (license === "too_long") return { ok: false, reason: "source_too_long" };

  const attribution = optionalText(record.attribution, VLM_MAX_ATTRIBUTION);
  if (attribution === "too_long") return { ok: false, reason: "source_too_long" };

  const imageUrl = optionalText(
    record.image_url ?? record.imageUrl,
    VLM_MAX_IMAGE_URL,
  );
  if (imageUrl === "too_long") return { ok: false, reason: "source_too_long" };

  const rawFileSha = trimmedText(record.image_sha256 ?? record.imageSha256);
  const imageSha256 = rawFileSha ? rawFileSha.toLowerCase() : null;
  if (imageSha256 !== null && !/^[0-9a-f]{64}$/.test(imageSha256)) {
    return { ok: false, reason: "invalid_image_sha256" };
  }

  const rawSourceSha = trimmedText(
    record.image_source_sha256 ?? record.imageSourceSha256,
  );
  const imageSourceSha256 = rawSourceSha ? rawSourceSha.toLowerCase() : null;
  if (imageSourceSha256 !== null && !/^[0-9a-f]{64}$/.test(imageSourceSha256)) {
    return { ok: false, reason: "invalid_image_sha256" };
  }

  const rowIds = readSourceRowIds(record.source_row_ids ?? record.sourceRowIds);
  if (!rowIds.ok) return { ok: false, reason: "source_row_ids_too_long" };

  return {
    ok: true,
    meta: {
      sourceName: sourceName ?? null,
      sourceRowIds: rowIds.ids,
      sourceItemId: sourceItemId && sourceItemId !== "" ? sourceItemId : null,
      imageUrl: imageUrl ?? null,
      imageSha256,
      imageSourceSha256,
      license: license ?? null,
      attribution: attribution ?? null,
    },
  };
}

/** Validates one parsed row object. `rowIndex` is assigned by the caller. */
export function parseVlmRow(
  value: unknown,
  rowIndex: number,
  options: VlmParseOptions = {},
): VlmRowParse {
  const record = recordOf(value);
  if (!record) return { ok: false, reason: "not_an_object", detail: null };

  const image = readImageRef(record);
  if (!image.ok) return { ok: false, reason: image.reason, detail: null };

  const maxTurns = clampMaxTurns(options.maxTurns);
  const captionPrompt = options.captionPrompt?.trim()
    ? options.captionPrompt.trim()
    : VLM_CAPTION_PROMPT_FALLBACK;
  const rawTurns = readRawTurns(record, captionPrompt);
  if (!rawTurns.ok) return { ok: false, reason: rawTurns.reason, detail: null };

  const turns = rawTurns.turns;
  if (turns.length < VLM_MIN_TURNS) {
    return { ok: false, reason: "too_few_turns", detail: null };
  }
  if (turns.length > maxTurns) {
    return {
      ok: false,
      reason: "too_many_turns",
      detail: `This sample has ${turns.length} turns, the cap is ${maxTurns}.`,
    };
  }
  if (turns.length % 2 !== 0) {
    return { ok: false, reason: "must_end_assistant", detail: null };
  }
  for (let index = 0; index < turns.length; index += 1) {
    const expected: VlmRole = index % 2 === 0 ? "user" : "assistant";
    if (turns[index].role !== expected) {
      return { ok: false, reason: "roles_not_alternating", detail: null };
    }
  }

  const meta = readMeta(record, options);
  if (!meta.ok) return { ok: false, reason: meta.reason, detail: null };

  return {
    ok: true,
    row: {
      rowIndex,
      imageRef: image.ref,
      meta: meta.meta,
      turns,
      kind: rawTurns.kind,
    },
  };
}

/** Parses one JSONL row or one JSON array element. */
export function parseVlmRowRaw(
  raw: string,
  rowIndex: number,
  options: VlmParseOptions = {},
): VlmRowParse {
  if (raw.trim() === "") {
    return { ok: false, reason: "empty_row", detail: null };
  }

  if (new TextEncoder().encode(raw).length > VLM_MAX_ROW_BYTES) {
    return { ok: false, reason: "row_too_large", detail: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_json", detail: raw.slice(0, 300) };
  }

  return parseVlmRow(parsed, rowIndex, options);
}

function mergeMeta(target: VlmSourceMeta, next: VlmSourceMeta): void {
  target.sourceName ??= next.sourceName;
  target.sourceItemId ??= next.sourceItemId;
  target.imageUrl ??= next.imageUrl;
  target.imageSha256 ??= next.imageSha256;
  target.imageSourceSha256 ??= next.imageSourceSha256;
  target.license ??= next.license;
  target.attribution ??= next.attribution;
}

/**
 * Groups parsed rows that share an image identity into one sample.
 *
 * The source dataset has one row per question and answer for the same image,
 * so this is the normal path, not the exception. A group keeps file order,
 * never exceeds maxTurns, and drops an identical pair that repeats.
 */
export function buildVlmSamples(
  rows: readonly VlmParsedRow[],
  options: VlmParseOptions = {},
): VlmSampleBuild {
  const maxTurns = clampMaxTurns(options.maxTurns);
  const samples = new Map<string, VlmSample>();
  const seenPairs = new Map<string, Set<string>>();
  const errors: VlmRowError[] = [];

  for (const row of rows) {
    const key = vlmImageKey({
      imageSourceSha256: row.meta.imageSourceSha256,
      imageRef: row.imageRef,
    });

    let sample = samples.get(key);
    if (!sample) {
      sample = {
        rowIndex: row.rowIndex,
        imageRef: row.imageRef,
        meta: { ...row.meta },
        turns: [],
        sourceRowIds: [],
        kind: row.kind,
      };
      samples.set(key, sample);
      seenPairs.set(key, new Set());
    } else {
      mergeMeta(sample.meta, row.meta);
    }

    if (sample.kind !== row.kind) {
      errors.push({
        rowIndex: row.rowIndex,
        reason: "mixed_kind",
        detail: `Image ${row.imageRef} was grouped as ${sample.kind} and ${row.kind}`,
      });
      continue;
    }

    const pairKey = row.turns
      .map((turn) => `${turn.role}\u0000${turn.content}`)
      .join("\u0001");

    const seen = seenPairs.get(key)!;
    if (seen.has(pairKey)) {
      errors.push({
        rowIndex: row.rowIndex,
        reason: "duplicate_row",
        detail: `Repeated pair for image ${row.imageRef}`,
      });
      continue;
    }

    if (sample.turns.length + row.turns.length > maxTurns) {
      errors.push({
        rowIndex: row.rowIndex,
        reason: "group_turn_limit",
        detail: `Image ${row.imageRef} is capped at ${maxTurns} turns`,
      });
      continue;
    }

    seen.add(pairKey);
    sample.turns.push(...row.turns);

    const ids =
      row.meta.sourceRowIds.length > 0
        ? row.meta.sourceRowIds
        : [String(row.rowIndex)];
    for (const id of ids) {
      if (!sample.sourceRowIds.includes(id)) sample.sourceRowIds.push(id);
    }
  }

  return { samples: [...samples.values()], errors };
}

/** Parses and groups a whole chunk of raw rows, in file order. */
export function buildVlmChunk(
  raws: readonly { raw: string; rowIndex: number }[],
  options: VlmParseOptions = {},
): VlmSampleBuild {
  const parsed: VlmParsedRow[] = [];
  const errors: VlmRowError[] = [];

  for (const entry of raws) {
    const result = parseVlmRowRaw(entry.raw, entry.rowIndex, options);
    if (result.ok) {
      parsed.push(result.row);
    } else {
      errors.push({
        rowIndex: entry.rowIndex,
        reason: result.reason,
        detail: result.detail,
      });
    }
  }

  const grouped = buildVlmSamples(parsed, options);

  return {
    samples: grouped.samples,
    errors: [...errors, ...grouped.errors].sort(
      (left, right) => left.rowIndex - right.rowIndex,
    ),
  };
}
