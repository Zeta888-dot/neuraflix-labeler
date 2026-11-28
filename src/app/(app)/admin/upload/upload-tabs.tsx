"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import type {
  ImportSource,
  UploadStatus,
} from "@/lib/admin/upload/types";
import type { VlmAdminStatus, VlmBatch } from "@/lib/vlm/admin";
import { UploadWorkspace } from "./upload-client";
import { VlmUploadPanel } from "./vlm-upload-panel";

type Tab = "text" | "vlm";

/**
 * Two independent admin imports share this page. The text workspace keeps its
 * existing state and actions; the VLM panel is mounted next to it, not inside
 * it, so neither flow can reset the other.
 */
export function AdminUploadTabs({
  initialStatus,
  initialSources,
  initialVlmStatus,
  initialVlmBatches,
  userId,
}: {
  initialStatus: UploadStatus | null;
  initialSources: ImportSource[];
  initialVlmStatus: VlmAdminStatus | null;
  initialVlmBatches: VlmBatch[];
  userId: string;
}) {
  const [tab, setTab] = useState<Tab>("text");

  return (
    <div className="space-y-5">
      <div
        role="tablist"
        aria-label="Import type"
        className="flex flex-wrap gap-1 rounded-full bg-surface-2/70 p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === "text"}
          onClick={() => setTab("text")}
          className={
            tab === "text"
              ? "rounded-full bg-surface px-4 py-2 text-body-sm font-semibold text-ink shadow-elev-1"
              : "rounded-full px-4 py-2 text-body-sm text-body hover:text-ink"
          }
        >
          Text imports
          <Badge className="ml-2 align-middle" tone="neutral">
            {initialSources.length}
          </Badge>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "vlm"}
          onClick={() => setTab("vlm")}
          className={
            tab === "vlm"
              ? "rounded-full bg-surface px-4 py-2 text-body-sm font-semibold text-ink shadow-elev-1"
              : "rounded-full px-4 py-2 text-body-sm text-body hover:text-ink"
          }
        >
          VLM images
          <Badge className="ml-2 align-middle" tone="neutral">
            {initialVlmBatches.length}
          </Badge>
        </button>
      </div>

      <div hidden={tab !== "text"}>
        <UploadWorkspace
          initialStatus={initialStatus}
          initialSources={initialSources}
        />
      </div>
      <div hidden={tab !== "vlm"}>
        <VlmUploadPanel
          initialStatus={initialVlmStatus}
          initialBatches={initialVlmBatches}
          userId={userId}
        />
      </div>
    </div>
  );
}
