import {
  KHOWAR_MAX_LATIN_RATIO,
  KHOWAR_MIN_ARABIC_RATIO,
  khowarLetterStats,
} from "../khowar";

/**
 * Special tokens such as `<image>` are fixed structure, not text to translate.
 * A turn is split into text parts and token parts, the contributor fills one
 * Khowar field per editable text part, and the turn is recomposed with the
 * tokens in their exact positions and the exact same separators.
 */

export const VLM_TOKEN_SOURCE = "<[A-Za-z0-9_|:/-]+>";
export const VLM_TOKEN_PATTERN = new RegExp(VLM_TOKEN_SOURCE, "g");

export type VlmPartKind = "token" | "text";

export type VlmPart = {
  kind: VlmPartKind;
  value: string;
};

/**
 * Splits one turn. Text between tokens is kept exactly, including newlines and
 * repeated spaces, and an empty text part is kept so recomposition can rebuild
 * the turn byte for byte.
 */
export function splitParts(content: string): VlmPart[] {
  const parts: VlmPart[] = [];
  const pattern = new RegExp(VLM_TOKEN_SOURCE, "g");
  let last = 0;

  for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
    parts.push({ kind: "text", value: content.slice(last, match.index) });
    parts.push({ kind: "token", value: match[0] });
    last = match.index + match[0].length;
  }

  parts.push({ kind: "text", value: content.slice(last) });
  return parts;
}

export function tokenSequence(parts: readonly VlmPart[]): string[] {
  return parts.filter((part) => part.kind === "token").map((part) => part.value);
}

/** True when the text already passes the Khowar script rule. */
export function alreadyKhowar(value: string): boolean {
  const stats = khowarLetterStats(value);
  if (stats.letters === 0) return false;

  return (
    stats.arabic / stats.letters >= KHOWAR_MIN_ARABIC_RATIO &&
    stats.latin / stats.letters <= KHOWAR_MAX_LATIN_RATIO
  );
}

/** A text part the contributor writes into. Tokens, blanks and Khowar stay fixed. */
export function isEditablePart(part: VlmPart): boolean {
  return (
    part.kind === "text" &&
    part.value.trim() !== "" &&
    !alreadyKhowar(part.value)
  );
}

/** One empty value slot per part. Fixed slots stay empty. */
export function emptyPartValues(parts: readonly VlmPart[]): string[] {
  return parts.map(() => "");
}

export function countEditableParts(parts: readonly VlmPart[]): number {
  return parts.filter(isEditablePart).length;
}

/**
 * Rebuilds one turn. Returns null when the slot count does not match or when a
 * fixed slot carries text, so a client cannot inject into a token.
 */
export function composeTurn(
  parts: readonly VlmPart[],
  values: readonly string[],
): string | null {
  if (parts.length !== values.length) return null;

  let content = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const value = values[index] ?? "";

    if (!isEditablePart(part)) {
      if (value.trim() !== "") return null;
      content += part.value;
      continue;
    }

    // Keep the separators around the English text, so a newline before a
    // question stays a newline and two turns never run together.
    const prefix = /^\s*/.exec(part.value)?.[0] ?? "";
    const suffix = /\s*$/.exec(part.value)?.[0] ?? "";
    content += `${prefix}${value}${suffix}`;
  }

  return content;
}

/** The English token sequence must survive a translation unchanged. */
export function tokensMatch(
  english: readonly VlmPart[],
  khowar: string,
): boolean {
  const expected = tokenSequence(english);
  const actual = tokenSequence(splitParts(khowar));
  if (expected.length !== actual.length) return false;

  return expected.every((token, index) => token === actual[index]);
}
