import { isValidStoragePath } from "./paths";
import type {
  VlmEnglish,
  VlmItemKind,
  VlmPartErrors,
  VlmRole,
} from "./types";

/**
 * Shapes shared by the VLM server actions and the contributor screen, plus the
 * one place RPC and storage errors become readable text. No server-only import
 * lives here, so the error mapping and claim parser can be unit tested.
 */

export type VlmWorkItem = {
  id: string;
  kind: VlmItemKind;
  english: VlmEnglish;
  source: string | null;
  imagePath: string;
  imageWidth: number;
  imageHeight: number;
  targetCount: number;
  claimedUntil: string | null;
};

export type VlmPauseReason = "database" | "storage" | "rate";

export type VlmClaim =
  | {
      status: "claimed";
      item: VlmWorkItem;
      imageUrl: string | null;
      imageError: string | null;
    }
  | { status: "empty"; skipped: number }
  | { status: "paused"; reason: VlmPauseReason; message: string }
  | { status: "error"; message: string };

export type VlmWorkspace = {
  claim: VlmClaim;
  submittedThisHour: number | null;
  hourlyLimit: number;
};

export type VlmActionError = {
  message: string;
  code: string | null;
  retry: boolean;
};

export type VlmSubmitResult =
  | { status: "submitted"; workspace: VlmWorkspace }
  | {
      status: "invalid";
      errors: VlmPartErrors;
      warnings: string[];
    }
  | { status: "warnings"; warnings: string[] }
  | { status: "expired"; workspace: VlmWorkspace }
  | ({ status: "error" } & VlmActionError);

export type VlmQueueResult =
  | { status: "ok"; workspace: VlmWorkspace }
  | ({ status: "error" } & VlmActionError);

export type VlmImageResult =
  | { status: "ok"; url: string }
  | ({ status: "error" } & VlmActionError);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function roleValue(value: unknown): VlmRole | null {
  return value === "user" || value === "assistant" ? value : null;
}

function parseEnglish(value: unknown): VlmEnglish | null {
  let payload = value;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }

  const row = record(payload);
  if (!row || !Array.isArray(row.turns) || row.turns.length < 2) return null;

  const turns: VlmEnglish["turns"] = [];
  for (const entry of row.turns) {
    const turn = record(entry);
    if (!turn) return null;
    const role = roleValue(turn.role);
    const content = text(turn.content);
    if (!role || content === null || content.trim() === "") return null;
    turns.push({ role, content });
  }

  return { turns };
}

/** Accepts both the Postgres `out_*` columns and camelCase test payloads. */
export function parseVlmClaimRow(value: unknown): VlmWorkItem | null {
  const row = record(value);
  if (!row) return null;

  const id = text(row.out_item_id) ?? text(row.item_id) ?? text(row.id);
  const english = parseEnglish(row.out_english ?? row.english);
  const imagePath =
    text(row.out_image_path) ?? text(row.image_path) ?? text(row.imagePath);
  if (!id || !english || !imagePath || !isValidStoragePath(imagePath)) {
    return null;
  }

  const kindValue = text(row.out_kind) ?? text(row.kind);
  const kind: VlmItemKind = kindValue === "caption" ? "caption" : "qa";
  const imageWidth =
    numberValue(row.out_image_width) ?? numberValue(row.image_width) ?? 0;
  const imageHeight =
    numberValue(row.out_image_height) ?? numberValue(row.image_height) ?? 0;

  return {
    id,
    kind,
    english,
    source:
      text(row.out_source) ?? text(row.source_name) ?? text(row.source) ?? null,
    imagePath,
    imageWidth: imageWidth > 0 ? imageWidth : 1,
    imageHeight: imageHeight > 0 ? imageHeight : 1,
    targetCount: Math.max(
      1,
      numberValue(row.out_target_count) ?? numberValue(row.target_count) ?? 1,
    ),
    claimedUntil:
      text(row.out_claimed_until) ?? text(row.claimed_until) ?? null,
  };
}

export function vlmPauseMessage(reason: VlmPauseReason): string {
  switch (reason) {
    case "database":
      return "VLM work is paused by the database pause setting. Try again when an admin resumes uploads.";
    case "storage":
      return "VLM work is paused because the image storage budget is full. Try again after an admin frees space or raises the budget.";
    case "rate":
      return "You reached the submission limit for this hour. Try again later; your place in the queue is safe.";
  }
}

/**
 * Maps a database or network failure to a message the contributor can act on.
 * The raw message is logged by the server action, never appended silently.
 */
export function vlmRpcError(
  message: string | null | undefined,
  code: string | null = null,
): VlmActionError {
  const value = message ?? "";

  if (value.includes("VLM_PAUSE_DB")) {
    return { message: vlmPauseMessage("database"), code: "VLM_PAUSE_DB", retry: true };
  }
  if (value.includes("VLM_PAUSE_STORAGE") || value.includes("VLM_STORAGE_FULL")) {
    return { message: vlmPauseMessage("storage"), code: "VLM_STORAGE_FULL", retry: true };
  }
  if (value.includes("VLM_RATE_LIMIT") || value.includes("RATE_LIMIT")) {
    return { message: vlmPauseMessage("rate"), code: "RATE_LIMIT", retry: true };
  }
  if (value.includes("CLAIMED_BY_OTHER")) {
    return {
      message:
        "Another contributor is working on this sample. Retry to load a different one.",
      code: "CLAIMED_BY_OTHER",
      retry: true,
    };
  }
  if (value.includes("CLAIM_EXPIRED")) {
    return {
      message:
        "Your claim expired. Retry to renew it, or load the next sample. Your saved draft is still in this browser.",
      code: "CLAIM_EXPIRED",
      retry: true,
    };
  }
  if (value.includes("ALREADY_SUBMITTED")) {
    return {
      message: "You already submitted this sample. Load the next one.",
      code: "ALREADY_SUBMITTED",
      retry: true,
    };
  }
  if (value.includes("DRAFT_UNCHANGED")) {
    return {
      message: "The machine draft is unchanged. Edit it before submitting.",
      code: "DRAFT_UNCHANGED",
      retry: false,
    };
  }
  if (value.includes("KHOWAR_SCRIPT") || value.includes("KHOWAR_LATIN")) {
    return {
      message:
        "The Khowar text did not pass the script check. Fix the highlighted fields and try again.",
      code: "KHOWAR_SCRIPT",
      retry: true,
    };
  }
  if (value.includes("INVALID_TURNS")) {
    return {
      message:
        "The sample changed while you were typing. Reload it and try again. Your draft is still in this browser.",
      code: "INVALID_TURNS",
      retry: true,
    };
  }
  if (value.includes("INVALID_NOTE")) {
    return {
      message: "Add a short note about the image, then try again.",
      code: "INVALID_NOTE",
      retry: true,
    };
  }
  if (value.includes("VLM_PAUSED")) {
    return {
      message: "This batch is paused. Try again after an admin resumes it.",
      code: "VLM_PAUSED",
      retry: true,
    };
  }
  if (value.includes("VLM_COMPLETED")) {
    return {
      message: "This sample is already complete. Load the next one.",
      code: "VLM_COMPLETED",
      retry: true,
    };
  }

  return {
    message: "The request failed. Try again. If it keeps failing, tell an admin.",
    code,
    retry: true,
  };
}
