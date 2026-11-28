import { VLM_MAX_TURN_CHARS } from "./limits";
import { splitParts } from "./tokens";
import type { VlmDraft, VlmEnglish, VlmRole } from "./types";

/**
 * VLM drafts live in IndexedDB, one record per contributor and sample. The
 * record is scoped by user id so a second account on the same browser never
 * sees the first account's text. The database name is separate from the OCR
 * database on purpose: opening a new object store with a higher version would
 * force the OCR connection to close.
 */

export const VLM_DRAFT_SCHEMA_VERSION = 1;
export const VLM_DRAFT_DB = "neuraflix-labeler-vlm";
export const VLM_DRAFT_STORE = "vlm-drafts";
export const VLM_DRAFT_KEY_PREFIX = "vlm-draft:";
export const VLM_ZOOM_KEY = "labeler.vlm.image-zoom";

const DB_VERSION = 1;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

export type VlmDraftRecord = {
  key: string;
  schemaVersion: number;
  userId: string;
  itemId: string;
  updatedAt: number;
  turns: Array<{ role: VlmRole; parts: string[] }>;
  machineDrafts: Array<string | null>;
};

export type VlmDraftRead =
  | { draft: VlmDraft; error: null }
  | { draft: null; error: string | null };

function isRole(value: unknown): value is VlmRole {
  return value === "user" || value === "assistant";
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** Pure parser for a stored record, so Node tests can cover the shape rules. */
export function parseVlmDraftRecord(
  value: unknown,
  source: VlmEnglish,
): VlmDraft | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;

  if (record.schemaVersion !== VLM_DRAFT_SCHEMA_VERSION) return null;
  if (!Array.isArray(record.turns)) return null;
  if (record.turns.length !== source.turns.length) return null;

  const turns: VlmDraft["turns"] = [];
  for (let turnIndex = 0; turnIndex < source.turns.length; turnIndex += 1) {
    const entry = record.turns[turnIndex];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;

    const expectedRole = source.turns[turnIndex].role;
    if (row.role !== expectedRole || !isRole(row.role)) return null;
    if (!Array.isArray(row.parts)) return null;

    const expectedParts = splitParts(source.turns[turnIndex].content);
    if (row.parts.length !== expectedParts.length) return null;

    const parts: string[] = [];
    for (const part of row.parts) {
      if (typeof part !== "string" || part.length > VLM_MAX_TURN_CHARS) return null;
      parts.push(part);
    }

    turns.push({ role: row.role, parts });
  }

  const machineDrafts: Array<string | null> = source.turns.map(() => null);
  if (record.machineDrafts !== undefined) {
    if (!Array.isArray(record.machineDrafts)) return null;
    if (record.machineDrafts.length !== source.turns.length) return null;

    for (let index = 0; index < record.machineDrafts.length; index += 1) {
      const draft = record.machineDrafts[index];
      if (!isStringOrNull(draft)) return null;
      if (typeof draft === "string" && draft.length > VLM_MAX_TURN_CHARS) return null;
      machineDrafts[index] = draft;
    }
  }

  const draft: VlmDraft = { turns, machineDrafts };
  return hasVlmDraftText(draft) ? draft : null;
}

export function hasVlmDraftText(draft: VlmDraft): boolean {
  if (draft.machineDrafts.some((entry) => entry?.trim())) return true;
  return draft.turns.some((turn) => turn.parts.some((part) => part.trim() !== ""));
}

function draftKey(userId: string, itemId: string): string {
  return `${VLM_DRAFT_KEY_PREFIX}${userId}:${itemId}`;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDraftDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is not available in this browser."));
  }

  if (databasePromise) return databasePromise;

  databasePromise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;

    try {
      request = indexedDB.open(VLM_DRAFT_DB, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(VLM_DRAFT_STORE)) {
        database.createObjectStore(VLM_DRAFT_STORE, { keyPath: "key" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("The draft database could not be opened."));
    request.onblocked = () =>
      reject(new Error("The draft database is blocked by another tab."));
  }).catch((error) => {
    databasePromise = null;
    throw error;
  });

  return databasePromise;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("The draft request failed."));
  });
}

/** Reads one draft. A bad record is reported, not silently discarded. */
export async function readVlmDraft(
  userId: string,
  itemId: string,
  source: VlmEnglish,
): Promise<VlmDraftRead> {
  try {
    const database = await openDraftDatabase();
    const transaction = database.transaction(VLM_DRAFT_STORE, "readonly");
    const store = transaction.objectStore(VLM_DRAFT_STORE);
    const record = await requestResult<unknown>(
      store.get(draftKey(userId, itemId)),
    );

    if (!record) return { draft: null, error: null };
    const parsed = parseVlmDraftRecord(record, source);
    if (parsed) return { draft: parsed, error: null };

    return {
      draft: null,
      error:
        "The saved draft could not be read. It may be from an older version. Keep typing and save again to replace it.",
    };
  } catch (error) {
    return {
      draft: null,
      error:
        error instanceof Error
          ? error.message
          : "The draft could not be read from this browser.",
    };
  }
}

/** Writes one draft. Throws with a readable message so the UI can offer retry. */
export async function writeVlmDraft(
  userId: string,
  itemId: string,
  draft: VlmDraft,
): Promise<void> {
  try {
    const database = await openDraftDatabase();
    const transaction = database.transaction(VLM_DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(VLM_DRAFT_STORE);

    const record: VlmDraftRecord = {
      key: draftKey(userId, itemId),
      schemaVersion: VLM_DRAFT_SCHEMA_VERSION,
      userId,
      itemId,
      updatedAt: Date.now(),
      turns: draft.turns,
      machineDrafts: draft.machineDrafts,
    };

    await new Promise<void>((resolve, reject) => {
      store.put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("The draft transaction failed."));
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("The draft transaction was aborted."));
    });
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `The draft could not be saved in this browser. ${error.message}`
        : "The draft could not be saved in this browser.",
    );
  }
}

/** Removes one draft. A failure is not fatal, but it is returned to the caller. */
export async function clearVlmDraft(
  userId: string,
  itemId: string,
): Promise<boolean> {
  try {
    const database = await openDraftDatabase();
    const transaction = database.transaction(VLM_DRAFT_STORE, "readwrite");
    const store = transaction.objectStore(VLM_DRAFT_STORE);

    await new Promise<void>((resolve, reject) => {
      store.delete(draftKey(userId, itemId));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("The draft transaction failed."));
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("The draft transaction was aborted."));
    });

    return true;
  } catch {
    return false;
  }
}

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

/** The lightbox zoom from the last visit, 1 to 3. */
export function readVlmZoom(): number {
  if (typeof window === "undefined") return MIN_ZOOM;
  try {
    const raw = window.localStorage.getItem(VLM_ZOOM_KEY);
    if (!raw) return MIN_ZOOM;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampZoom(parsed) : MIN_ZOOM;
  } catch {
    return MIN_ZOOM;
  }
}

/** Persists the lightbox zoom. Storage failures leave the current zoom usable. */
export function writeVlmZoom(value: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(VLM_ZOOM_KEY, String(clampZoom(value)));
  } catch {
    // A blocked localStorage only loses the preference, not the text.
  }
}
