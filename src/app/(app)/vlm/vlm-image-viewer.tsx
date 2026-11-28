"use client";
 
import {
  ArrowClockwise,
  ArrowsOut,
  ImageSquare,
  WarningCircle,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
 
/**
 * The image is the top of the VLM card. Clicking opens the lightbox; a failed
 * load is a visible retry state, never a broken image icon.
 */
export function VlmImageViewer({
  src,
  alt,
  width,
  height,
  kind,
  loading,
  error,
  retrying,
  onRetry,
  onOpen,
}: {
  src: string | null;
  alt: string;
  width: number;
  height: number;
  kind: "qa" | "caption";
  loading: boolean;
  error: string | null;
  retrying: boolean;
  onRetry: () => void;
  onOpen: () => void;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const failed = failedSrc !== null && failedSrc === src;

  const showError = Boolean(error) || failed;
 
  if (loading && !src) {
    return (
      <div
        aria-hidden="true"
        className="h-[clamp(14rem,42vh,26rem)] w-full animate-pulse rounded-lg bg-surface-2"
      />
    );
  }
 
  if (showError || !src) {
    return (
      <div
        role="alert"
        className="rounded-lg bg-surface-2 px-4 py-8 text-center shadow-elev-1"
      >
        <WarningCircle
          aria-hidden="true"
          className="mx-auto size-6 text-error"
        />
        <p className="mx-auto mt-2 max-w-[55ch] text-body-sm text-body">
          {error ??
            "The image could not be loaded. Retry. If it keeps failing, tell an admin."}
        </p>
        <Button
          type="button"
          variant="secondary"
          className="mt-4"
          onClick={() => {
            setFailedSrc(null);
            onRetry();
          }}
          disabled={retrying}
        >
          <ArrowClockwise aria-hidden="true" className="size-4" />
          {retrying ? "Retrying..." : "Retry image"}
        </Button>
      </div>
    );
  }
 
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={onOpen}
        className="group relative block w-full overflow-hidden rounded-lg bg-surface-2 shadow-elev-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        aria-label="Open the image larger"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          width={width}
          height={height}
          loading="eager"
          decoding="async"
          onError={() => setFailedSrc(src)}
          className="mx-auto max-h-[clamp(14rem,52vh,34rem)] w-auto max-w-full object-contain"
        />
        <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2.5 py-1 text-caption text-white shadow-elev-1">
          <ArrowsOut aria-hidden="true" className="size-3.5" />
          Enlarge
        </span>
      </button>
 
      <p className="flex flex-wrap items-center gap-2 text-caption text-mute">
        <ImageSquare aria-hidden="true" className="size-4" />
        {kind === "caption" ? "Caption sample" : "Question and answer sample"}
        <span aria-hidden="true">.</span>
        {width} by {height}
        <span aria-hidden="true">.</span>
        Click the image to enlarge and zoom.
      </p>
    </div>
  );
}
