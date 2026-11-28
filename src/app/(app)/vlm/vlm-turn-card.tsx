"use client";
 
import { CheckCircle, LockSimple, WarningCircle } from "@phosphor-icons/react";
import { Badge } from "@/components/ui/badge";
import { KhowarField } from "@/components/khowar/KhowarField";
import { cn } from "@/lib/cn";
import { isEditablePart, splitParts } from "@/lib/vlm/tokens";
import type { VlmDraftTurn, VlmItemKind, VlmTurn } from "@/lib/vlm/types";
import { vlmPartId } from "@/lib/vlm/workspace";
 
function roleLabel(kind: VlmItemKind, role: VlmTurn["role"]): string {
  if (kind === "caption") {
    return role === "user" ? "Caption prompt" : "Caption";
  }
  return role === "user" ? "Question" : "Answer";
}
 
/**
 * One English turn with its Khowar field directly beneath. Tokens are shown as
 * fixed chips, a Khowar prompt is shown read only, and every editable text part
 * gets its own KhowarField so a partial translation is visible.
 */
export function VlmTurnCard({
  index,
  total,
  kind,
  turn,
  draftTurn,
  machineDraft,
  errors,
  warnings,
  disabled,
  turnComplete,
  onPartChange,
}: {
  index: number;
  total: number;
  kind: VlmItemKind;
  turn: VlmTurn;
  draftTurn: VlmDraftTurn;
  machineDraft: string | null;
  errors: Record<string, string>;
  warnings: Record<string, string>;
  disabled: boolean;
  turnComplete: boolean;
  onPartChange: (turnIndex: number, partIndex: number, value: string) => void;
}) {
  const label = roleLabel(kind, turn.role);
  const parts = splitParts(turn.content);
  const editableIndexes = parts
    .map((part, partIndex) => (isEditablePart(part) ? partIndex : -1))
    .filter((partIndex) => partIndex >= 0);

  return (
    <section
      aria-label={`Turn ${index + 1} of ${total}: the English ${label.toLowerCase()} and its Khowar text`}
      className="rounded-lg bg-surface p-4 shadow-elev-2 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={turn.role === "user" ? "accent" : "neutral"}>
            {label}
          </Badge>
          <span className="text-caption text-mute">
            Turn {index + 1} of {total}
          </span>
          {turnComplete ? (
            <span className="inline-flex items-center gap-1 text-caption text-accent-text">
              <CheckCircle aria-hidden="true" className="size-3.5" />
              Complete
            </span>
          ) : (
            <span className="text-caption text-mute">Needs Khowar text</span>
          )}
        </div>
      </div>
 
      <div className="mt-3 whitespace-pre-wrap break-words text-body-md text-ink">
        {parts.map((part, partIndex) =>
          part.kind === "token" ? (
            <span
              key={partIndex}
              className="mx-0.5 inline-flex items-center rounded-full bg-surface-2 px-2 py-0.5 font-mono text-caption text-body"
            >
              {part.value}
            </span>
          ) : (
            <span key={partIndex}>{part.value}</span>
          ),
        )}
      </div>
 
      {machineDraft ? (
        <div
          role="note"
          className="mt-3 flex gap-2 rounded-md bg-surface-2 px-3 py-2 text-body-sm text-body"
        >
          <WarningCircle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-accent-text"
          />
          <p>
            Machine draft, check carefully. Edit this turn before submitting.
            The final text is what gets saved.
          </p>
        </div>
      ) : null}
 
      <div className="mt-4 flex flex-col gap-3">
        {parts.map((part, partIndex) => {
          if (part.kind === "token") {
            return (
              <div
                key={partIndex}
                className="flex flex-wrap items-center gap-2 rounded-md bg-surface-2 px-3 py-2"
              >
                <span className="font-mono text-caption text-body">
                  {part.value}
                </span>
                <span className="inline-flex items-center gap-1 text-caption text-mute">
                  <LockSimple aria-hidden="true" className="size-3.5" />
                  Fixed token, not editable
                </span>
              </div>
            );
          }
 
          if (part.value.trim() === "") return null;
 
          const isEditable = editableIndexes.includes(partIndex);
 
          if (!isEditable) {
            return (
              <div
                key={partIndex}
                className="rounded-md bg-surface-2 px-3 py-2"
              >
                <p className="text-caption text-mute">
                  Already Khowar, not editable
                </p>
                <p
                  lang="khw"
                  dir="rtl"
                  className="script-nastaliq mt-1 whitespace-pre-wrap break-words text-body-md text-ink"
                >
                  {part.value}
                </p>
              </div>
            );
          }
 
          const editableOrdinal = editableIndexes.indexOf(partIndex) + 1;
          const errorKey = `${index}:${partIndex}`;
          const fieldLabel =
            editableIndexes.length === 1
              ? `Khowar ${label.toLowerCase()}`
              : `Khowar ${label.toLowerCase()}, part ${editableOrdinal} of ${editableIndexes.length}`;
 
          return (
            <KhowarField
              key={partIndex}
              id={vlmPartId(index, partIndex)}
              label={fieldLabel}
              rows={turn.role === "assistant" ? 4 : 3}
              value={draftTurn.parts[partIndex] ?? ""}
              onChange={(value) => onPartChange(index, partIndex, value)}
              error={errors[errorKey]}
              warning={warnings[errorKey]}
              disabled={disabled}
              hint={
                turn.role === "user"
                  ? "Translate the English question. Keep any fixed token in place."
                  : "Translate the English answer in Khowar script."
              }
            />
          );
        })}
 
        {editableIndexes.length === 0 ? (
          <p
            className={cn(
              "rounded-md bg-surface-2 px-3 py-2 text-body-sm text-mute",
            )}
          >
            This turn is already Khowar. Nothing to type here.
          </p>
        ) : null}
      </div>
    </section>
  );
}
