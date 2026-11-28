"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { canImport } from "@/lib/admin/upload/access";
import { getProfile, getSessionUser } from "@/lib/auth";
import { logRpcError } from "@/lib/rpc-log";
import { createClient } from "@/lib/supabase/server";
import {
  isVlmBatchAllFailed,
  parseVlmBatch,
  parseVlmBatchItem,
  parseVlmCommitResult,
  parseVlmDeleteResult,
  parseVlmItemDeletePreview,
  type VlmBatch,
  type VlmBatchError,
  type VlmBatchItem,
  type VlmBatchStatus,
  type VlmCommitResult,
  type VlmDeletePreview,
  type VlmDeleteResult,
  type VlmItemDeletePreview,
} from "@/lib/vlm/admin";
import {
  getVlmAdminStatus,
  getVlmBatchErrors,
  getVlmBatches,
  getVlmDeletePreview,
} from "@/lib/vlm/import-server";
import { VLM_MAX_SAMPLES_PER_CHUNK, VLM_MAX_TURN_CHARS, VLM_MAX_TURNS_LIMIT } from "@/lib/vlm/limits";
import type { VlmAdminStatus } from "@/lib/vlm/admin";

/**
 * Server actions for the admin VLM import. The text import actions are not
 * changed: this file only adds the VLM tab. Every action checks the admin role
 * before it calls the database, and every VLM RPC checks is_admin() again.
 *
 * Images never pass through a server action. The browser uploads them to the
 * private bucket and this action receives only paths and metadata.
 */

export type VlmActionResult<T> =
  | { status: "ok"; data: T }
  | { status: "error"; message: string; code: string | null };

const STATUSES = [
  "active",
  "paused",
  "completed",
  "failed",
  "abandoned",
] as const;

const uuid = z.uuid();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const nullableText = (max: number) => z.string().max(max).nullable();

const turnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1).max(VLM_MAX_TURN_CHARS),
});

const sampleSchema = z.object({
  rowIndex: z.number().int().min(1).max(999_999),
  kind: z.enum(["qa", "caption"]).default("qa"),
  imagePath: z.string().min(1).max(200),
  imageExt: z.enum(["webp", "jpg"]),
  imageWidth: z.number().int().min(1).max(100_000),
  imageHeight: z.number().int().min(1).max(100_000),
  imageBytes: z.number().int().min(1).max(5 * 1024 * 1024),
  imageSha256: sha256,
  originalImageName: nullableText(255),
  imageRef: z.string().min(1).max(2000),
  imageSourceSha256: sha256.nullable(),
  turns: z.array(turnSchema).min(2).max(VLM_MAX_TURNS_LIMIT),
  sourceRowIds: z.array(z.string().max(120)).max(200),
  sourceName: nullableText(160),
  sourceItemId: nullableText(120),
  imageUrl: z.string().max(2000).nullable(),
  license: nullableText(120),
  attribution: nullableText(300),
});

const errorSchema = z.object({
  rowIndex: z.number().int().min(1).max(999_999),
  reason: z.string().min(1).max(120),
  detail: z.string().max(300).nullable(),
});

const createSchema = z.object({
  fileName: z.string().min(1).max(255),
  fileSize: z.number().int().min(1).max(524_288_000),
  fileHash: sha256,
  sourceName: z.string().max(160).nullable(),
  chunkSamples: z.number().int().min(5).max(VLM_MAX_SAMPLES_PER_CHUNK),
  targetCount: z.number().int().min(1).max(5),
});

const resumeSchema = z.object({
  batchId: uuid,
  chunkIndex: z.number().int().min(0),
  startRow: z.number().int().min(0),
  endRow: z.number().int().min(0),
  contentHash: sha256,
});

const commitSchema = z.object({
  batchId: uuid,
  chunkIndex: z.number().int().min(0),
  startRow: z.number().int().min(0),
  endRow: z.number().int().min(0),
  contentHash: sha256,
  samples: z.array(sampleSchema).max(VLM_MAX_SAMPLES_PER_CHUNK),
  errors: z.array(errorSchema).max(500),
  done: z.boolean(),
});

const statusSchema = z.object({
  batchId: uuid,
  status: z.enum(STATUSES),
});

const deleteSchema = z.object({
  batchId: uuid,
  includeWork: z.boolean(),
  confirm: z.string().max(20).nullable(),
});

const itemDeleteSchema = z.object({
  itemId: uuid,
  includeWork: z.boolean(),
  confirm: z.string().max(20).nullable(),
});

async function requireAdmin(): Promise<boolean> {
  const user = await getSessionUser();
  if (!user) return false;
  const profile = await getProfile(user.id);
  return canImport(profile?.role);
}

function messageOf(error: { message: string; code?: string | null; hint?: string | null }): string {
  if (error.message.includes("VLM_STORAGE_FULL")) {
    return "The VLM image budget is full. Pause imports or remove a batch before loading more.";
  }
  if (error.message.includes("VLM_PAUSE_DB") || error.message.includes("VLM_PAUSE_QUEUE")) {
    return "Imports are paused by the upload pause controls. Resume them in admin settings first.";
  }
  if (error.message.includes("VLM_PAUSED")) {
    return "This batch is paused. Set it to active before loading another chunk.";
  }
  if (error.message.includes("VLM_COMPLETED")) {
    return "This batch is already complete.";
  }
  if (error.message.includes("VLM_CHUNK_CONFLICT")) {
    return "The file changed since the last chunk. Start a new import for the changed file.";
  }
  if (error.message.includes("VLM_ROW_MISMATCH") || error.message.includes("VLM_CHUNK_OUT_OF_ORDER")) {
    return "The saved row position no longer matches this file. Start a new import.";
  }
  if (error.message.includes("VLM_STORAGE_STATUS")) {
    return "The VLM storage meter is not available.";
  }
  return error.message;
}

async function rpcError(prefix: string, error: {
  message: string;
  code?: string | null;
  hint?: string | null;
  details?: string | null;
}): Promise<VlmActionResult<never>> {
  logRpcError(prefix, error);
  return {
    status: "error",
    message: messageOf(error),
    code: error.code ?? null,
  };
}

export async function getVlmPanelAction(): Promise<
  VlmActionResult<{ status: VlmAdminStatus | null; batches: VlmBatch[] }>
> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const [status, batches] = await Promise.all([
    getVlmAdminStatus(),
    getVlmBatches(50),
  ]);
  return { status: "ok", data: { status, batches } };
}

export async function getVlmBatchesAction(): Promise<
  VlmActionResult<VlmBatch[]>
> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }
  return { status: "ok", data: await getVlmBatches(50) };
}

export async function getVlmBatchErrorsAction(input: {
  batchId: string;
  offset?: number;
  limit?: number;
}): Promise<VlmActionResult<{ total: number; rows: VlmBatchError[] }>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = z
    .object({
      batchId: uuid,
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Invalid error request.", code: "VLM_INVALID" };
  }

  const page = await getVlmBatchErrors(
    parsed.data.batchId,
    parsed.data.offset ?? 0,
    parsed.data.limit ?? 50,
  );
  return { status: "ok", data: page };
}

export async function getVlmDeletePreviewAction(
  batchId: string,
): Promise<VlmActionResult<VlmDeletePreview>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = uuid.safeParse(batchId);
  if (!parsed.success) {
    return { status: "error", message: "Invalid batch.", code: "VLM_INVALID" };
  }

  const preview = await getVlmDeletePreview(parsed.data);
  if (!preview) {
    return { status: "error", message: "The batch preview could not be read.", code: "VLM_PREVIEW" };
  }
  return { status: "ok", data: preview };
}

export async function getVlmBatchItemsAction(input: {
  batchId: string;
  offset?: number;
  limit?: number;
}): Promise<
  VlmActionResult<{ items: VlmBatchItem[]; hasMore: boolean }>
> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = z
    .object({
      batchId: uuid,
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Invalid sample request.", code: "VLM_INVALID" };
  }

  const limit = parsed.data.limit ?? 50;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_batch_items", {
    p_batch_id: parsed.data.batchId,
    p_limit: limit,
    p_offset: parsed.data.offset ?? 0,
  });
  if (error) return rpcError("[vlm_batch_items]", error);

  const rows = Array.isArray(data) ? data : [];
  const items: VlmBatchItem[] = [];
  for (const row of rows) {
    const item = parseVlmBatchItem(row);
    if (item) items.push(item);
  }
  return { status: "ok", data: { items, hasMore: rows.length === limit } };
}

export async function getVlmItemDeletePreviewAction(
  itemId: string,
): Promise<VlmActionResult<VlmItemDeletePreview>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = uuid.safeParse(itemId);
  if (!parsed.success) {
    return { status: "error", message: "Invalid sample.", code: "VLM_INVALID" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_item_delete_preview", {
    p_item_id: parsed.data,
  });
  if (error) return rpcError("[vlm_item_delete_preview]", error);

  const preview = parseVlmItemDeletePreview(data);
  if (!preview) {
    return {
      status: "error",
      message: "The sample preview could not be read.",
      code: "VLM_PREVIEW",
    };
  }
  return { status: "ok", data: preview };
}

export async function deleteVlmItemAction(input: {
  itemId: string;
  includeWork: boolean;
  confirm: string | null;
}): Promise<VlmActionResult<VlmDeleteResult>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = itemDeleteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Check the sample delete confirmation.",
      code: "VLM_INVALID",
    };
  }

  const supabase = await createClient();
  const previewResult = await supabase.rpc("vlm_item_delete_preview", {
    p_item_id: parsed.data.itemId,
  });
  if (previewResult.error) {
    return rpcError("[vlm_item_delete_preview]", previewResult.error);
  }

  const preview = parseVlmItemDeletePreview(previewResult.data);
  if (!preview) {
    return {
      status: "error",
      message: "The sample preview could not be read.",
      code: "VLM_PREVIEW",
    };
  }

  if (parsed.data.includeWork) {
    if (parsed.data.confirm !== "DELETE") {
      return {
        status: "error",
        message: "Type DELETE to include translated, claimed or reviewed work.",
        code: "DELETE_CONFIRM_REQUIRED",
      };
    }
  } else if (!preview.canDeleteSafe) {
    return {
      status: "error",
      message:
        "This sample has translation, claim or review work. Include the work to delete it.",
      code: "VLM_ITEM_PROTECTED",
    };
  }

  if (preview.imagePath && !preview.imagePurged) {
    const storageError = await removeStorageObjects([preview.imagePath]);
    if (storageError) {
      return { status: "error", message: storageError, code: "VLM_STORAGE_DELETE" };
    }
  }

  const { data, error } = await supabase.rpc("vlm_delete_item", {
    p_item_id: parsed.data.itemId,
    p_include_work: parsed.data.includeWork,
    p_confirm: parsed.data.confirm,
  });
  if (error) return rpcError("[vlm_delete_item]", error);

  const result = parseVlmDeleteResult(data);
  if (!result) {
    return {
      status: "error",
      message: "The delete finished but the reply was not readable.",
      code: "VLM_PARSE",
    };
  }

  revalidatePath("/admin/upload");
  return { status: "ok", data: result };
}

export async function createVlmBatchAction(input: {
  fileName: string;
  fileSize: number;
  fileHash: string;
  sourceName: string | null;
  chunkSamples: number;
  targetCount: number;
}): Promise<VlmActionResult<VlmBatch>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = createSchema.safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Check the batch details.", code: "VLM_INVALID" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_create_batch", {
    p_file_name: parsed.data.fileName,
    p_file_size: parsed.data.fileSize,
    p_file_hash: parsed.data.fileHash,
    p_source_name: parsed.data.sourceName,
    p_chunk_samples: parsed.data.chunkSamples,
    p_target_count: parsed.data.targetCount,
  });

  if (error) return rpcError("[vlm_create_batch]", error);

  const rows = Array.isArray(data) ? data : [];
  const batch = parseVlmBatch(rows[0]);
  if (!batch) {
    return { status: "error", message: "The batch was created but the reply was not readable.", code: "VLM_PARSE" };
  }

  revalidatePath("/admin/upload");
  return { status: "ok", data: batch };
}

export async function verifyVlmResumeAction(input: {
  batchId: string;
  chunkIndex: number;
  startRow: number;
  endRow: number;
  contentHash: string;
}): Promise<VlmActionResult<{ matched: boolean }>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = resumeSchema.safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Check the resume position.", code: "VLM_INVALID" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_verify_resume", {
    p_batch_id: parsed.data.batchId,
    p_chunk_index: parsed.data.chunkIndex,
    p_start_row: parsed.data.startRow,
    p_end_row: parsed.data.endRow,
    p_content_hash: parsed.data.contentHash,
  });

  if (error) return rpcError("[vlm_verify_resume]", error);
  return { status: "ok", data: { matched: data === true } };
}

async function batchStatus(batchId: string): Promise<VlmBatch | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_batch_status", {
    p_batch_id: batchId,
  });
  if (error) {
    logRpcError("[vlm_batch_status]", error);
    return null;
  }
  const rows = Array.isArray(data) ? data : [];
  return parseVlmBatch(rows[0]);
}

export async function commitVlmChunkAction(input: {
  batchId: string;
  chunkIndex: number;
  startRow: number;
  endRow: number;
  contentHash: string;
  samples: unknown[];
  errors: unknown[];
  done: boolean;
}): Promise<VlmActionResult<VlmCommitResult>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = commitSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      status: "error",
      message: issue ? `${issue.path.join(".")}: ${issue.message}` : "Check the chunk.",
      code: "VLM_INVALID",
    };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_commit_chunk", {
    p_batch_id: parsed.data.batchId,
    p_chunk_index: parsed.data.chunkIndex,
    p_start_row: parsed.data.startRow,
    p_end_row: parsed.data.endRow,
    p_content_hash: parsed.data.contentHash,
    p_samples: parsed.data.samples,
    p_errors: parsed.data.errors,
    p_done: parsed.data.done,
  });

  if (error) return rpcError("[vlm_commit_chunk]", error);

  const rows = Array.isArray(data) ? data : [];
  const result = parseVlmCommitResult(rows[0]);
  if (!result) {
    return { status: "error", message: "The chunk was saved but the reply was not readable.", code: "VLM_PARSE" };
  }

  let finalResult = result;
  if (result.status === "completed") {
    const batch = await batchStatus(parsed.data.batchId);
    if (batch && isVlmBatchAllFailed(batch)) {
      const failed = await supabase.rpc("vlm_set_batch_status", {
        p_batch_id: parsed.data.batchId,
        p_status: "failed",
      });
      if (!failed.error) finalResult = { ...result, status: "failed" };
    }
  }

  revalidatePath("/admin/upload");
  return { status: "ok", data: finalResult };
}

export async function setVlmBatchStatusAction(input: {
  batchId: string;
  status: VlmBatchStatus;
}): Promise<VlmActionResult<{ status: VlmBatchStatus }>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = statusSchema.safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Invalid batch status.", code: "VLM_INVALID" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_set_batch_status", {
    p_batch_id: parsed.data.batchId,
    p_status: parsed.data.status,
  });
  if (error) return rpcError("[vlm_set_batch_status]", error);

  revalidatePath("/admin/upload");
  return {
    status: "ok",
    data: { status: typeof data === "string" ? (data as VlmBatchStatus) : parsed.data.status },
  };
}

async function removeStorageObjects(paths: string[]): Promise<string | null> {
  if (paths.length === 0) return null;
  const supabase = await createClient();

  for (let index = 0; index < paths.length; index += 100) {
    const chunk = paths.slice(index, index + 100);
    const { error } = await supabase.storage.from("vlm-images").remove(chunk);
    if (error) {
      logRpcError("[vlm_delete_batch storage]", error);
      return "The Storage images could not be removed. Nothing was deleted from the database.";
    }
  }
  return null;
}

export async function deleteVlmBatchAction(input: {
  batchId: string;
  includeWork: boolean;
  confirm: string | null;
}): Promise<VlmActionResult<VlmDeleteResult>> {
  if (!(await requireAdmin())) {
    return { status: "error", message: "Admin only.", code: "ADMIN_FORBIDDEN" };
  }

  const parsed = deleteSchema.safeParse(input);
  if (!parsed.success) {
    return { status: "error", message: "Check the delete confirmation.", code: "VLM_INVALID" };
  }

  const preview = await getVlmDeletePreview(parsed.data.batchId);
  if (!preview) {
    return { status: "error", message: "The batch preview could not be read.", code: "VLM_PREVIEW" };
  }
  if (parsed.data.includeWork && parsed.data.confirm !== "DELETE") {
    return {
      status: "error",
      message: "Type DELETE to include translated, claimed or reviewed samples.",
      code: "DELETE_CONFIRM_REQUIRED",
    };
  }

  const paths = parsed.data.includeWork
    ? preview.imagePaths
    : preview.safeImagePaths;
  const storageError = await removeStorageObjects(paths);
  if (storageError) {
    return { status: "error", message: storageError, code: "VLM_STORAGE_DELETE" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_delete_batch", {
    p_batch_id: parsed.data.batchId,
    p_include_work: parsed.data.includeWork,
    p_confirm: parsed.data.confirm,
  });
  if (error) return rpcError("[vlm_delete_batch]", error);

  const result = parseVlmDeleteResult(data);
  if (!result) {
    return { status: "error", message: "The delete finished but the reply was not readable.", code: "VLM_PARSE" };
  }

  revalidatePath("/admin/upload");
  return { status: "ok", data: result };
}
