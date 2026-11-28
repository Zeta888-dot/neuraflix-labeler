"use client";
 
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  CheckCircle,
  FloppyDisk,
  Flag,
  PaperPlaneTilt,
  SkipForward,
  WarningCircle,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/page";
import { ReportDialog } from "@/components/ui/report-dialog";
import { cn } from "@/lib/cn";
import {
  type VlmClaim,
  type VlmWorkspace,
} from "@/lib/vlm/client";
import {
  hasVlmDraftText,
  readVlmDraft,
  readVlmZoom,
  writeVlmDraft,
  writeVlmZoom,
  clearVlmDraft,
} from "@/lib/vlm/drafts";
import {
  emptyVlmDraft,
  vlmProgress,
} from "@/lib/vlm/validate";
import type { VlmDraft, VlmPartErrors } from "@/lib/vlm/types";
import {
  seedVlmDraftFromMachine,
  vlmClaimAdvanced,
  vlmPartId,
  vlmTurnComplete,
} from "@/lib/vlm/workspace";
import {
  claimVlmItem,
  flagVlmItem,
  renewVlmImage,
  restartVlmQueue,
  skipVlmItem,
  submitVlmTranslation,
} from "./actions";
import { VlmImageViewer } from "./vlm-image-viewer";
import { VlmLightbox } from "./vlm-lightbox";
import { VlmTurnCard } from "./vlm-turn-card";
 
type Busy = "claim" | "submit" | "skip" | "flag" | "draft" | "image" | null;

type RetryAction =
  | "load"
  | "read"
  | "save"
  | "submit"
  | "skip"
  | "restart"
  | "image";

type Notice = {
  tone: "error" | "info";
  message: string;
  retryAction?: RetryAction;
  retryAcknowledge?: boolean;
  retryLabel?: string;
};
 
function emptyErrors(): VlmPartErrors {
  return { form: null, parts: {} };
}
 
function firstErrorId(errors: VlmPartErrors): string | null {
  const key = Object.keys(errors.parts)[0];
  if (!key) return null;
  const [turnIndex, partIndex] = key.split(":").map(Number);
  if (!Number.isInteger(turnIndex) || !Number.isInteger(partIndex)) return null;
  return vlmPartId(turnIndex, partIndex);
}
 
export function VlmWorkspace({ userId }: { userId: string }) {
  const [claim, setClaim] = useState<VlmClaim | null>(null);
  const [workspace, setWorkspace] = useState<VlmWorkspace | null>(null);
  const [draft, setDraft] = useState<VlmDraft | null>(null);
  const [errors, setErrors] = useState<VlmPartErrors>(emptyErrors);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [reportNote, setReportNote] = useState("");
  const [reportError, setReportError] = useState<string | null>(null);
 
  const draftRef = useRef<VlmDraft | null>(null);
  const itemIdRef = useRef<string | null>(null);
 
  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const item = claim?.status === "claimed" ? claim.item : null;
 
  useEffect(() => {
    itemIdRef.current = item?.id ?? null;
  }, [item]);
 
  const restoreDraft = useCallback(
    async (nextItem: NonNullable<typeof item>) => {
      const read = await readVlmDraft(userId, nextItem.id, nextItem.english);
      if (read.error) {
        const base = emptyVlmDraft(nextItem.english);
        setDraft(base);
        draftRef.current = base;
        setDraftRestored(false);
        setNotice({
          tone: "error",
          message:
            "The saved draft could not be read from this browser. You can keep typing and saving.",
          retryAction: "read",
          retryLabel: "Retry read",
        });
        return;
      }
 
      const base = read.draft ?? emptyVlmDraft(nextItem.english);
      const seeded = seedVlmDraftFromMachine(nextItem.english, base);
      setDraft(seeded);
      draftRef.current = seeded;
      setDraftRestored(read.draft !== null);
    },
    [userId],
  );
 
  const applyWorkspace = useCallback(
    async (
      data: VlmWorkspace,
      options: { preserveForId?: string | null } = {},
    ) => {
      setWorkspace(data);
      setClaim(data.claim);
      setErrors(emptyErrors());
      setWarnings([]);
 
      if (data.claim.status !== "claimed") {
        setDraft(null);
        draftRef.current = null;
        setDraftRestored(false);
        setLightboxOpen(false);
        return;
      }
 
      const nextItem = data.claim.item;
      if (
        options.preserveForId === nextItem.id &&
        draftRef.current !== null &&
        itemIdRef.current === nextItem.id
      ) {
        setErrors(emptyErrors());
        setWarnings([]);
        return;
      }
 
      await restoreDraft(nextItem);
      setLightboxOpen(false);
    },
    [restoreDraft],
  );
 
  const load = useCallback(async () => {
    setBusy("claim");
    setNotice(null);
    try {
      const data = await claimVlmItem();
      await applyWorkspace(data, { preserveForId: itemIdRef.current });
      if (data.claim.status === "error") {
        setNotice({
          tone: "error",
          message: data.claim.message,
          retryAction: "load",
          retryLabel: "Retry queue",
        });
      }
    } catch {
      setNotice({
        tone: "error",
        message: "The queue could not be loaded. Check your connection and retry.",
        retryAction: "load",
        retryLabel: "Retry queue",
      });
    } finally {
      setBusy(null);
    }
  }, [applyWorkspace]);
 
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
    // The first claim runs once. Later loads are explicit buttons.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
 
  const updatePart = useCallback(
    (turnIndex: number, partIndex: number, value: string) => {
      setDraft((current) => {
        if (!current) return current;
        const next: VlmDraft = {
          ...current,
          turns: current.turns.map((turn, index) =>
            index === turnIndex
              ? {
                  ...turn,
                  parts: turn.parts.map((part, partIndex2) =>
                    partIndex2 === partIndex ? value : part,
                  ),
                }
              : turn,
          ),
        };
        draftRef.current = next;
        return next;
      });
 
      setErrors((current) => {
        if (!current.parts[`${turnIndex}:${partIndex}`]) return current;
        const parts = { ...current.parts };
        delete parts[`${turnIndex}:${partIndex}`];
        return { ...current, parts };
      });
      setWarnings([]);
    },
    [],
  );
 
  const saveDraft = useCallback(async () => {
    if (!item || !draft) return;

    if (!hasVlmDraftText(draft)) {
      const cleared = await clearVlmDraft(userId, item.id);
      setDraftRestored(false);
      setNotice(
        cleared
          ? { tone: "info", message: "There is no text to save yet." }
          : {
              tone: "error",
              message:
                "There is no text to save, and the old browser draft could not be cleared.",
              retryAction: "save",
              retryLabel: "Retry",
            },
      );
      return;
    }

    setBusy("draft");
    setNotice(null);
    try {
      await writeVlmDraft(userId, item.id, draft);
      setDraftRestored(true);
      setNotice({
        tone: "info",
        message: "Draft saved in this browser. It survives a reload.",
      });
    } catch (error) {
      setNotice({
        tone: "error",
        message:
          error instanceof Error
            ? error.message
            : "The draft could not be saved in this browser.",
        retryAction: "save",
        retryLabel: "Retry save",
      });
    } finally {
      setBusy(null);
    }
  }, [draft, item, userId]);
 
  const submit = useCallback(
    async (acknowledgeWarnings: boolean) => {
      if (!item || !draft) return;
 
      setBusy("submit");
      setErrors(emptyErrors());
      setNotice(null);
 
      try {
        const result = await submitVlmTranslation({
          itemId: item.id,
          english: item.english,
          draft,
          acknowledgeWarnings,
        });
 
        if (result.status === "invalid") {
          setErrors(result.errors);
          setWarnings(result.warnings);
          const focusId = firstErrorId(result.errors);
          setNotice({
            tone: "error",
            message:
              result.errors.form ??
              "Some Khowar fields need attention. Fix the highlighted fields and submit again.",
          });
          if (focusId) {
            requestAnimationFrame(() => {
              document.getElementById(focusId)?.focus();
            });
          }
          return;
        }
 
        if (result.status === "warnings") {
          setWarnings(result.warnings);
          setNotice({
            tone: "info",
            message:
              "The Khowar passes the script check. Some fields are much longer or shorter than the English. Review the notes, then submit again.",
          });
          return;
        }
 
        if (result.status === "expired") {
          await clearVlmDraft(userId, item.id);
          await applyWorkspace(result.workspace);
          setNotice({
            tone: "info",
            message:
              "Your claim expired, so the next sample is loaded. The old sample is no longer available to you.",
          });
          return;
        }
 
        if (result.status === "error") {
          setNotice({
            tone: "error",
            message: result.message,
            retryAction: result.retry ? "submit" : undefined,
            retryAcknowledge: acknowledgeWarnings,
            retryLabel: "Retry submit",
          });
          return;
        }
 
        await clearVlmDraft(userId, item.id);
        await applyWorkspace(result.workspace);
        setNotice({
          tone: "info",
          message: "Translation submitted. The next sample is ready.",
        });
      } catch {
        setNotice({
          tone: "error",
          message:
            "The submission failed. Check your connection and retry. Your text stays on this screen.",
          retryAction: "submit",
          retryAcknowledge: acknowledgeWarnings,
          retryLabel: "Retry submit",
        });
      } finally {
        setBusy(null);
      }
    },
    [applyWorkspace, draft, item, userId],
  );
 
  const skip = useCallback(async () => {
    if (!item) return;
    setBusy("skip");
    setNotice(null);
 
    try {
      const result = await skipVlmItem(item.id);
      if (result.status === "error") {
        setNotice({
          tone: "error",
          message: result.message,
          retryAction: "skip",
          retryLabel: "Retry skip",
        });
        return;
      }
 
      const nextId =
        result.workspace.claim.status === "claimed"
          ? result.workspace.claim.item.id
          : null;
      if (!vlmClaimAdvanced(item.id, nextId)) {
        setNotice({
          tone: "error",
          message:
            "Skip did not advance to a different sample. Retry. If it keeps failing, tell an admin.",
          retryAction: "load",
          retryLabel: "Retry queue",
        });
        return;
      }
 
      await clearVlmDraft(userId, item.id);
      await applyWorkspace(result.workspace);
      setNotice({
        tone: "info",
        message: "Sample skipped. It stays available for other contributors.",
      });
    } catch {
      setNotice({
        tone: "error",
        message:
          "The sample could not be skipped. Check your connection and retry.",
        retryAction: "skip",
        retryLabel: "Retry skip",
      });
    } finally {
      setBusy(null);
    }
  }, [applyWorkspace, item, userId]);
 
  const openReport = useCallback(() => {
    setReportNote("Image unclear or unsuitable");
    setReportError(null);
    setReportOpen(true);
  }, []);
 
  const sendReport = useCallback(async () => {
    if (!item) return;
    const note = reportNote.trim();
    if (note.length < 3) {
      setReportError("Add a short note about the image, then try again.");
      return;
    }
 
    setBusy("flag");
    setReportError(null);
    try {
      const result = await flagVlmItem({ itemId: item.id, note });
      if (result.status === "error") {
        setReportError(result.message);
        return;
      }
 
      const nextId =
        result.workspace.claim.status === "claimed"
          ? result.workspace.claim.item.id
          : null;
      if (!vlmClaimAdvanced(item.id, nextId)) {
        setReportError(
          "Flagging did not advance to a different sample. Retry. If it keeps failing, tell an admin.",
        );
        return;
      }
 
      setReportOpen(false);
      await clearVlmDraft(userId, item.id);
      await applyWorkspace(result.workspace);
      setNotice({
        tone: "info",
        message:
          "Image flagged. It leaves your queue and stays readable by staff for review.",
      });
    } catch {
      setReportError(
        "The image could not be flagged. Check your connection and try again.",
      );
    } finally {
      setBusy(null);
    }
  }, [applyWorkspace, item, reportNote, userId]);
 
  const restart = useCallback(async () => {
    setBusy("claim");
    setNotice(null);
    try {
      const data = await restartVlmQueue();
      await applyWorkspace(data);
      if (data.claim.status === "error") {
        setNotice({
          tone: "error",
          message: data.claim.message,
          retryAction: "restart",
          retryLabel: "Retry queue",
        });
      }
    } catch {
      setNotice({
        tone: "error",
        message: "The skipped samples could not be restored. Retry in a moment.",
        retryAction: "restart",
        retryLabel: "Retry queue",
      });
    } finally {
      setBusy(null);
    }
  }, [applyWorkspace]);
 
  const retryImage = useCallback(async () => {
    if (!item || claim?.status !== "claimed") return;
    setBusy("image");
    setNotice(null);
    try {
      const result = await renewVlmImage({
        itemId: item.id,
        imagePath: item.imagePath,
      });
      if (result.status === "ok") {
        setClaim((current) =>
          current && current.status === "claimed"
            ? { ...current, imageUrl: result.url, imageError: null }
            : current,
        );
        return;
      }
 
      setClaim((current) =>
        current && current.status === "claimed"
          ? { ...current, imageError: result.message }
          : current,
      );
      setNotice({
        tone: "error",
        message: result.message,
        retryAction: "image",
        retryLabel: "Retry image",
      });
    } catch {
      setNotice({
        tone: "error",
        message:
          "The image could not be reloaded. Check your connection and retry.",
        retryAction: "image",
        retryLabel: "Retry image",
      });
    } finally {
      setBusy(null);
    }
  }, [claim?.status, item]);
 
  const changeZoom = useCallback((next: number) => {
    const clamped = Math.min(3, Math.max(1, next));
    setZoom(clamped);
    writeVlmZoom(clamped);
  }, []);

  const closeLightbox = useCallback(() => setLightboxOpen(false), []);

  const openLightbox = useCallback(() => {
    setZoom(readVlmZoom());
    setLightboxOpen(true);
  }, []);

  const retryNotice = useCallback(() => {
    const action = notice?.retryAction;
    if (!action) return;

    if (action === "load") {
      void load();
    } else if (action === "read") {
      if (!item) return;
      setNotice(null);
      void restoreDraft(item);
    } else if (action === "save") {
      void saveDraft();
    } else if (action === "submit") {
      void submit(Boolean(notice?.retryAcknowledge));
    } else if (action === "skip") {
      void skip();
    } else if (action === "restart") {
      void restart();
    } else if (action === "image") {
      void retryImage();
    }
  }, [
    item,
    load,
    notice,
    restart,
    restoreDraft,
    retryImage,
    saveDraft,
    skip,
    submit,
  ]);
 
  const progress = item && draft ? vlmProgress(item.english, draft) : null;
  const allTurnsComplete =
    Boolean(item && draft) &&
    item!.english.turns.every((_, turnIndex) =>
      vlmTurnComplete(item!.english, draft!, turnIndex),
    );
  const showMachineDraft = Boolean(
    draft?.machineDrafts.some((entry) => entry !== null),
  );
 
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        if (!item || !draft || !allTurnsComplete || busy !== null) return;
        event.preventDefault();
        void submit(warnings.length > 0);
      }
    };
 
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allTurnsComplete, busy, draft, item, submit, warnings.length]);
 
  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-body-sm text-mute">
          {workspace?.submittedThisHour !== null &&
          workspace?.submittedThisHour !== undefined
            ? `${workspace.submittedThisHour} of ${workspace.hourlyLimit} submissions this hour`
            : "Submissions this hour are unavailable right now."}
        </p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void load()}
          disabled={busy !== null}
        >
          <ArrowClockwise aria-hidden="true" className="size-4" />
          Refresh queue
        </Button>
      </div>
 
      {notice ? (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={cn(
            "mt-3 flex max-w-[75ch] flex-wrap items-center gap-3 rounded-md px-3 py-2 text-body-sm",
            notice.tone === "error"
              ? "bg-surface-2 text-error"
              : "bg-surface-2 text-body",
          )}
        >
          <span>{notice.message}</span>
          {notice.retryAction ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={retryNotice}
              disabled={busy !== null}
            >
              <ArrowClockwise aria-hidden="true" className="size-4" />
              {notice.retryLabel ?? "Retry"}
            </Button>
          ) : null}
        </div>
      ) : null}
 
      {claim === null ? (
        <Card className="mt-4" role="status">
          <p className="text-body-sm text-mute">Finding the next sample for you...</p>
        </Card>
      ) : claim.status === "error" ? (
        <EmptyState title="The next sample could not be loaded" className="mt-4">
          <p>{claim.message}</p>
          <Button type="button" className="mt-4" onClick={() => void load()}>
            <ArrowClockwise aria-hidden="true" className="size-4" />
            Retry queue
          </Button>
        </EmptyState>
      ) : claim.status === "paused" ? (
        <EmptyState title="VLM work is paused" className="mt-4">
          <p>{claim.message}</p>
          <Button
            type="button"
            variant="secondary"
            className="mt-4"
            onClick={() => void load()}
            disabled={busy !== null}
          >
            <ArrowClockwise aria-hidden="true" className="size-4" />
            Check again
          </Button>
        </EmptyState>
      ) : claim.status === "empty" ? (
        <EmptyState title="No VLM samples are waiting" className="mt-4">
          {claim.skipped > 0 ? (
            <p>
              You skipped {claim.skipped}{" "}
              {claim.skipped === 1 ? "sample" : "samples"}. Start over to see
              them again.
            </p>
          ) : (
            <p>
              An admin needs to import a VLM batch before there is work here.
              The queue is honest about being empty.
            </p>
          )}
          {claim.skipped > 0 ? (
            <Button
              type="button"
              className="mt-4"
              onClick={() => void restart()}
              disabled={busy !== null}
            >
              <ArrowCounterClockwise aria-hidden="true" className="size-4" />
              Start over
            </Button>
          ) : null}
        </EmptyState>
      ) : item && !draft ? (
        <Card className="mt-4" role="status">
          <p className="text-body-sm text-mute">Reading the saved draft...</p>
        </Card>
      ) : item && draft ? (
        <div className="mt-4 flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="accent">
                {item.kind === "caption" ? "Caption sample" : "Question and answer"}
              </Badge>
              <span className="text-caption text-mute">
                {item.english.turns.length}{" "}
                {item.english.turns.length === 1 ? "turn" : "turns"}
              </span>
              <span className="text-caption text-mute">
                {item.targetCount}{" "}
                {item.targetCount === 1 ? "translation" : "translations"} needed
              </span>
              {item.source ? (
                <span className="text-caption text-mute">{item.source}</span>
              ) : null}
            </div>
            {draftRestored ? (
              <span className="inline-flex items-center gap-1 text-caption text-accent-text">
                <CheckCircle aria-hidden="true" className="size-3.5" />
                Draft restored
              </span>
            ) : null}
          </div>
 
          <VlmImageViewer
            src={claim.imageUrl}
            alt={
              item.kind === "caption"
                ? "Sample image to caption"
                : "Sample image for the question and answer turns"
            }
            width={item.imageWidth}
            height={item.imageHeight}
            kind={item.kind}
            loading={busy === "claim" || busy === "image"}
            error={claim.imageError}
            retrying={busy === "image"}
            onRetry={() => void retryImage()}
            onOpen={openLightbox}
          />
 
          <Card>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-body-md font-medium text-ink">Turn progress</h2>
              <p className="text-body-sm text-body">
                {progress?.filled ?? 0} of {progress?.total ?? 0} Khowar fields
              </p>
            </div>
            <div
              className="mt-3 h-2 overflow-hidden rounded-full bg-surface-2"
              role="progressbar"
              aria-label="Khowar fields filled"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress?.percent ?? 0}
            >
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-200"
                style={{ width: `${progress?.percent ?? 0}%` }}
              />
            </div>
            <p className="mt-2 text-caption text-mute">
              {progress?.turnsComplete ?? 0} of {item.english.turns.length} turns
              complete. Submit unlocks when every turn has Khowar text.
            </p>
          </Card>
 
          {showMachineDraft ? (
            <p className="rounded-md bg-surface-2 px-3 py-2 text-body-sm text-body">
              This sample includes a machine draft. Check every turn carefully
              and edit it before submitting. The final text is what gets saved.
            </p>
          ) : null}
 
          <div className="flex flex-col gap-4">
            {item.english.turns.map((turn, turnIndex) => (
              <VlmTurnCard
                key={turnIndex}
                index={turnIndex}
                total={item.english.turns.length}
                kind={item.kind}
                turn={turn}
                draftTurn={draft.turns[turnIndex]}
                machineDraft={draft.machineDrafts[turnIndex] ?? null}
                errors={errors.parts}
                warnings={{}}
                disabled={busy !== null}
                turnComplete={vlmTurnComplete(item.english, draft, turnIndex)}
                onPartChange={updatePart}
              />
            ))}
          </div>
 
          {warnings.length > 0 ? (
            <div
              role="status"
              className="rounded-lg bg-surface-2 px-4 py-3 text-body-sm text-body"
            >
              <p className="flex items-center gap-2 font-medium text-ink">
                <WarningCircle aria-hidden="true" className="size-4" />
                Length notes
              </p>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {warnings.map((warning, index) => (
                  <li key={`${warning}-${index}`}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}
 
          {errors.form ? (
            <p role="alert" className="text-body-sm text-error">
              {errors.form}
            </p>
          ) : null}
 
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button
              type="button"
              variant="secondary"
              className="w-full sm:w-auto"
              onClick={() => void saveDraft()}
              disabled={busy !== null}
            >
              <FloppyDisk aria-hidden="true" className="size-4" />
              {busy === "draft" ? "Saving..." : "Save draft"}
            </Button>
            <Button
              type="button"
              className="w-full sm:w-auto"
              onClick={() => void submit(warnings.length > 0)}
              disabled={busy !== null || !allTurnsComplete}
            >
              <PaperPlaneTilt aria-hidden="true" className="size-4" />
              {busy === "submit"
                ? "Submitting..."
                : warnings.length > 0
                  ? "Submit anyway"
                  : "Submit"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full sm:w-auto"
              onClick={() => void skip()}
              disabled={busy !== null}
            >
              <SkipForward aria-hidden="true" className="size-4" />
              {busy === "skip" ? "Skipping..." : "Skip"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="w-full sm:w-auto"
              onClick={openReport}
              disabled={busy !== null}
            >
              <Flag aria-hidden="true" className="size-4" />
              Flag image
            </Button>
          </div>
 
          <p className="text-caption text-mute">
            Ctrl and Enter submits when every turn is complete.
          </p>
        </div>
      ) : null}
 
      <VlmLightbox
        open={lightboxOpen}
        src={claim?.status === "claimed" ? claim.imageUrl : null}
        alt="Sample image enlarged"
        zoom={zoom}
        onZoomChange={changeZoom}
        onClose={closeLightbox}
      />
 
      <ReportDialog
        open={reportOpen}
        title="Flag this image"
        description="Tell us what is wrong. The sample leaves your queue and stays available for staff review. It does not get retired for everyone."
        noteLabel="What is wrong with the image or sample?"
        note={reportNote}
        error={reportError}
        pending={busy === "flag"}
        onNoteChange={setReportNote}
        onClose={() => {
          if (busy === "flag") return;
          setReportOpen(false);
        }}
        onSubmit={() => void sendReport()}
      />
    </div>
  );
}
