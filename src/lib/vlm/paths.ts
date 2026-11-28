/**
 * Path rules for the VLM module.
 *
 * Storage: vlm-images/<uploader uuid>/<batch uuid>/<row index, 6 digits>.<ext>
 * Local:   data/vlm/<item uuid>/image.<ext>
 * Export:  vlm/images/<item uuid>.<ext>
 *
 * Row index is stable for one file, so retrying a chunk overwrites the same
 * object instead of leaving a second copy behind.
 */

export const VLM_BUCKET = "vlm-images";

export const VLM_IMAGE_EXTENSIONS = ["webp", "jpg"] as const;

export type VlmImageExt = (typeof VLM_IMAGE_EXTENSIONS)[number];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STORAGE_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9]{6})\.(webp|jpg)$/i;

const ROW_INDEX_MAX = 999_999;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isVlmImageExt(value: unknown): value is VlmImageExt {
  return (
    typeof value === "string" &&
    (VLM_IMAGE_EXTENSIONS as readonly string[]).includes(value)
  );
}

export function extensionForMime(mime: string | null | undefined): VlmImageExt | null {
  const type = (mime ?? "").toLowerCase().split(";")[0].trim();
  if (type === "image/webp") return "webp";
  if (type === "image/jpeg" || type === "image/jpg") return "jpg";
  return null;
}

export function mimeForExtension(ext: VlmImageExt): "image/webp" | "image/jpeg" {
  return ext === "webp" ? "image/webp" : "image/jpeg";
}

/** Six digits, so paths sort in file order and never need a second separator. */
export function paddedRowIndex(rowIndex: number): string {
  if (!Number.isInteger(rowIndex) || rowIndex < 1 || rowIndex > ROW_INDEX_MAX) {
    throw new Error(`Row index out of range: ${rowIndex}`);
  }
  return String(rowIndex).padStart(6, "0");
}

/** `<uploader>/<batch>/<row>.<ext>`, the object name inside vlm-images. */
export function storageImagePath(input: {
  uploaderId: string;
  batchId: string;
  rowIndex: number;
  ext: VlmImageExt;
}): string {
  if (!isUuid(input.uploaderId)) throw new Error("Invalid uploader id");
  if (!isUuid(input.batchId)) throw new Error("Invalid batch id");

  return `${input.uploaderId.toLowerCase()}/${input.batchId.toLowerCase()}/${paddedRowIndex(input.rowIndex)}.${input.ext}`;
}

export type ParsedStoragePath = {
  uploaderId: string;
  batchId: string;
  rowIndex: number;
  ext: VlmImageExt;
};

export function parseStoragePath(path: string): ParsedStoragePath | null {
  const match = STORAGE_PATTERN.exec(path);
  if (!match) return null;

  return {
    uploaderId: match[1].toLowerCase(),
    batchId: match[2].toLowerCase(),
    rowIndex: Number.parseInt(match[3], 10),
    ext: match[4].toLowerCase() as VlmImageExt,
  };
}

export function isValidStoragePath(path: string): boolean {
  return parseStoragePath(path) !== null;
}

export function isOwnStoragePath(
  path: string,
  uploaderId: string,
  batchId: string,
): boolean {
  const parsed = parseStoragePath(path);
  if (!parsed) return false;

  return (
    parsed.uploaderId === uploaderId.toLowerCase() &&
    parsed.batchId === batchId.toLowerCase()
  );
}

/** Path inside the Storage bucket. The bucket name is not part of it. */
export function bucketObjectPath(path: string): string {
  return `vlm-images/${path}`;
}

/** Relative path inside data/vlm. */
export function localImageFile(itemId: string, ext: VlmImageExt): string {
  if (!isUuid(itemId)) throw new Error("Invalid item id");
  return `${itemId.toLowerCase()}/image.${ext}`;
}

/** Relative path inside the vlm export folder. */
export function exportImageFile(itemId: string, ext: VlmImageExt): string {
  if (!isUuid(itemId)) throw new Error("Invalid item id");
  return `images/${itemId.toLowerCase()}.${ext}`;
}

/**
 * Image references from a file: forward slashes, no leading `./`, no repeated
 * slash, trimmed. Case is kept because some datasets use it in file names.
 */
export function normalizeImageRef(ref: string): string {
  const normalized = ref
    .replace(/\\/g, "/")
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/{2,}/g, "/");

  return normalized === "/" ? "" : normalized;
}

export function imageRefBaseName(ref: string): string {
  const normalized = normalizeImageRef(ref);
  if (normalized === "") return "";

  const segments = normalized.split("/");
  return segments[segments.length - 1] ?? "";
}

/** Base name without its extension, for the third matching rule. */
export function imageRefStem(ref: string): string {
  const base = imageRefBaseName(ref);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** A URL image is refused: the prep script downloads images, the app never does. */
export function isUrlImageRef(ref: string): boolean {
  return /^(https?:\/\/|file:)/i.test(ref.trim());
}
