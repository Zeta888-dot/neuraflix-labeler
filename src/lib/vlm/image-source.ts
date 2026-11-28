/**
 * Matching a row's image reference to a file in the selected folder or zip.
 * Pure and deterministic so the same rules run in the browser and under test.
 *
 * Rules, in order:
 *   1. exact relative path, with or without the selected folder's top segment
 *   2. exact base name
 *   3. base name without its extension
 *   4. the row id plus an accepted image extension
 *
 * Two matches at the same rule are ambiguous and reject the row. Nothing is
 * guessed from a fuzzy or case-insensitive match.
 */

import {
  imageRefBaseName,
  imageRefStem,
  normalizeImageRef,
} from "./paths";

export const VLM_SOURCE_IMAGE_EXTENSIONS = [
  "jpg",
  "jpeg",
  "png",
  "webp",
] as const;

export type VlmSourceImageExt = (typeof VLM_SOURCE_IMAGE_EXTENSIONS)[number];

export type VlmImageSourceEntry = {
  path: string;
  size?: number;
};

export type VlmImageIndex<T extends VlmImageSourceEntry> = {
  entries: T[];
  byVariant: Map<string, T[]>;
};

export type VlmImageMatch<T extends VlmImageSourceEntry> =
  | { ok: true; entry: T; rule: "path" | "base" | "stem" | "id" }
  | {
      ok: false;
      reason: "image_not_found" | "image_ambiguous" | "unsupported_image_type";
      detail: string | null;
    };

function variantKey(value: string): string {
  return normalizeImageRef(value).toLowerCase();
}

export function imageExtension(path: string): VlmSourceImageExt | null {
  const name = imageRefBaseName(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 1 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1);
  return (VLM_SOURCE_IMAGE_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as VlmSourceImageExt)
    : null;
}

export function isSupportedImagePath(path: string): boolean {
  return imageExtension(path) !== null;
}

function variantsFor(path: string): string[] {
  const normalized = normalizeImageRef(path);
  if (normalized === "") return [];

  const variants = new Set<string>();
  const add = (value: string) => {
    const key = variantKey(value);
    if (key !== "") variants.add(key);
  };

  add(normalized);

  const slash = normalized.indexOf("/");
  if (slash >= 0 && slash < normalized.length - 1) {
    add(normalized.slice(slash + 1));
  }

  add(imageRefBaseName(normalized));
  add(imageRefStem(normalized));

  return [...variants];
}

export function buildVlmImageIndex<T extends VlmImageSourceEntry>(
  input: readonly T[],
): VlmImageIndex<T> {
  const entries: T[] = [];
  const byVariant = new Map<string, T[]>();
  const seenPaths = new Set<string>();

  for (const entry of input) {
    const normalized = normalizeImageRef(entry.path);
    if (normalized === "" || seenPaths.has(normalized)) continue;
    seenPaths.add(normalized);
    entries.push(entry);

    for (const variant of variantsFor(normalized)) {
      const list = byVariant.get(variant);
      if (list) list.push(entry);
      else byVariant.set(variant, [entry]);
    }
  }

  return { entries, byVariant };
}

function uniqueEntry<T extends VlmImageSourceEntry>(
  list: T[] | undefined,
): { status: "none" } | { status: "one"; entry: T } | { status: "many"; entries: T[] } {
  if (!list || list.length === 0) return { status: "none" };
  const unique = [...new Map(list.map((entry) => [entry.path, entry])).values()];
  if (unique.length === 1) return { status: "one", entry: unique[0] };
  return { status: "many", entries: unique };
}

function matchVariant<T extends VlmImageSourceEntry>(
  index: VlmImageIndex<T>,
  value: string,
): VlmImageMatch<T> | null {
  const unique = uniqueEntry(index.byVariant.get(variantKey(value)));
  if (unique.status === "one") return { ok: true, entry: unique.entry, rule: "path" };
  if (unique.status === "many") {
    return {
      ok: false,
      reason: "image_ambiguous",
      detail: unique.entries
        .slice(0, 3)
        .map((entry) => entry.path)
        .join(", "),
    };
  }
  return null;
}

export function resolveVlmImage<T extends VlmImageSourceEntry>(
  index: VlmImageIndex<T>,
  imageRef: string,
  sourceItemId?: string | null,
): VlmImageMatch<T> {
  const ref = normalizeImageRef(imageRef);
  if (ref === "") {
    return { ok: false, reason: "image_not_found", detail: "The row has no image." };
  }

  const direct = matchVariant(index, ref);
  if (direct) {
    if (direct.ok && !isSupportedImagePath(direct.entry.path)) {
      return {
        ok: false,
        reason: "unsupported_image_type",
        detail: direct.entry.path,
      };
    }
    return direct;
  }

  const base = matchVariant(index, imageRefBaseName(ref));
  if (base) {
    if (base.ok && !isSupportedImagePath(base.entry.path)) {
      return {
        ok: false,
        reason: "unsupported_image_type",
        detail: base.entry.path,
      };
    }
    return base;
  }

  const stem = matchVariant(index, imageRefStem(ref));
  if (stem) {
    if (stem.ok && !isSupportedImagePath(stem.entry.path)) {
      return {
        ok: false,
        reason: "unsupported_image_type",
        detail: stem.entry.path,
      };
    }
    return stem;
  }

  if (sourceItemId && sourceItemId.trim() !== "") {
    const id = sourceItemId.trim().toLowerCase();
    for (const ext of VLM_SOURCE_IMAGE_EXTENSIONS) {
      const found = matchVariant(index, `${id}.${ext}`);
      if (found) {
        if (found.ok && !isSupportedImagePath(found.entry.path)) {
          return {
            ok: false,
            reason: "unsupported_image_type",
            detail: found.entry.path,
          };
        }
        return found;
      }
    }
  }

  return {
    ok: false,
    reason: "image_not_found",
    detail: `No file matches ${ref}.`,
  };
}
