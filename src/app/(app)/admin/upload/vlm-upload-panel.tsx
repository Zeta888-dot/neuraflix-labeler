"use client";

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardDescription,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  formatBytes,
  formatPercent,
} from "@/lib/admin/upload/status";
import type { PreparedSource } from "@/lib/admin/upload/prepare";
import { prepareFile } from "@/lib/admin/upload/prepare";
import { hashFile, sha256Hex } from "@/lib/admin/upload/hash";
import type {
  VlmAdminStatus,
  VlmBatch,
  VlmBatchError,
  VlmBatchItem,
  VlmBatchStatus,
  VlmItemDeletePreview,
} from "@/lib/vlm/admin";
import {
  buildVlmChunkPreview,
  findVlmRowOffset,
  vlmRowsHash,
  type VlmChunkPreview,
} from "@/lib/vlm/chunk-preview";
import {
  buildVlmImageIndex,
  imageExtension,
  isSupportedImagePath,
  resolveVlmImage,
  type VlmImageIndex,
} from "@/lib/vlm/image-source";
import {
  encodeVlmImage,
  uploadVlmImage,
  VlmImageError,
} from "@/lib/vlm/image-client";
import {
  VLM_MAX_IMAGE_SIDE,
  VLM_MAX_SOURCE_IMAGE_BYTES,
} from "@/lib/vlm/limits";
import { storageImagePath } from "@/lib/vlm/paths";
import {
  sampleToPayload,
  vlmChunkUploadFailed,
  vlmImageHashError,
  vlmUploadFailureSummary,
  type VlmSelectedImage,
} from "@/lib/vlm/import-client";
import {
  ZIP_MAX_BYTES,
  readZipEntries,
  readZipEntry,
  ZipError,
} from "@/lib/vlm/zip";
import { createClient } from "@/lib/supabase/client";
import {
  commitVlmChunkAction,
  createVlmBatchAction,
  deleteVlmBatchAction,
  deleteVlmItemAction,
  getVlmBatchErrorsAction,
  getVlmBatchItemsAction,
  getVlmDeletePreviewAction,
  getVlmItemDeletePreviewAction,
  getVlmPanelAction,
  setVlmBatchStatusAction,
  verifyVlmResumeAction,
} from "./vlm-actions";
import type {
  VlmDeletePreview,
  VlmDeleteResult,
} from "@/lib/vlm/admin";

type Message = { tone: "info" | "ok" | "error"; text: string };

type Progress = {
  label: string;
  done: number;
  total: number;
};

type Busy =
  | "file"
  | "hash"
  | "images"
  | "create"
  | "preview"
  | "load"
  | "status"
  | null;

function messageTone(message: Message): string {
  if (message.tone === "error") return "bg-surface-2 text-error";
  if (message.tone === "ok") return "bg-accent-soft text-accent-text";
  return "bg-surface-2 text-body";
}

function BatchStatusBadge({ status }: { status: VlmBatchStatus }) {
  const tone =
    status === "failed" || status === "abandoned"
      ? "error"
      : status === "completed"
        ? "accent"
        : "neutral";
  return <Badge tone={tone}>{status}</Badge>;
}

function sourceMime(path: string): string {
  const ext = imageExtension(path);
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

export function VlmUploadPanel({
  initialStatus,
  initialBatches,
  userId,
}: {
  initialStatus: VlmAdminStatus | null;
  initialBatches: VlmBatch[];
  userId: string;
}) {
  const [status, setStatus] = useState<VlmAdminStatus | null>(initialStatus);
  const [batches, setBatches] = useState<VlmBatch[]>(initialBatches);
  const [prepared, setPrepared] = useState<PreparedSource | null>(null);
  const [fileHash, setFileHash] = useState<string | null>(null);
  const [hashProgress, setHashProgress] = useState<{ done: number; total: number }>(
    { done: 0, total: 0 },
  );
  const [chunkSamples, setChunkSamples] = useState(
    initialStatus?.settings.chunkSamples ?? 20,
  );
  const [targetCount, setTargetCount] = useState(1);
  const [images, setImages] = useState<VlmImageIndex<VlmSelectedImage> | null>(
    null,
  );
  const [imageLabel, setImageLabel] = useState("");
  const [batch, setBatch] = useState<VlmBatch | null>(null);
  const [preview, setPreview] = useState<VlmChunkPreview | null>(null);
  const [errors, setErrors] = useState<VlmBatchError[]>([]);
  const [errorTotal, setErrorTotal] = useState(0);
  const [items, setItems] = useState<VlmBatchItem[]>([]);
  const [itemsOpen, setItemsOpen] = useState(false);
  const [itemsHasMore, setItemsHasMore] = useState(false);
  const [itemTarget, setItemTarget] = useState<VlmBatchItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VlmBatch | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [retryLoad, setRetryLoad] = useState(false);
  const messageRef = useRef<HTMLDivElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const runIdRef = useRef(0);

  useEffect(() => {
    const input = folderInputRef.current;
    if (!input) return;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
  }, [initialStatus]);

  useEffect(() => {
    if (message?.tone !== "error") return;
    messageRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [message]);

  function scrollToActiveBatch(): void {
    requestAnimationFrame(() => {
      document
        .getElementById("vlm-active-batch")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  const pausedBySettings =
    status !== null &&
    (status.vlm.paused || status.queue.paused || status.db.paused);
  const migrationMissing = status === null;

  function chunkError(text: string, canRetry = true): void {
    setMessage({ tone: "error", text });
    setRetryLoad(canRetry);
  }

  async function refreshPanel(): Promise<void> {
    try {
      const result = await getVlmPanelAction();
      if (result.status === "ok") {
        setStatus(result.data.status);
        setBatches(result.data.batches);
      } else {
        setMessage({
          tone: "error",
          text: `The VLM batch list could not be refreshed. ${result.message}`,
        });
      }
    } catch (caught) {
      setMessage({
        tone: "error",
        text: `The VLM batch list could not be refreshed. ${
          caught instanceof Error ? caught.message : "The request failed."
        }`,
      });
    }
  }

  async function loadErrors(batchId: string, offset = 0): Promise<void> {
    try {
      const result = await getVlmBatchErrorsAction({
        batchId,
        offset,
        limit: 50,
      });
      if (result.status !== "ok") {
        setMessage({ tone: "error", text: result.message });
        return;
      }
      setErrorTotal(result.data.total);
      setErrors((current) =>
        offset === 0 ? result.data.rows : [...current, ...result.data.rows],
      );
    } catch (caught) {
      setMessage({
        tone: "error",
        text:
          caught instanceof Error
            ? caught.message
            : "The row errors could not be read.",
      });
    }
  }

  async function loadItems(batchId: string, offset = 0): Promise<void> {
    try {
      const result = await getVlmBatchItemsAction({
        batchId,
        offset,
        limit: 50,
      });
      if (result.status !== "ok") {
        setMessage({ tone: "error", text: result.message });
        return;
      }
      setItems((current) =>
        offset === 0 ? result.data.items : [...current, ...result.data.items],
      );
      setItemsHasMore(result.data.hasMore);
    } catch (caught) {
      setMessage({
        tone: "error",
        text:
          caught instanceof Error
            ? caught.message
            : "The loaded samples could not be read.",
      });
    }
  }

  async function toggleItems(batchId: string): Promise<void> {
    if (itemsOpen) {
      setItemsOpen(false);
      return;
    }
    setItemsOpen(true);
    await loadItems(batchId);
  }

  async function preparePreview(
    nextBatch: VlmBatch,
    sourceOverride: PreparedSource | null = prepared,
  ): Promise<boolean> {
    if (!sourceOverride) {
      setPreview(null);
      return false;
    }

    setBusy("preview");
    try {
      if (nextBatch.status !== "active" && nextBatch.status !== "paused") {
        setPreview(null);
        setMessage({
          tone: "info",
          text: `This batch is ${nextBatch.status}. It cannot load another chunk.`,
        });
        return false;
      }

      if (
        nextBatch.lastChunkIndex !== null &&
        nextBatch.lastChunkStart !== null &&
        nextBatch.lastChunkEnd !== null &&
        nextBatch.lastChunkHash !== null
      ) {
        const anchor = await vlmRowsHash(
          sourceOverride.source,
          nextBatch.lastChunkStart,
          nextBatch.lastChunkEnd,
        );
        if (!anchor) {
          setPreview(null);
          setMessage({
            tone: "error",
            text: "The last saved chunk is not in this file. Select the original file.",
          });
          return false;
        }

        const verified = await verifyVlmResumeAction({
          batchId: nextBatch.id,
          chunkIndex: nextBatch.lastChunkIndex,
          startRow: nextBatch.lastChunkStart,
          endRow: nextBatch.lastChunkEnd,
          contentHash: anchor,
        });
        if (verified.status !== "ok") {
          setMessage({ tone: "error", text: verified.message });
          return false;
        }
        if (!verified.data.matched) {
          setPreview(null);
          setMessage({
            tone: "error",
            text: "This file changed after the last saved chunk. Start a new import for the changed file.",
          });
          return false;
        }
      }

      const offset = await findVlmRowOffset(
        sourceOverride.source,
        nextBatch.nextRow,
      );
      const next = await buildVlmChunkPreview(
        sourceOverride.source,
        offset,
        nextBatch.nextRow,
        {
          chunkSamples: nextBatch.chunkSize,
          maxRows: status?.settings.maxRowsPerChunk ?? 200,
          parse: {
            fileSourceName: null,
            captionPrompt: status?.settings.captionPrompt,
            maxTurns: status?.settings.maxTurns ?? 20,
          },
        },
      );

      setPreview(next);
      if (next.rows.length === 0 && next.done && nextBatch.loadedSamples === 0) {
        const failed = await setVlmBatchStatusAction({
          batchId: nextBatch.id,
          status: "failed",
        });
        if (failed.status === "ok") {
          setBatch({ ...nextBatch, status: "failed" });
          await refreshPanel();
          setMessage({
            tone: "error",
            text: "This file has no data rows. The batch is marked failed.",
          });
        }
        return false;
      } else if (next.rows.length === 0) {
        setMessage({
          tone: "info",
          text: next.done
            ? "The file has no more data rows."
            : "No rows could be read from this position.",
        });
        return false;
      } else {
        setMessage(null);
        return true;
      }
    } catch (caught) {
      setPreview(null);
      setMessage({
        tone: "error",
        text:
          caught instanceof Error
            ? `The next chunk could not be prepared. ${caught.message}`
            : "The next chunk could not be prepared.",
      });
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const nextFile = event.target.files?.[0];
    event.target.value = "";
    if (!nextFile) return;

    runIdRef.current += 1;
    const runId = runIdRef.current;
    setPrepared(null);
    setFileHash(null);
    setBatch(null);
    setPreview(null);
    setErrors([]);
    setErrorTotal(0);
    setItems([]);
    setItemsOpen(false);
    setItemsHasMore(false);
    setItemTarget(null);
    setMessage(null);
    setRetryLoad(false);
    setBusy("file");

    try {
      const nextPrepared = await prepareFile(nextFile);
      if (runId !== runIdRef.current) return;
      if (nextPrepared.format === "csv") {
        setMessage({
          tone: "error",
          text: "VLM imports accept JSONL or a JSON array, not CSV.",
        });
        return;
      }

      setPrepared(nextPrepared);
      setBusy("hash");
      setHashProgress({ done: 0, total: nextPrepared.originalSize });

      const hash = await hashFile(nextPrepared.hashSource, (done, total) => {
        if (runId === runIdRef.current) setHashProgress({ done, total });
      });
      if (runId !== runIdRef.current) return;

      setFileHash(hash);
      setMessage({
        tone: "ok",
        text: `File ready. ${nextPrepared.originalName} hashed. Choose the image folder or zip, then start or resume the batch.`,
      });

      const resumable = batches.find(
        (entry) =>
          entry.fileName === nextPrepared.originalName &&
          (entry.status === "active" || entry.status === "paused"),
      );
      if (resumable) {
        setBatch(resumable);
        await loadErrors(resumable.id);
        await preparePreview(resumable, nextPrepared);
      }
    } catch (caught) {
      if (runId !== runIdRef.current) return;
      setMessage({
        tone: "error",
        text: caught instanceof Error ? caught.message : "The file could not be read.",
      });
    } finally {
      if (runId === runIdRef.current) setBusy(null);
    }
  }

  function handleFolder(event: ChangeEvent<HTMLInputElement>): void {
    const list = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (list.length === 0) return;

    const entries: VlmSelectedImage[] = list
      .filter((entry) => entry.size > 0)
      .filter((entry) => {
        const relative =
          (entry as File & { webkitRelativePath?: string }).webkitRelativePath ||
          entry.name;
        return isSupportedImagePath(relative);
      })
      .map((entry) => {
        const relative =
          (entry as File & { webkitRelativePath?: string }).webkitRelativePath ||
          entry.name;
        return {
          path: relative,
          size: entry.size,
          load: async () => entry,
        };
      });

    if (entries.length === 0) {
      setMessage({
        tone: "error",
        text: "The selected folder has no JPG, PNG or WebP images.",
      });
      return;
    }

    setImages(buildVlmImageIndex(entries));
    setImageLabel(`${entries.length.toLocaleString("en")} images from a folder`);
    setMessage(null);
  }

  async function handleZip(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const nextFile = event.target.files?.[0];
    event.target.value = "";
    if (!nextFile) return;

    setBusy("images");
    setMessage(null);
    try {
      if (nextFile.size > ZIP_MAX_BYTES) {
        throw new Error("The zip is larger than 500 MB. Split it.");
      }

      const bytes = new Uint8Array(await nextFile.arrayBuffer());
      const zipEntries = readZipEntries(bytes).filter((entry) =>
        isSupportedImagePath(entry.path),
      );

      if (zipEntries.length === 0) {
        throw new Error("The zip has no JPG, PNG or WebP images.");
      }

      const entries: VlmSelectedImage[] = zipEntries.map((entry) => ({
        path: entry.path,
        size: entry.uncompressedSize,
        load: async () => {
          const data = await readZipEntry(entry, bytes);
          return new File([data as unknown as BlobPart], entry.name, {
            type: sourceMime(entry.path),
          });
        },
      }));

      setImages(buildVlmImageIndex(entries));
      setImageLabel(`${entries.length.toLocaleString("en")} images from a zip`);
    } catch (caught) {
      setImages(null);
      setImageLabel("");
      setMessage({
        tone: "error",
        text:
          caught instanceof ZipError || caught instanceof Error
            ? caught.message
            : "The zip could not be read.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function startBatch(): Promise<void> {
    if (!prepared || !fileHash) {
      setMessage({ tone: "error", text: "Choose a JSONL file first." });
      return;
    }
    if (prepared.source.size < 1) {
      setMessage({ tone: "error", text: "This file is empty." });
      return;
    }

    setBusy("create");
    setMessage(null);
    setRetryLoad(false);
    try {
      const result = await createVlmBatchAction({
        fileName: prepared.originalName,
        fileSize: prepared.originalSize,
        fileHash,
        sourceName: null,
        chunkSamples: Math.min(40, Math.max(5, chunkSamples)),
        targetCount: Math.min(5, Math.max(1, targetCount)),
      });
      if (result.status !== "ok") {
        setMessage({ tone: "error", text: result.message });
        return;
      }

      setBatch(result.data);
      await refreshPanel();
      await loadErrors(result.data.id);

      if (result.data.status !== "active" && result.data.status !== "paused") {
        setMessage({
          tone: "info",
          text: `This batch is ${result.data.status}. It cannot load another chunk.`,
        });
        setPreview(null);
        return;
      }

      setMessage({
        tone: "ok",
        text: result.data.resumed
          ? `Resumed at row ${result.data.nextRow.toLocaleString("en")}.`
          : "Batch created. Check the preview, then load the next chunk.",
      });
      await preparePreview(result.data);
    } catch (caught) {
      setMessage({
        tone: "error",
        text: caught instanceof Error ? caught.message : "The batch could not be created.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function selectBatch(nextBatch: VlmBatch): Promise<void> {
    setBatch(nextBatch);
    setErrors([]);
    setErrorTotal(0);
    setItems([]);
    setItemsOpen(false);
    setItemsHasMore(false);
    setItemTarget(null);
    setMessage(null);
    setRetryLoad(false);
    await loadErrors(nextBatch.id);

    if (nextBatch.loadedSamples > 0) {
      setItemsOpen(true);
      await loadItems(nextBatch.id);
    }

    if (!prepared || prepared.originalName !== nextBatch.fileName) {
      setPreview(null);
      setMessage({
        tone: "info",
        text: `Showing ${nextBatch.fileName}. Select that file to resume or continue this batch.`,
      });
      scrollToActiveBatch();
      return;
    }

    await preparePreview(nextBatch);
    scrollToActiveBatch();
  }

  async function changeStatus(nextStatus: VlmBatchStatus): Promise<void> {
    if (!batch) return;
    setBusy("status");
    try {
      const result = await setVlmBatchStatusAction({
        batchId: batch.id,
        status: nextStatus,
      });
      if (result.status !== "ok") {
        setMessage({ tone: "error", text: result.message });
        return;
      }
      const updated = { ...batch, status: nextStatus };
      setBatch(updated);
      await refreshPanel();
      if (nextStatus === "active") await preparePreview(updated);
    } catch (caught) {
      setMessage({
        tone: "error",
        text:
          caught instanceof Error
            ? `The batch status was not changed. ${caught.message}`
            : "The batch status was not changed.",
      });
    } finally {
      setBusy(null);
    }
  }

  async function loadChunk(): Promise<void> {
    if (!batch || !preview || !images) return;
    if (batch.status !== "active") {
      chunkError("Set this batch to active before loading another chunk.", false);
      return;
    }
    if (pausedBySettings) {
      chunkError("Imports are paused by the storage or queue limits.", false);
      return;
    }
    if (preview.rows.length === 0) {
      setMessage({ tone: "info", text: "There are no rows in this chunk." });
      return;
    }

    setBusy("load");
    setMessage(null);
    setRetryLoad(false);
    setProgress({ label: "Preparing samples", done: 0, total: preview.samples.length });

    let latestStatus = status;
    try {
      const latest = await getVlmPanelAction();
      if (latest.status !== "ok") {
        setBusy(null);
        setProgress(null);
        chunkError(
          `The storage status could not be checked. No images were uploaded. ${latest.message}`,
        );
        return;
      }
      latestStatus = latest.data.status;
      setStatus(latest.data.status);
      setBatches(latest.data.batches);
      if (
        latest.data.status &&
        (latest.data.status.vlm.paused ||
          latest.data.status.queue.paused ||
          latest.data.status.db.paused)
      ) {
        setBusy(null);
        setProgress(null);
        chunkError(
          "Imports are paused by the storage or queue limits. No images were uploaded. Resume the limits, then retry the chunk.",
        );
        return;
      }
    } catch (caught) {
      setBusy(null);
      setProgress(null);
      chunkError(
        `The storage status could not be checked. No images were uploaded. ${
          caught instanceof Error ? caught.message : "The request failed."
        }`,
      );
      return;
    }

    const remainingVlmBytes = latestStatus
      ? Math.max(0, latestStatus.vlm.quotaBytes - latestStatus.vlm.usedBytes)
      : 0;
    let plannedBytes = 0;

    const localErrors: VlmBatchError[] = preview.errors.map((error) => ({
      rowIndex: error.rowIndex,
      reason: error.reason,
      detail: error.detail,
    }));
    const samples: ReturnType<typeof sampleToPayload>[] = [];
    const supabase = createClient();

    try {
      for (let index = 0; index < preview.samples.length; index += 1) {
        const sample = preview.samples[index];
        setProgress({
          label: `Image ${index + 1} of ${preview.samples.length}`,
          done: index,
          total: preview.samples.length,
        });

        const match = resolveVlmImage(images, sample.imageRef, sample.meta.sourceItemId);
        if (!match.ok) {
          localErrors.push({
            rowIndex: sample.rowIndex,
            reason: match.reason,
            detail: match.detail,
          });
          continue;
        }

        try {
          if (match.entry.size && match.entry.size > VLM_MAX_SOURCE_IMAGE_BYTES) {
            throw new VlmImageError(
              "source_too_large",
              "The source image is larger than 15 MB.",
            );
          }

          const blob = await match.entry.load();
          if (blob.size > VLM_MAX_SOURCE_IMAGE_BYTES) {
            throw new VlmImageError(
              "source_too_large",
              "The source image is larger than 15 MB.",
            );
          }

          const sourceBytes = new Uint8Array(await blob.arrayBuffer());
          if (sample.meta.imageSha256) {
            const actual = await sha256Hex(sourceBytes);
            const hashError = vlmImageHashError(sample.meta.imageSha256, actual);
            if (hashError) {
              localErrors.push({
                rowIndex: sample.rowIndex,
                reason: hashError,
                detail: "The image file does not match the prepared image sha256.",
              });
              continue;
            }
          }

          const sourceBlob = new Blob([sourceBytes.buffer as ArrayBuffer], {
            type: blob.type || sourceMime(match.entry.path),
          });
          const encoded = await encodeVlmImage(sourceBlob, VLM_MAX_IMAGE_SIDE);
          if (plannedBytes + encoded.bytes > remainingVlmBytes) {
            localErrors.push({
              rowIndex: sample.rowIndex,
              reason: "storage_full",
              detail:
                "The VLM image budget does not have room for this image.",
            });
            continue;
          }
          plannedBytes += encoded.bytes;

          const imagePath = storageImagePath({
            uploaderId: userId,
            batchId: batch.id,
            rowIndex: sample.rowIndex,
            ext: encoded.ext,
          });
          await uploadVlmImage(supabase, imagePath, encoded);

          samples.push(
            sampleToPayload({
              sample,
              imagePath,
              originalImageName: match.entry.path.split("/").pop() ?? null,
              encoded,
            }),
          );
        } catch (caught) {
          const reason =
            caught instanceof VlmImageError ? caught.code : "image_upload_failed";
          localErrors.push({
            rowIndex: sample.rowIndex,
            reason,
            detail:
              caught instanceof Error
                ? caught.message.slice(0, 300)
                : "The image could not be processed.",
          });
        }

        await yieldToUi();
      }

      const uploadErrorCount = localErrors.length - preview.errors.length;
      if (vlmChunkUploadFailed(samples.length, uploadErrorCount)) {
        const summary = vlmUploadFailureSummary(
          localErrors,
          preview.errors.length,
        );
        chunkError(
          `No images were uploaded, so the chunk was not saved. ${summary ?? ""} Check the image source and retry the chunk.`,
        );
        return;
      }

      setProgress({ label: "Saving the chunk", done: samples.length, total: samples.length });
      const result = await commitVlmChunkAction({
        batchId: batch.id,
        chunkIndex: batch.nextChunkIndex,
        startRow: preview.startRow,
        endRow: preview.endRow,
        contentHash: preview.contentHash,
        samples,
        errors: localErrors.slice(0, 500),
        done: preview.done,
      });

      if (result.status !== "ok") {
        chunkError(`The chunk was not saved. ${result.message}`);
        return;
      }

      const loaded = result.data.loadedSamples;
      const invalid = result.data.invalidRows;
      const skipped = result.data.skippedSamples;
      const nextBatch: VlmBatch = {
        ...batch,
        nextChunkIndex: batch.nextChunkIndex + 1,
        nextRow: result.data.nextRow,
        loadedSamples: batch.loadedSamples + loaded,
        invalidRows: batch.invalidRows + invalid,
        skippedRows: batch.skippedRows + skipped,
        status: result.data.status,
      };
      setBatch(nextBatch);
      await refreshPanel();
      await loadErrors(batch.id);
      if (itemsOpen) await loadItems(batch.id);

      if (result.data.status === "failed") {
        chunkError(
          `No samples were loaded. This batch is marked failed with ${invalid.toLocaleString("en")} row errors.`,
          false,
        );
        setPreview(null);
      } else if (result.data.status === "completed") {
        if (uploadErrorCount > 0) {
          const summary = vlmUploadFailureSummary(
            localErrors,
            preview.errors.length,
          );
          setMessage({
            tone: "error",
            text: `Batch complete. ${nextBatch.loadedSamples.toLocaleString("en")} samples loaded. ${summary ?? ""} The failed rows are in the row errors list.`,
          });
        } else {
          setMessage({
            tone: invalid + skipped > 0 ? "info" : "ok",
            text: `Batch complete. ${nextBatch.loadedSamples.toLocaleString("en")} samples loaded, ${nextBatch.invalidRows.toLocaleString("en")} row errors, ${nextBatch.skippedRows.toLocaleString("en")} duplicates skipped.`,
          });
        }
        setPreview(null);
      } else {
        const previewReady = await preparePreview(nextBatch);
        if (previewReady) {
          if (uploadErrorCount > 0) {
            const summary = vlmUploadFailureSummary(
              localErrors,
              preview.errors.length,
            );
            setMessage({
              tone: "error",
              text: `Chunk saved with ${loaded.toLocaleString("en")} samples. ${summary ?? ""} The failed rows are in the row errors list.`,
            });
          } else {
            setMessage({
              tone: invalid > 0 ? "info" : "ok",
              text: `Chunk saved. ${loaded.toLocaleString("en")} samples loaded, ${invalid.toLocaleString("en")} row errors.`,
            });
          }
        }
      }
    } catch (caught) {
      chunkError(
        `The chunk was not saved. ${
          caught instanceof Error ? caught.message : "The request failed."
        }`,
      );
    } finally {
      setBusy(null);
      setProgress(null);
    }
  }

  const activeBatch = batch;
  const canStart = Boolean(prepared && fileHash && status && !busy);
  const progressPercent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : 0;

  return (
    <div className="space-y-5">
      {migrationMissing ? (
        <div
          role="alert"
          className="rounded-lg bg-surface p-5 text-body-sm text-body shadow-elev-1"
        >
          The VLM tables are not installed. Run
          <code className="mx-1 rounded bg-surface-2 px-1.5 py-0.5 text-caption">
            supabase/migrations/0015_vlm_core.sql
          </code>
          in the Supabase SQL editor, then reload this page.
        </div>
      ) : null}

      {message ? (
        <div
          ref={messageRef}
          role={message.tone === "error" ? "alert" : "status"}
          className={`flex flex-wrap items-center justify-between gap-3 rounded-lg p-4 text-body-sm ${messageTone(message)}`}
        >
          <span>{message.text}</span>
          {retryLoad ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={loadChunk}
              disabled={busy !== null}
            >
              Retry chunk
            </Button>
          ) : null}
        </div>
      ) : null}

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>VLM image storage</CardTitle>
            <CardDescription>
              Images use a separate {formatBytes(status?.vlm.quotaBytes ?? 0)}{" "}
              budget. The database checks the pause limits before every chunk.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Badge tone={status?.vlm.paused ? "error" : status?.vlm.warning ? "accent" : "neutral"}>
              {status?.vlm.paused ? "Paused" : status?.vlm.warning ? "Warning" : "Ready"}
            </Badge>
            {status ? (
              <Badge tone="neutral">
                {formatPercent(status.vlm.percent)} percent
              </Badge>
            ) : null}
          </div>
        </div>

        {status ? (
          <>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <div className="rounded-md bg-surface-2/60 p-4">
                <p className="text-caption text-mute">Used</p>
                <p className="mt-1 text-body-sm font-semibold text-ink">
                  {formatBytes(status.vlm.usedBytes)}
                </p>
              </div>
              <div className="rounded-md bg-surface-2/60 p-4">
                <p className="text-caption text-mute">Quota</p>
                <p className="mt-1 text-body-sm font-semibold text-ink">
                  {formatBytes(status.vlm.quotaBytes)}
                </p>
              </div>
              <div className="rounded-md bg-surface-2/60 p-4">
                <p className="text-caption text-mute">Stored images</p>
                <p className="mt-1 text-body-sm font-semibold text-ink">
                  {status.vlm.imagesStored.toLocaleString("en")}
                </p>
              </div>
            </div>
            <div
              role="progressbar"
              aria-label="VLM image storage used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.max(0, Math.min(100, status.vlm.percent))}
              className="mt-3 h-2 overflow-hidden rounded-full bg-surface-2"
            >
              <div
                className={
                  status.vlm.paused
                    ? "h-full rounded-full bg-error"
                    : "h-full rounded-full bg-accent"
                }
                style={{ width: `${Math.max(0, Math.min(100, status.vlm.percent))}%` }}
              />
            </div>
            <p className="mt-2 text-caption text-mute">
              Open VLM items {status.queue.open.toLocaleString("en")}. Pause at{" "}
              {status.queue.pauseAt.toLocaleString("en")}. Chunk size{" "}
              {status.settings.chunkSamples} samples, up to{" "}
              {status.settings.maxRowsPerChunk} rows.
            </p>
          </>
        ) : null}
      </Card>

      <Card>
        <CardTitle>Prepared dataset</CardTitle>
        <CardDescription>
          Select the prepared JSONL, then its images folder or a zip of that
          folder. Images are resized in this browser before upload.
        </CardDescription>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor="vlm-jsonl" className="text-body-sm font-medium text-ink">
              JSONL or JSON array
            </label>
            <input
              id="vlm-jsonl"
              type="file"
              accept=".jsonl,.json,application/jsonl,application/json"
              onChange={handleFile}
              disabled={busy !== null}
              className="block w-full rounded-md bg-surface p-2 text-body-sm text-body shadow-elev-1 file:mr-3 file:rounded-full file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-body-sm file:text-ink"
            />
            {prepared ? (
              <p className="text-caption text-mute">
                {prepared.originalName}, {formatBytes(prepared.originalSize)}
                {fileHash ? `, hash ${fileHash.slice(0, 12)}...` : ""}
              </p>
            ) : null}
            {busy === "hash" && hashProgress.total > 0 ? (
              <p className="text-caption text-mute">
                Hashing: {formatPercent((hashProgress.done / hashProgress.total) * 100)} percent
              </p>
            ) : null}
          </div>

          <div className="space-y-3">
            <div>
              <label htmlFor="vlm-folder" className="text-body-sm font-medium text-ink">
                Images folder
              </label>
              <input
                id="vlm-folder"
                ref={folderInputRef}
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp"
                onChange={handleFolder}
                disabled={busy !== null}
                className="mt-2 block w-full rounded-md bg-surface p-2 text-body-sm text-body shadow-elev-1 file:mr-3 file:rounded-full file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-body-sm file:text-ink"
              />
            </div>
            <div>
              <label htmlFor="vlm-zip" className="text-body-sm font-medium text-ink">
                Or a zip
              </label>
              <input
                id="vlm-zip"
                type="file"
                accept=".zip,application/zip"
                onChange={handleZip}
                disabled={busy !== null}
                className="mt-2 block w-full rounded-md bg-surface p-2 text-body-sm text-body shadow-elev-1 file:mr-3 file:rounded-full file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-body-sm file:text-ink"
              />
            </div>
            {imageLabel ? (
              <p className="text-caption text-mute">{imageLabel}</p>
            ) : (
              <p className="text-caption text-mute">
                No image source selected. Rows without a matching image are logged, not loaded.
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="text-body-sm text-body">
            Samples per chunk
            <Input
              type="number"
              min={5}
              max={40}
              value={chunkSamples}
              onChange={(event) => {
                const value = Number.parseInt(event.target.value, 10);
                setChunkSamples(Number.isFinite(value) ? value : 20);
              }}
              className="mt-1 w-24"
              disabled={busy !== null || activeBatch !== null}
            />
          </label>
          <label className="text-body-sm text-body">
            Translations per sample
            <Input
              type="number"
              min={1}
              max={5}
              value={targetCount}
              onChange={(event) => {
                const value = Number.parseInt(event.target.value, 10);
                setTargetCount(Number.isFinite(value) ? value : 1);
              }}
              className="mt-1 w-24"
              disabled={busy !== null || activeBatch !== null}
            />
          </label>
          <Button
            onClick={startBatch}
            disabled={!canStart}
            variant="primary"
          >
            {activeBatch ? "Start new batch" : "Start or resume batch"}
          </Button>
        </div>
      </Card>

      {activeBatch ? (
        <Card id="vlm-active-batch">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle>{activeBatch.fileName}</CardTitle>
              <CardDescription>
                {activeBatch.loadedSamples.toLocaleString("en")} samples,{" "}
                {activeBatch.loadedRows.toLocaleString("en")} rows,{" "}
                {activeBatch.invalidRows.toLocaleString("en")} errors,{" "}
                {activeBatch.skippedRows.toLocaleString("en")} duplicates.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <BatchStatusBadge status={activeBatch.status} />
              {activeBatch.status === "paused" ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => changeStatus("active")}
                  disabled={busy !== null}
                >
                  Resume
                </Button>
              ) : null}
              {activeBatch.status === "active" ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => changeStatus("paused")}
                  disabled={busy !== null}
                >
                  Pause
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDeleteTarget(activeBatch)}
                disabled={busy !== null}
              >
                Delete batch
              </Button>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-4">
            <div>
              <p className="text-caption text-mute">Next chunk</p>
              <p className="text-body-sm font-semibold text-ink">
                {activeBatch.nextChunkIndex.toLocaleString("en")}
              </p>
            </div>
            <div>
              <p className="text-caption text-mute">Next row</p>
              <p className="text-body-sm font-semibold text-ink">
                {activeBatch.nextRow.toLocaleString("en")}
              </p>
            </div>
            <div>
              <p className="text-caption text-mute">Chunk size</p>
              <p className="text-body-sm font-semibold text-ink">
                {activeBatch.chunkSize.toLocaleString("en")} samples
              </p>
            </div>
            <div>
              <p className="text-caption text-mute">Updated</p>
              <p className="text-body-sm font-semibold text-ink">
                {activeBatch.updatedAt
                  ? new Date(activeBatch.updatedAt).toLocaleString("en")
                  : "Not yet"}
              </p>
            </div>
          </div>

          {preview ? (
            <div className="mt-5 rounded-md bg-surface-2/50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-body-sm font-medium text-ink">
                  Next chunk preview
                </p>
                <Badge tone={preview.errors.length > 0 ? "accent" : "neutral"}>
                  {preview.rows.length.toLocaleString("en")} rows,{" "}
                  {preview.samples.length.toLocaleString("en")} samples,{" "}
                  {preview.errors.length.toLocaleString("en")} errors
                </Badge>
              </div>
              <p className="mt-1 text-caption text-mute">
                Rows {preview.startRow + 1} to {preview.endRow}
                {preview.done ? ", end of file" : ""}
              </p>

              {preview.samples.length > 0 ? (
                <ul className="mt-3 space-y-2">
                  {preview.samples.slice(0, 8).map((sample) => (
                    <li
                      key={`${sample.rowIndex}-${sample.imageRef}`}
                      className="rounded-md bg-surface p-3 text-caption text-body"
                    >
                      <span className="font-semibold text-ink">
                        {sample.imageRef}
                      </span>
                      <span className="ml-2">
                        {sample.turns.length} turns, rows{" "}
                        {sample.sourceRowIds.join(", ")}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}

              {preview.samples.length > 8 ? (
                <p className="mt-2 text-caption text-mute">
                  And {(preview.samples.length - 8).toLocaleString("en")} more samples.
                </p>
              ) : null}

              {preview.errors.length > 0 ? (
                <div className="mt-3">
                  <p className="text-caption font-medium text-error">
                    Rows that will be logged and skipped
                  </p>
                  <ul className="mt-1 space-y-1">
                    {preview.errors.slice(0, 10).map((error) => (
                      <li key={error.rowIndex} className="text-caption text-body">
                        Row {error.rowIndex}: {error.reason}
                        {error.detail ? ` (${error.detail})` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button
                  onClick={loadChunk}
                  disabled={
                    busy !== null ||
                    activeBatch.status !== "active" ||
                    pausedBySettings ||
                    preview.rows.length === 0 ||
                    !images
                  }
                >
                  {busy === "load" ? "Loading..." : "Load next chunk"}
                </Button>
                {!images ? (
                  <span className="text-caption text-error">
                    Choose the images folder or zip before loading.
                  </span>
                ) : null}
                {pausedBySettings ? (
                  <span className="text-caption text-error">
                    Imports are paused by the storage or queue limits.
                  </span>
                ) : null}
              </div>

              {progress ? (
                <div className="mt-3">
                  <p className="text-caption text-mute">
                    {progress.label}: {progress.done} of {progress.total}
                  </p>
                  <div className="mt-1 h-2 overflow-hidden rounded-full bg-surface">
                    <div
                      className="h-full rounded-full bg-accent"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="mt-5 border-t border-hairline pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-body-sm font-medium text-ink">
                Loaded samples
              </p>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => toggleItems(activeBatch.id)}
                disabled={busy !== null || activeBatch.loadedSamples === 0}
              >
                {itemsOpen ? "Hide samples" : "Show samples"}
              </Button>
            </div>

            {itemsOpen ? (
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-caption">
                  <thead className="text-mute">
                    <tr>
                      <th className="py-1 pr-3 font-medium">English</th>
                      <th className="py-1 pr-3 font-medium">Status</th>
                      <th className="py-1 pr-3 font-medium">Work</th>
                      <th className="py-1 font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr key={item.id} className="border-t border-hairline">
                        <td className="max-w-md py-1 pr-3 text-body">
                          {item.preview || "No English preview"}
                        </td>
                        <td className="py-1 pr-3 text-body">{item.status}</td>
                        <td className="py-1 pr-3 text-body">
                          {item.translationCount}T, {item.claimCount}C,{" "}
                          {item.reviewCount}R, {item.exportedCount}E
                        </td>
                        <td className="py-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setItemTarget(item)}
                            disabled={busy !== null}
                          >
                            Delete
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {items.length === 0 ? (
                  <p className="mt-2 text-caption text-mute">
                    No samples are loaded in this batch.
                  </p>
                ) : null}
                {itemsHasMore ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="mt-2"
                    onClick={() => loadItems(activeBatch.id, items.length)}
                    disabled={busy !== null}
                  >
                    Load more samples
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          {errorTotal > 0 ? (
            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-body-sm font-medium text-ink">
                  Row errors ({errorTotal.toLocaleString("en")})
                </p>
                {errors.length < errorTotal ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => loadErrors(activeBatch.id, errors.length)}
                  >
                    Load more
                  </Button>
                ) : null}
              </div>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-caption">
                  <thead className="text-mute">
                    <tr>
                      <th className="py-1 pr-3 font-medium">Row</th>
                      <th className="py-1 pr-3 font-medium">Reason</th>
                      <th className="py-1 font-medium">Detail</th>
                    </tr>
                  </thead>
                  <tbody>
                    {errors.map((error, index) => (
                      <tr
                        key={`${error.rowIndex}-${error.reason}-${index}`}
                        className="border-t border-hairline"
                      >
                        <td className="py-1 pr-3 text-ink">
                          {error.rowIndex.toLocaleString("en")}
                        </td>
                        <td className="py-1 pr-3 text-error">{error.reason}</td>
                        <td className="py-1 text-body">{error.detail ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>Recent VLM batches</CardTitle>
            <CardDescription>
              Resume by selecting the same file, or delete a batch with a safe
              preview.
            </CardDescription>
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={refreshPanel}
            disabled={busy !== null}
          >
            Refresh
          </Button>
        </div>

        {batches.length === 0 ? (
          <p className="mt-4 text-body-sm text-mute">No VLM batches yet.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-body-sm">
              <thead className="text-caption text-mute">
                <tr>
                  <th className="py-2 pr-3 font-medium">File</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium">Samples</th>
                  <th className="py-2 pr-3 font-medium">Errors</th>
                  <th className="py-2 pr-3 font-medium">Updated</th>
                  <th className="py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {batches.map((entry) => (
                  <tr key={entry.id} className="border-t border-hairline">
                    <td className="py-2 pr-3">
                      <span className="font-medium text-ink">{entry.fileName}</span>
                      <span className="block text-caption text-mute">
                        Row {entry.nextRow.toLocaleString("en")}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      <BatchStatusBadge status={entry.status} />
                    </td>
                    <td className="py-2 pr-3 text-body">
                      {entry.loadedSamples.toLocaleString("en")}
                    </td>
                    <td className="py-2 pr-3 text-body">
                      {entry.invalidRows.toLocaleString("en")}
                    </td>
                    <td className="py-2 pr-3 text-caption text-mute">
                      {entry.updatedAt
                        ? new Date(entry.updatedAt).toLocaleDateString("en")
                        : ""}
                    </td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => selectBatch(entry)}
                          disabled={busy !== null}
                        >
                          Open
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDeleteTarget(entry)}
                          disabled={busy !== null}
                        >
                          Delete
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {itemTarget ? (
        <VlmItemDeleteDialog
          item={itemTarget}
          onClose={() => setItemTarget(null)}
          onDeleted={async (result) => {
            const batchId = activeBatch?.id ?? null;
            setItemTarget(null);
            await refreshPanel();
            if (result.batchRemoved) {
              setBatch(null);
              setPreview(null);
              setItems([]);
              setItemsOpen(false);
              setItemsHasMore(false);
            } else if (batchId) {
              await loadItems(batchId);
              await loadErrors(batchId);
            }
            setMessage({
              tone: "ok",
              text: result.batchRemoved
                ? "Sample deleted. The batch had no samples left and was removed."
                : "Sample deleted.",
            });
          }}
        />
      ) : null}

      {deleteTarget ? (
        <VlmDeleteDialog
          batch={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={async (result) => {
            setDeleteTarget(null);
            if (batch?.id === deleteTarget.id) {
              setBatch(null);
              setPreview(null);
              setErrors([]);
              setErrorTotal(0);
              setItems([]);
              setItemsOpen(false);
              setItemsHasMore(false);
              setItemTarget(null);
            }
            await refreshPanel();
            setMessage({
              tone: "ok",
              text: result.batchRemoved
                ? "Batch deleted."
                : `Safe delete removed ${result.deletedItems.toLocaleString("en")} samples. ${result.remainingItems.toLocaleString("en")} protected samples remain.`,
            });
          }}
        />
      ) : null}
    </div>
  );
}

function VlmDeleteDialog({
  batch,
  onClose,
  onDeleted,
}: {
  batch: VlmBatch;
  onClose: () => void;
  onDeleted: (result: VlmDeleteResult) => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<VlmDeletePreview | null>(null);
  const [includeWork, setIncludeWork] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const isEmptyBatch = preview?.totalItems === 0;

  useEffect(() => {
    let cancelled = false;
    getVlmDeletePreviewAction(batch.id).then((result) => {
      if (cancelled) return;
      if (result.status === "ok") setPreview(result.data);
      else setMessage(result.message);
    });
    return () => {
      cancelled = true;
    };
  }, [batch.id]);

  async function remove(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const result = await deleteVlmBatchAction({
        batchId: batch.id,
        includeWork,
        confirm: includeWork ? confirm : null,
      });
      setBusy(false);

      if (result.status !== "ok") {
        setMessage(result.message);
        return;
      }
      await onDeleted(result.data);
    } catch {
      setBusy(false);
      setMessage("The delete could not be started. Nothing was removed.");
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="vlm-delete-title"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 p-4 sm:items-center"
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-lg bg-surface p-5 shadow-elev-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="vlm-delete-title" className="text-display-sm font-semibold text-ink">
              Delete {batch.fileName}
            </h2>
            <p className="mt-1 text-body-sm text-body">
              {isEmptyBatch
                ? "This batch has no samples. Deleting it removes the batch row, its chunk records and its row errors."
                : "The safe option removes only open samples with no translation, claim or review record."}
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>

        {message ? (
          <p role="alert" className="mt-3 rounded-md bg-surface-2 p-3 text-body-sm text-error">
            {message}
          </p>
        ) : null}

        {preview ? (
          <>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              <p className="text-body-sm text-body">
                Samples: {preview.totalItems.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Safe to delete: {preview.safeItems.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Protected: {preview.protectedItems.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Exported: {preview.exportedItems.toLocaleString("en")}
              </p>
            </div>

            {isEmptyBatch ? (
              <p className="mt-3 rounded-md bg-surface-2/60 p-3 text-body-sm text-body">
                This batch has no samples and no work, so it can be deleted
                without a typed confirmation. Its chunk records and row errors
                are removed with it.
              </p>
            ) : null}

            {preview.protectedItems > 0 ? (
              <label className="mt-4 flex items-start gap-2 rounded-md bg-surface-2/60 p-3 text-body-sm text-body">
                <input
                  type="checkbox"
                  checked={includeWork}
                  onChange={(event) => setIncludeWork(event.target.checked)}
                  className="mt-0.5"
                />
                Include translated, claimed, reviewed or exported samples. This
                also removes their work and the batch.
              </label>
            ) : null}

            {includeWork ? (
              <label className="mt-3 block text-body-sm text-body">
                Type DELETE to confirm
                <Input
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  className="mt-1"
                  autoComplete="off"
                />
              </label>
            ) : null}

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button
                onClick={remove}
                disabled={
                  busy ||
                  (includeWork && confirm !== "DELETE") ||
                  (!includeWork && preview.safeItems === 0 && !isEmptyBatch)
                }
              >
                {busy
                  ? "Deleting..."
                  : includeWork
                    ? "Delete everything"
                    : isEmptyBatch
                      ? "Delete empty batch"
                      : "Delete safe samples"}
              </Button>
            </div>
          </>
        ) : (
          <p className="mt-4 text-body-sm text-mute">Loading the safe preview...</p>
        )}
      </div>
    </div>
  );
}

function VlmItemDeleteDialog({
  item,
  onClose,
  onDeleted,
}: {
  item: VlmBatchItem;
  onClose: () => void;
  onDeleted: (result: VlmDeleteResult) => void | Promise<void>;
}) {
  const [preview, setPreview] = useState<VlmItemDeletePreview | null>(null);
  const [includeWork, setIncludeWork] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getVlmItemDeletePreviewAction(item.id).then((result) => {
      if (cancelled) return;
      if (result.status === "ok") setPreview(result.data);
      else setMessage(result.message);
    });
    return () => {
      cancelled = true;
    };
  }, [item.id]);

  async function remove(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const result = await deleteVlmItemAction({
        itemId: item.id,
        includeWork,
        confirm: includeWork ? confirm : null,
      });
      setBusy(false);

      if (result.status !== "ok") {
        setMessage(result.message);
        return;
      }
      await onDeleted(result.data);
    } catch {
      setBusy(false);
      setMessage("The delete could not be started. Nothing was removed.");
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="vlm-item-delete-title"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 p-4 sm:items-center"
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-surface p-5 shadow-elev-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2
              id="vlm-item-delete-title"
              className="text-display-sm font-semibold text-ink"
            >
              Delete one sample
            </h2>
            <p className="mt-1 text-body-sm text-body">
              {item.preview || "No English preview"}
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </div>

        {message ? (
          <p role="alert" className="mt-3 rounded-md bg-surface-2 p-3 text-body-sm text-error">
            {message}
          </p>
        ) : null}

        {preview ? (
          <>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              <p className="text-body-sm text-body">Status: {preview.status}</p>
              <p className="text-body-sm text-body">
                Translations: {preview.translationCount.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Claims: {preview.claimCount.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Reviews: {preview.reviewCount.toLocaleString("en")}
              </p>
              <p className="text-body-sm text-body">
                Exported: {preview.exportedCount.toLocaleString("en")}
              </p>
            </div>

            {!preview.canDeleteSafe ? (
              <label className="mt-4 flex items-start gap-2 rounded-md bg-surface-2/60 p-3 text-body-sm text-body">
                <input
                  type="checkbox"
                  checked={includeWork}
                  onChange={(event) => setIncludeWork(event.target.checked)}
                  className="mt-0.5"
                />
                Include the translation, claim and review work for this sample.
              </label>
            ) : null}

            {includeWork ? (
              <label className="mt-3 block text-body-sm text-body">
                Type DELETE to confirm
                <Input
                  value={confirm}
                  onChange={(event) => setConfirm(event.target.value)}
                  className="mt-1"
                  autoComplete="off"
                />
              </label>
            ) : null}

            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button
                onClick={remove}
                disabled={
                  busy ||
                  (!preview.canDeleteSafe && !includeWork) ||
                  (includeWork && confirm !== "DELETE")
                }
              >
                {busy ? "Deleting..." : "Delete sample"}
              </Button>
            </div>
          </>
        ) : (
          <p className="mt-4 text-body-sm text-mute">Loading the safe preview...</p>
        )}
      </div>
    </div>
  );
}
