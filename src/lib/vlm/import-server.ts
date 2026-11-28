import {
  parseVlmAdminStatus,
  parseVlmBatch,
  parseVlmBatchError,
  parseVlmDeletePreview,
  type VlmAdminStatus,
  type VlmBatch,
  type VlmBatchError,
  type VlmDeletePreview,
} from "./admin";
import { logRpcError } from "../rpc-log";
import { createClient } from "../supabase/server";

/**
 * Server only reads for the admin VLM import. Every RPC checks is_admin()
 * inside the database. The page checks the role before calling these, and the
 * actions check it again.
 */

export async function getVlmAdminStatus(): Promise<VlmAdminStatus | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_admin_status");

  if (error) {
    logRpcError("[vlm_admin_status]", error);
    return null;
  }

  const parsed = parseVlmAdminStatus(data);
  if (!parsed) {
    logRpcError("[vlm_admin_status]", {
      message: "Unexpected admin status payload",
      code: "VLM_PARSE",
    });
    return null;
  }

  return parsed;
}

export async function getVlmBatches(limit = 50): Promise<VlmBatch[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_batches", {
    p_limit: Math.min(100, Math.max(1, limit)),
  });

  if (error) {
    logRpcError("[vlm_batches]", error);
    return [];
  }

  const rows = Array.isArray(data) ? data : [];
  const batches: VlmBatch[] = [];
  for (const row of rows) {
    const batch = parseVlmBatch(row);
    if (batch) batches.push(batch);
  }
  return batches;
}

export type VlmBatchErrorPage = {
  total: number;
  rows: VlmBatchError[];
};

export async function getVlmBatchErrors(
  batchId: string,
  offset = 0,
  limit = 50,
): Promise<VlmBatchErrorPage> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_batch_errors", {
    p_batch_id: batchId,
    p_offset: Math.max(0, offset),
    p_limit: Math.min(200, Math.max(1, limit)),
  });

  if (error) {
    logRpcError("[vlm_batch_errors]", error);
    return { total: 0, rows: [] };
  }

  const rows = Array.isArray(data) ? data : [];
  let total = 0;
  const errors: VlmBatchError[] = [];

  for (const row of rows) {
    if (row && typeof row === "object") {
      const value = (row as { out_total?: unknown }).out_total;
      if (typeof value === "number" && Number.isFinite(value)) total = value;
    }
    const parsed = parseVlmBatchError(row);
    if (parsed) errors.push(parsed);
  }

  return { total, rows: errors };
}

export async function getVlmDeletePreview(
  batchId: string,
): Promise<VlmDeletePreview | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("vlm_delete_preview", {
    p_batch_id: batchId,
  });

  if (error) {
    logRpcError("[vlm_delete_preview]", error);
    return null;
  }

  return parseVlmDeletePreview(data);
}
