import { normalizeWhitespace } from "../khowar";
import { VLM_MAX_TURN_CHARS } from "./limits";
import { composeTurn, isEditablePart, splitParts } from "./tokens";
import type { VlmDraft, VlmEnglish, VlmTurn } from "./types";

/**
 * Pure workspace rules for the VLM contributor screen. The client uses them to
 * enable submit, focus a part and show the draft note; the server action uses
 * the same submission builder so the payload cannot drift from the UI.
 */

export type VlmTranslationSource = "human" | "ai_draft_edited";

export type VlmTurnSource =
  | { ok: true; source: VlmTranslationSource; editDistance: number }
  | {
      ok: false;
      code: "draft_unchanged";
      message: string;
      editDistance: number;
    };

/**
 * Character Levenshtein distance after the same whitespace normalization the
 * review auto-check uses. Whitespace-only edits therefore count as 0.
 */
export function vlmEditDistance(left: string, right: string): number {
  const a = Array.from(normalizeWhitespace(left));
  const b = Array.from(normalizeWhitespace(right));

  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = new Array<number>(b.length + 1);
  let current = new Array<number>(b.length + 1);

  for (let index = 0; index <= b.length; index += 1) previous[index] = index;

  for (let row = 1; row <= a.length; row += 1) {
    current[0] = row;

    for (let column = 1; column <= b.length; column += 1) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1;
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + cost,
      );
    }

    const swap = previous;
    previous = current;
    current = swap;
  }

  return previous[b.length];
}

/**
 * `ai_draft_edited` only when a draft existed and the final text differs after
 * normalization. An unchanged draft is rejected instead of being labelled
 * human, so V5 can never export an unedited machine draft.
 */
export function deriveVlmTranslationSource(
  draftText: string | null | undefined,
  finalText: string,
): VlmTurnSource {
  const draft = draftText?.trim() ? draftText : null;
  if (draft === null) {
    return { ok: true, source: "human", editDistance: 0 };
  }

  const editDistance = vlmEditDistance(draft, finalText);
  if (editDistance === 0) {
    return {
      ok: false,
      code: "draft_unchanged",
      message: "The machine draft is unchanged. Edit it before submitting.",
      editDistance: 0,
    };
  }

  return { ok: true, source: "ai_draft_edited", editDistance };
}

export type VlmSubmitTurn = VlmTurn & {
  /** The machine draft for this turn, or null when the contributor typed it. */
  draft: string | null;
};

export type VlmSubmissionBuild =
  | { ok: true; turns: VlmSubmitTurn[] }
  | {
      ok: false;
      code:
        | "turn_count"
        | "turn_order"
        | "part_count"
        | "empty_part"
        | "fixed_part"
        | "too_long"
        | "draft_unchanged";
      message: string;
      turnIndex: number | null;
    };

export function buildVlmSubmission(
  source: VlmEnglish,
  draft: VlmDraft,
): VlmSubmissionBuild {
  if (draft.turns.length !== source.turns.length) {
    return {
      ok: false,
      code: "turn_count",
      message: "The turn count changed. Reload the sample before submitting.",
      turnIndex: null,
    };
  }

  const turns: VlmSubmitTurn[] = [];

  for (let turnIndex = 0; turnIndex < source.turns.length; turnIndex += 1) {
    const englishTurn = source.turns[turnIndex];
    const draftTurn = draft.turns[turnIndex];

    if (draftTurn.role !== englishTurn.role) {
      return {
        ok: false,
        code: "turn_order",
        message: "The turn order changed. Reload the sample before submitting.",
        turnIndex,
      };
    }

    const parts = splitParts(englishTurn.content);
    const values = draftTurn.parts;

    if (values.length !== parts.length) {
      return {
        ok: false,
        code: "part_count",
        message: "The fields changed. Reload the sample before submitting.",
        turnIndex,
      };
    }

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      const part = parts[partIndex];
      const value = values[partIndex] ?? "";

      if (!isEditablePart(part)) {
        if (value.trim() !== "") {
          return {
            ok: false,
            code: "fixed_part",
            message: "A fixed part was edited. Clear it before submitting.",
            turnIndex,
          };
        }
        continue;
      }

      if (value.trim() === "") {
        return {
          ok: false,
          code: "empty_part",
          message: "Every turn needs Khowar text before you submit.",
          turnIndex,
        };
      }
    }

    const content = composeTurn(parts, values);
    if (content === null) {
      return {
        ok: false,
        code: "fixed_part",
        message: "The fixed parts of this sample changed. Reload it before submitting.",
        turnIndex,
      };
    }

    if (Array.from(content).length > VLM_MAX_TURN_CHARS) {
      return {
        ok: false,
        code: "too_long",
        message: `Turn ${turnIndex + 1} is longer than ${VLM_MAX_TURN_CHARS} characters.`,
        turnIndex,
      };
    }

    const machineDraft = draft.machineDrafts?.[turnIndex] ?? null;
    const sourceDecision = deriveVlmTranslationSource(machineDraft, content);
    if (!sourceDecision.ok) {
      return {
        ok: false,
        code: sourceDecision.code,
        message: sourceDecision.message,
        turnIndex,
      };
    }

    turns.push({
      role: englishTurn.role,
      content,
      draft: machineDraft?.trim() ? machineDraft : null,
    });
  }

  return { ok: true, turns };
}

/** True when every editable part of one turn has text. */
export function vlmTurnComplete(
  source: VlmEnglish,
  draft: VlmDraft,
  turnIndex: number,
): boolean {
  const turn = source.turns[turnIndex];
  if (!turn) return false;

  const parts = splitParts(turn.content);
  const values = draft.turns[turnIndex]?.parts ?? [];

  return parts.every(
    (part, partIndex) =>
      !isEditablePart(part) || (values[partIndex] ?? "").trim() !== "",
  );
}

/**
 * Skip must advance. A null next id is the honest empty state, which is also
 * an advance. The same id means the queue returned the sample again.
 */
export function vlmClaimAdvanced(
  previousItemId: string,
  nextItemId: string | null,
): boolean {
  return nextItemId !== previousItemId;
}

/** Stable DOM id for one editable part, used to focus the first error. */
export function vlmPartId(turnIndex: number, partIndex: number): string {
  return `vlm-turn-${turnIndex + 1}-part-${partIndex + 1}`;
}

/**
 * Maps a machine draft turn onto the source turn. A generated turn may omit
 * the fixed token, so the single editable text part is used when both sides
 * have exactly one. This never writes into a token slot.
 */
export function vlmMachinePartValues(
  sourceTurn: VlmTurn,
  machineDraft: string,
): string[] | null {
  const sourceParts = splitParts(sourceTurn.content);
  const draftParts = splitParts(machineDraft);
  const sourceEditable = sourceParts
    .map((part, index) => (isEditablePart(part) ? index : -1))
    .filter((index) => index >= 0);
  const draftText = draftParts
    .map((part, index) =>
      part.kind === "text" && part.value.trim() !== "" ? index : -1,
    )
    .filter((index) => index >= 0);

  if (sourceEditable.length === 0) return sourceParts.map(() => "");

  const values = sourceParts.map(() => "");

  if (sourceEditable.length === draftText.length) {
    sourceEditable.forEach((sourceIndex, position) => {
      values[sourceIndex] = draftParts[draftText[position]].value;
    });
    return values;
  }

  if (sourceEditable.length === 1 && draftText.length === 1) {
    values[sourceEditable[0]] = draftParts[draftText[0]].value;
    return values;
  }

  return null;
}

/**
 * Fills an all empty turn from a machine draft and stores the full turn as the
 * draft, so an unchanged draft is still caught after the fixed token is put
 * back. Typed turns are never overwritten.
 */
export function seedVlmDraftFromMachine(
  source: VlmEnglish,
  draft: VlmDraft,
): VlmDraft {
  const turns = draft.turns.map((turn, turnIndex) => {
    const machineDraft = draft.machineDrafts[turnIndex] ?? null;
    const sourceTurn = source.turns[turnIndex];
    if (!machineDraft || !sourceTurn) return turn;

    const sourceParts = splitParts(sourceTurn.content);
    const hasText = turn.parts.some(
      (value, partIndex) =>
        isEditablePart(sourceParts[partIndex]) && value.trim() !== "",
    );
    if (hasText) return turn;

    const values = vlmMachinePartValues(sourceTurn, machineDraft);
    if (!values) return turn;
    return { ...turn, parts: values };
  });

  const machineDrafts = draft.machineDrafts.map((machineDraft, turnIndex) => {
    const sourceTurn = source.turns[turnIndex];
    if (!machineDraft || !sourceTurn) return machineDraft;
    const values = vlmMachinePartValues(sourceTurn, machineDraft);
    if (!values) return machineDraft;
    return composeTurn(splitParts(sourceTurn.content), values);
  });

  return { turns, machineDrafts };
}

