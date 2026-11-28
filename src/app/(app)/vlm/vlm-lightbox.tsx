"use client";
 
import {
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
  X,
} from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { Button, buttonClasses } from "@/components/ui/button";
 
/**
 * Full-screen image review. The zoom control is the remembered size, and the
 * dialog restores focus to the image button when it closes.
 */
export function VlmLightbox({
  open,
  src,
  alt,
  zoom,
  onZoomChange,
  onClose,
}: {
  open: boolean;
  src: string | null;
  alt: string;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
 
  useEffect(() => {
    if (!open) return;
 
    previousFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
 
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
 
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocus.current?.focus();
    };
  }, [open, onClose]);
 
  if (!open || !src) return null;
 
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
      className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/15 px-4 py-3">
        <p className="text-body-sm text-white/80">
          Zoom {Math.round(zoom * 100)} percent
        </p>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            aria-label="Zoom out"
            onClick={() => onZoomChange(Math.max(1, zoom - 0.25))}
            disabled={zoom <= 1}
          >
            <MagnifyingGlassMinus aria-hidden="true" className="size-4" />
          </Button>
          <input
            type="range"
            min="1"
            max="3"
            step="0.25"
            value={zoom}
            aria-label="Image zoom"
            onChange={(event) => onZoomChange(Number(event.target.value))}
            className="w-32 accent-[var(--color-accent)] sm:w-48"
          />
          <Button
            type="button"
            variant="secondary"
            aria-label="Zoom in"
            onClick={() => onZoomChange(Math.min(3, zoom + 0.25))}
            disabled={zoom >= 3}
          >
            <MagnifyingGlassPlus aria-hidden="true" className="size-4" />
          </Button>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className={buttonClasses({ variant: "secondary" })}
          >
            <X aria-hidden="true" className="size-4" />
            Close
          </button>
        </div>
      </div>
 
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div style={{ width: `${zoom * 100}%` }} className="mx-auto min-w-full">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={alt}
            className="mx-auto block h-auto w-full object-contain"
          />
        </div>
      </div>
    </div>
  );
}
