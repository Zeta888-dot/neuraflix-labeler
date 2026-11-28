"use server";
 
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getSessionUser } from "@/lib/auth";
import { logRpcError } from "@/lib/rpc-log";
import { createClient } from "@/lib/supabase/server";
import {
  parseVlmClaimRow,
  type VlmActionError,
  type VlmImageResult,
  type VlmPauseReason,
  type VlmQueueResult,
  type VlmSubmitResult,
  type VlmWorkspace,
} from "@/lib/vlm/client";
import { vlmPauseMessage, vlmRpcError } from "@/lib/vlm/client";
import { VLM_BUCKET, isValidStoragePath } from "@/lib/vlm/paths";
import type { VlmDraft, VlmEnglish, VlmPartErrors } from "@/lib/vlm/types";
import { validateVlmDraft } from "@/lib/vlm/validate";
import { buildVlmSubmission } from "@/lib/vlm/workspace";

/**
 * Server actions for the VLM contributor workspace. Each action rechecks the
 * session because a server action is reachable by direct POST. Item rows stay
 * closed; the RPCs own the claim, the validation and the write.
 */

type Db = Awaited<ReturnType<typeof createClient>>;

type WorkStatus = {
  paused: boolean;
  reason: VlmPauseReason | null;
  recent: number | null;
  limit: number;
};

async function requireUserId(): Promise<string> {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  return user.id;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstRow(value: unknown): Record<string, unknown> | null {
  return recordOf(Array.isArray(value) ? value[0] : value);
}

function numberFrom(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function pauseReasonFrom(message: string): VlmPauseReason | null {
  if (message.includes("VLM_PAUSE_DB")) return "database";
  if (message.includes("VLM_PAUSE_STORAGE") || message.includes("VLM_STORAGE_FULL")) {
    return "storage";
  }
  if (message.includes("VLM_RATE_LIMIT") || message.includes("RATE_LIMIT")) {
    return "rate";
  }
  return null;
}

async function workStatus(db: Db): Promise<WorkStatus> {
  const { data, error } = await db.rpc("vlm_work_status");
  if (error) {
    logRpcError("[vlm_work_status]", error);
    return { paused: false, reason: null, recent: null, limit: 60 };
  }

  const row = firstRow(data);
  if (!row) {
    logRpcError("[vlm_work_status]", {
      message: "Unexpected work status payload",
      code: "VLM_PARSE",
    });
    return { paused: false, reason: null, recent: null, limit: 60 };
  }

  const reason = typeof row.out_reason === "string" ? row.out_reason : null;
  const allowed: VlmPauseReason[] = ["database", "storage", "rate"];
  return {
    paused: row.out_paused === true && allowed.includes(reason as VlmPauseReason),
    reason: allowed.includes(reason as VlmPauseReason)
      ? (reason as VlmPauseReason)
      : null,
    recent: numberFrom(row.out_submissions_last_hour),
    limit: Math.max(1, numberFrom(row.out_hourly_limit) ?? 60),
  };
}

function pausedWorkspace(status: WorkStatus): VlmWorkspace {
  const reason = status.reason ?? "storage";
  return {
    claim: {
      status: "paused",
      reason,
      message: vlmPauseMessage(reason),
    },
    submittedThisHour: status.recent,
    hourlyLimit: status.limit,
  };
}

function errorWorkspace(message: string): VlmWorkspace {
  return {
    claim: { status: "error", message },
    submittedThisHour: null,
    hourlyLimit: 60,
  };
}

async function skippedItemCount(db: Db): Promise<number> {
  const { data, error } = await db.rpc("skipped_vlm_count");
  if (error) {
    logRpcError("[skipped_vlm_count]", error);
    return 0;
  }
  const count = numberFrom(data) ?? 0;
  return count > 0 ? count : 0;
}

async function signImage(
  db: Db,
  imagePath: string,
): Promise<VlmImageResult> {
  const access = await db.rpc("vlm_can_read_image", { p_name: imagePath });
  if (access.error) {
    logRpcError("[vlm_can_read_image]", access.error);
    return {
      status: "error",
      message:
        "The image access check failed. Retry. If it keeps failing, tell an admin.",
      code: "IMAGE_ACCESS",
      retry: true,
    };
  }

  if (access.data !== true) {
    return {
      status: "error",
      message: "Your claim is no longer live. Retry to renew it.",
      code: "CLAIM_EXPIRED",
      retry: true,
    };
  }

  const { data, error } = await db.storage
    .from(VLM_BUCKET)
    .createSignedUrl(imagePath, 60 * 60);

  if (error || !data?.signedUrl) {
    logRpcError("[vlm_create_signed_url]", {
      message: error?.message ?? "Missing signed URL",
      code: "VLM_STORAGE_URL",
    });
    return {
      status: "error",
      message:
        "The image could not be loaded from storage. Retry. If it keeps failing, tell an admin.",
      code: "IMAGE_LOAD",
      retry: true,
    };
  }

  return { status: "ok", url: data.signedUrl };
}

async function claimNextWorkspace(db: Db): Promise<VlmWorkspace> {
  const status = await workStatus(db);
  if (status.paused && status.reason) return pausedWorkspace(status);

  const { data, error } = await db.rpc("claim_next_vlm");
  if (error) {
    const reason = pauseReasonFrom(error.message);
    if (reason) {
      const paused = { ...status, paused: true, reason };
      return pausedWorkspace(paused);
    }

    logRpcError("[claim_next_vlm]", error);
    const mapped = vlmRpcError(error.message, error.code);
    return errorWorkspace(mapped.message);
  }

  const row = firstRow(data);
  if (!row) {
    return {
      claim: { status: "empty", skipped: await skippedItemCount(db) },
      submittedThisHour: status.recent,
      hourlyLimit: status.limit,
    };
  }

  const item = parseVlmClaimRow(row);
  if (!item) {
    logRpcError("[claim_next_vlm]", {
      message: "Unexpected claim payload",
      code: "VLM_PARSE",
    });
    return errorWorkspace(
      "The sample could not be read. Retry. If it keeps failing, tell an admin.",
    );
  }

  const image = await signImage(db, item.imagePath);

  return {
    claim: {
      status: "claimed",
      item,
      imageUrl: image.status === "ok" ? image.url : null,
      imageError: image.status === "ok" ? null : image.message,
    },
    submittedThisHour: status.recent,
    hourlyLimit: status.limit,
  };
}

/**
 * Skip and Flag must move the queue. If the database ever hands back the same
 * sample, release it and ask once more, then report an error instead of
 * leaving the contributor on the same card.
 */
async function claimNextDifferent(
  db: Db,
  previousItemId: string,
): Promise<VlmQueueResult> {
  let workspace = await claimNextWorkspace(db);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (
      workspace.claim.status !== "claimed" ||
      workspace.claim.item.id !== previousItemId
    ) {
      return { status: "ok", workspace };
    }

    const released = await db.rpc("release_vlm_claim", {
      p_item_id: previousItemId,
    });
    if (released.error) {
      logRpcError("[release_vlm_claim]", released.error);
      return {
        status: "error",
        message:
          "The queue did not advance. Retry. If it keeps failing, tell an admin.",
        code: "QUEUE_SAME_ITEM",
        retry: true,
      };
    }

    workspace = await claimNextWorkspace(db);
  }

  if (
    workspace.claim.status === "claimed" &&
    workspace.claim.item.id === previousItemId
  ) {
    return {
      status: "error",
      message:
        "The queue did not advance. Retry. If it keeps failing, tell an admin.",
      code: "QUEUE_SAME_ITEM",
      retry: true,
    };
  }

  return { status: "ok", workspace };
}

export async function claimVlmItem(): Promise<VlmWorkspace> {
  try {
    await requireUserId();
    const db = await createClient();
    return await claimNextWorkspace(db);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return errorWorkspace(
      "The next sample could not be loaded. Retry in a moment.",
    );
  }
}

const roleSchema = z.enum(["user", "assistant"]);

const englishSchema = z.object({
  turns: z
    .array(
      z.object({
        role: roleSchema,
        content: z.string().min(1).max(4000),
      }),
    )
    .min(1)
    .max(60),
});

const draftTurnSchema = z.object({
  role: roleSchema,
  parts: z.array(z.string().max(4000)).max(120),
});

const draftSchema = z.object({
  turns: z.array(draftTurnSchema).max(60),
  machineDrafts: z.array(z.string().max(4000).nullable()).max(60),
});

const submitSchema = z.object({
  itemId: z.string().uuid(),
  english: englishSchema,
  draft: draftSchema,
  acknowledgeWarnings: z.boolean().default(false),
});

function payloadError(): VlmActionError {
  return {
    message:
      "The draft payload could not be read. Reload the sample and try again.",
    code: "BAD_PAYLOAD",
    retry: true,
  };
}

export async function submitVlmTranslation(input: {
  itemId: string;
  english: VlmEnglish;
  draft: VlmDraft;
  acknowledgeWarnings: boolean;
}): Promise<VlmSubmitResult> {
  try {
    await requireUserId();
    const parsed = submitSchema.safeParse(input);
    if (!parsed.success) {
      return { status: "error", ...payloadError() };
    }

    const validation = validateVlmDraft(
      parsed.data.english,
      parsed.data.draft as VlmDraft,
    );
    if (!validation.success) {
      return {
        status: "invalid",
        errors: validation.errors,
        warnings: validation.warnings,
      };
    }

    if (validation.warnings.length > 0 && !parsed.data.acknowledgeWarnings) {
      return { status: "warnings", warnings: validation.warnings };
    }

    const built = buildVlmSubmission(
      parsed.data.english,
      parsed.data.draft as VlmDraft,
    );
    if (!built.ok) {
      if (built.code === "draft_unchanged") {
        return {
          status: "error",
          message: built.message,
          code: "DRAFT_UNCHANGED",
          retry: false,
        };
      }

      const errors: VlmPartErrors = { form: built.message, parts: {} };
      return {
        status: "invalid",
        errors,
        warnings: validation.warnings,
      };
    }

    const db = await createClient();
    const { error } = await db.rpc("submit_vlm_translation", {
      p_item_id: parsed.data.itemId,
      p_turns: built.turns,
    });

    if (error) {
      const reason = pauseReasonFrom(error.message);
      if (reason) {
        logRpcError("[submit_vlm_translation]", error);
        return {
          status: "error",
          message: vlmPauseMessage(reason),
          code: reason === "rate" ? "RATE_LIMIT" : `VLM_PAUSE_${reason.toUpperCase()}`,
          retry: true,
        };
      }

      if (
        error.message.includes("CLAIM_EXPIRED") ||
        error.message.includes("ALREADY_SUBMITTED") ||
        error.message.includes("VLM_COMPLETED")
      ) {
        logRpcError("[submit_vlm_translation]", error);
        return {
          status: "expired",
          workspace: await claimNextWorkspace(db),
        };
      }

      logRpcError("[submit_vlm_translation]", error);
      const mapped = vlmRpcError(error.message, error.code);
      return { status: "error", ...mapped };
    }

    revalidatePath("/vlm");
    return { status: "submitted", workspace: await claimNextWorkspace(db) };
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return {
      status: "error",
      message: "The submission failed. Retry. Your text stays on this screen.",
      code: "SUBMIT_FAILED",
      retry: true,
    };
  }
}

const itemIdSchema = z.string().uuid();
const noteSchema = z.string().trim().min(3).max(1000);

export async function skipVlmItem(itemId: string): Promise<VlmQueueResult> {
  try {
    await requireUserId();
    const parsed = itemIdSchema.safeParse(itemId);
    if (!parsed.success) {
      return {
        status: "error",
        message: "The sample id could not be read. Reload the page and try again.",
        code: "BAD_ITEM",
        retry: true,
      };
    }

    const db = await createClient();
    const { error } = await db.rpc("skip_vlm_item", {
      p_item_id: parsed.data,
    });
    if (error) {
      logRpcError("[skip_vlm_item]", error);
      const mapped = vlmRpcError(error.message, error.code);
      return { status: "error", ...mapped };
    }

    revalidatePath("/vlm");
    return await claimNextDifferent(db, parsed.data);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return {
      status: "error",
      message:
        "The sample could not be skipped. Retry. Your place in the queue is unchanged.",
      code: "SKIP_FAILED",
      retry: true,
    };
  }
}

export async function flagVlmItem(input: {
  itemId: string;
  note: string;
}): Promise<VlmQueueResult> {
  try {
    await requireUserId();
    const item = itemIdSchema.safeParse(input.itemId);
    const note = noteSchema.safeParse(input.note);
    if (!item.success || !note.success) {
      return {
        status: "error",
        message: "Add a short note about the image, then try again.",
        code: "INVALID_NOTE",
        retry: true,
      };
    }

    const db = await createClient();
    const { error } = await db.rpc("report_vlm_issue", {
      p_item_id: item.data,
      p_note: note.data,
    });
    if (error) {
      logRpcError("[report_vlm_issue]", error);
      const mapped = vlmRpcError(error.message, error.code);
      return { status: "error", ...mapped };
    }

    revalidatePath("/vlm");
    return await claimNextDifferent(db, item.data);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return {
      status: "error",
      message:
        "The image could not be flagged. Retry. If it keeps failing, tell an admin.",
      code: "FLAG_FAILED",
      retry: true,
    };
  }
}

export async function restartVlmQueue(): Promise<VlmWorkspace> {
  try {
    await requireUserId();
    const db = await createClient();
    const { error } = await db.rpc("clear_vlm_skips");
    if (error) {
      logRpcError("[clear_vlm_skips]", error);
      return errorWorkspace(
        "The skipped samples could not be restored. Retry in a moment.",
      );
    }

    revalidatePath("/vlm");
    return await claimNextWorkspace(db);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return errorWorkspace(
      "The skipped samples could not be restored. Retry in a moment.",
    );
  }
}

const renewSchema = z.object({
  itemId: z.string().uuid(),
  imagePath: z.string().min(1).max(200),
});

export async function renewVlmImage(input: {
  itemId: string;
  imagePath: string;
}): Promise<VlmImageResult> {
  try {
    await requireUserId();
    const parsed = renewSchema.safeParse(input);
    if (!parsed.success || !isValidStoragePath(parsed.data.imagePath)) {
      return {
        status: "error",
        message: "The image reference could not be read. Reload the page.",
        code: "BAD_IMAGE_PATH",
        retry: true,
      };
    }

    const db = await createClient();
    const renewed = await db.rpc("renew_vlm_claim", {
      p_item_id: parsed.data.itemId,
    });
    if (renewed.error) {
      logRpcError("[renew_vlm_claim]", renewed.error);
      const mapped = vlmRpcError(renewed.error.message, renewed.error.code);
      return { status: "error", ...mapped };
    }

    return await signImage(db, parsed.data.imagePath);
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return {
      status: "error",
      message:
        "The image could not be reloaded. Retry. If it keeps failing, load the next sample.",
      code: "IMAGE_RETRY_FAILED",
      retry: true,
    };
  }
}
