import {
  countCharacters,
  khowarLengthWarning,
  khowarTextError,
} from "../khowar";
import { VLM_MAX_TURN_CHARS } from "./limits";
import {
  composeTurn,
  emptyPartValues,
  isEditablePart,
  splitParts,
} from "./tokens";
import type {
  VlmDraft,
  VlmEnglish,
  VlmPartErrors,
  VlmProgress,
  VlmTurn,
} from "./types";

/**
 * Client and server validation for one VLM sample. The client renders the
 * messages, the server action runs the same function before the RPC, and the
 * database re-checks the structure and the token sequence.
 */

export function emptyVlmDraft(source: VlmEnglish): VlmDraft {
  return {
    turns: source.turns.map((turn) => ({
      role: turn.role,
      parts: emptyPartValues(splitParts(turn.content)),
    })),
    machineDrafts: source.turns.map(() => null),
  };
}

export function vlmTurnParts(turn: VlmTurn) {
  return splitParts(turn.content);
}

export function countVlmParts(source: VlmEnglish): number {
  return source.turns.reduce(
    (total, turn) => total + splitParts(turn.content).filter(isEditablePart).length,
    0,
  );
}

/** Non-blocking length warnings, one per editable part. */
export function vlmDraftWarnings(
  source: VlmEnglish,
  draft: VlmDraft,
): string[] {
  const warnings: string[] = [];

  source.turns.forEach((turn, turnIndex) => {
    const parts = splitParts(turn.content);
    const values = draft.turns[turnIndex]?.parts ?? [];

    parts.forEach((part, partIndex) => {
      if (!isEditablePart(part)) return;

      const warning = khowarLengthWarning(
        values[partIndex] ?? "",
        part.value,
        `text of turn ${turnIndex + 1}`,
      );
      if (warning) warnings.push(warning);
    });
  });

  return warnings;
}

export type VlmValidation =
  | { success: true; turns: VlmTurn[]; warnings: string[] }
  | { success: false; errors: VlmPartErrors; warnings: string[] };

export function validateVlmDraft(
  source: VlmEnglish,
  draft: VlmDraft,
): VlmValidation {
  const warnings = vlmDraftWarnings(source, draft);
  const errors: VlmPartErrors = { form: null, parts: {} };

  const addPart = (turnIndex: number, partIndex: number, message: string) => {
    const key = `${turnIndex}:${partIndex}`;
    if (!errors.parts[key]) errors.parts[key] = message;
  };

  if (draft.turns.length !== source.turns.length) {
    errors.form = `This sample has ${source.turns.length} turns. Reload the sample before submitting.`;
    return { success: false, errors, warnings };
  }

  source.turns.forEach((turn, turnIndex) => {
    const draftTurn = draft.turns[turnIndex];

    if (draftTurn.role !== turn.role) {
      errors.form = "The turn order changed. Reload the sample before submitting.";
      return;
    }

    const parts = splitParts(turn.content);
    const values = draftTurn.parts;

    if (values.length !== parts.length) {
      errors.form = "The fields changed. Reload the sample before submitting.";
      return;
    }

    parts.forEach((part, partIndex) => {
      const value = values[partIndex] ?? "";

      if (!isEditablePart(part)) {
        if (value.trim() !== "") {
          addPart(
            turnIndex,
            partIndex,
            "This part is fixed. Clear it before submitting.",
          );
        }
        return;
      }

      const error = khowarTextError(value, part.value);
      if (error) addPart(turnIndex, partIndex, error);
    });
  });

  if (errors.form) return { success: false, errors, warnings };
  if (Object.keys(errors.parts).length > 0) {
    return { success: false, errors, warnings };
  }

  const turns: VlmTurn[] = [];

  for (let turnIndex = 0; turnIndex < source.turns.length; turnIndex += 1) {
    const turn = source.turns[turnIndex];
    const parts = splitParts(turn.content);
    const content = composeTurn(parts, draft.turns[turnIndex].parts);

    if (content === null) {
      errors.form = "The fixed parts of this sample changed. Reload it before submitting.";
      return { success: false, errors, warnings };
    }

    if (countCharacters(content) > VLM_MAX_TURN_CHARS) {
      errors.form = `Turn ${turnIndex + 1} is longer than ${VLM_MAX_TURN_CHARS} characters.`;
      return { success: false, errors, warnings };
    }

    turns.push({ role: turn.role, content });
  }

  return { success: true, turns, warnings };
}

/** Filled editable parts, for the per-sample progress line and dots. */
export function vlmProgress(source: VlmEnglish, draft: VlmDraft): VlmProgress {
  let filled = 0;
  let total = 0;
  let turnsComplete = 0;

  source.turns.forEach((turn, turnIndex) => {
    const parts = splitParts(turn.content);
    const values = draft.turns[turnIndex]?.parts ?? [];
    const editableIndexes = parts
      .map((part, partIndex) => (isEditablePart(part) ? partIndex : -1))
      .filter((partIndex) => partIndex >= 0);

    if (editableIndexes.length === 0) {
      turnsComplete += 1;
      return;
    }

    let turnFilled = 0;
    for (const partIndex of editableIndexes) {
      total += 1;
      if ((values[partIndex] ?? "").trim() !== "") {
        filled += 1;
        turnFilled += 1;
      }
    }

    if (turnFilled === editableIndexes.length) turnsComplete += 1;
  });

  return {
    filled,
    total,
    turnsComplete,
    percent: total === 0 ? 100 : Math.round((filled * 100) / total),
  };
}

/** Rebuilt Khowar turns, or null when the draft does not fit the English. */
export function composeVlmTurns(
  source: VlmEnglish,
  draft: VlmDraft,
): VlmTurn[] | null {
  if (draft.turns.length !== source.turns.length) return null;

  const turns: VlmTurn[] = [];
  for (let turnIndex = 0; turnIndex < source.turns.length; turnIndex += 1) {
    const turn = source.turns[turnIndex];
    if (draft.turns[turnIndex].role !== turn.role) return null;

    const parts = splitParts(turn.content);
    const values = draft.turns[turnIndex].parts;
    if (values.length !== parts.length) return null;

    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      if (isEditablePart(parts[partIndex]) && (values[partIndex] ?? "").trim() === "") {
        return null;
      }
    }

    const content = composeTurn(parts, values);
    if (content === null) return null;

    turns.push({ role: turn.role, content });
  }

  return turns;
}
