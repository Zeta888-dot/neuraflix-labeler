/**
 * Shared VLM shapes. Pure data only: imported by the import client, the
 * contributor workspace, the server actions and the tests.
 *
 * One image is one sample. A sample carries its English turns, so the normal
 * case is one image with many question and answer turns.
 */

export type VlmRole = "user" | "assistant";

/** Question and answer samples and caption samples share one image table. */
export type VlmItemKind = "qa" | "caption";

export type VlmTurn = {
  role: VlmRole;
  content: string;
};

/** The English side of one sample, as stored in `vlm_items.english`. */
export type VlmEnglish = { turns: VlmTurn[] };

/** Dataset provenance. Every field is optional except the image reference. */
export type VlmSourceMeta = {
  sourceName: string | null;
  sourceRowIds: string[];
  sourceItemId: string | null;
  imageUrl: string | null;
  /** Sha256 of the prepared image file, used to verify the bytes the browser reads. */
  imageSha256: string | null;
  /** Sha256 of the original source image, provenance only. */
  imageSourceSha256: string | null;
  license: string | null;
  attribution: string | null;
};

/** One parsed source row: one image and at least one question and answer pair. */
export type VlmParsedRow = {
  rowIndex: number;
  /** The image field exactly as the file wrote it, used for matching and hashing. */
  imageRef: string;
  meta: VlmSourceMeta;
  turns: VlmTurn[];
  kind: VlmItemKind;
};

/** One grouped sample, ready for a chunk. */
export type VlmSample = {
  /** One-based file row of the first row in the group. */
  rowIndex: number;
  imageRef: string;
  meta: VlmSourceMeta;
  turns: VlmTurn[];
  /** Dataset row ids, or the file row indices when the file has none. */
  sourceRowIds: string[];
  kind: VlmItemKind;
};

export type VlmRowError = {
  rowIndex: number;
  reason: string;
  detail: string | null;
};

/** A Khowar draft: one value slot per part, aligned with splitParts. */
export type VlmDraftTurn = {
  role: VlmRole;
  parts: string[];
};

export type VlmDraft = {
  turns: VlmDraftTurn[];
  /**
   * One full machine draft per turn, or null. V3 never generates a draft; the
   * field exists so a draft can be shown, edited and recorded later without a
   * second draft shape.
   */
  machineDrafts: (string | null)[];
};

export type VlmPartErrors = {
  form: string | null;
  /** Keyed `${turnIndex}:${partIndex}`. */
  parts: Record<string, string>;
};

export type VlmProgress = {
  filled: number;
  total: number;
  turnsComplete: number;
  percent: number;
};
