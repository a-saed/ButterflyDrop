import { useEffect, useMemo, useState, useRef } from "react";
import { createPortal } from "react-dom";
import { X, Play, Pause, Download, Maximize2 } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  isPreviewableAudio,
  isPreviewableImage,
  isPreviewablePdf,
  isPreviewableText,
  isPreviewableVideo,
} from "@/lib/filePreview";
import type { ReceivedFile } from "@/hooks/useFileTransfer";

/**
 * Build a Blob URL from a received file's chunks. The URL is created lazily
 * via useMemo (one-shot per deps change) and revoked on the next deps change
 * or unmount — no setState-in-effect, no stale references.
 */
function useBlobUrl(file: ReceivedFile, enabled: boolean): string | null {
  const url = useMemo(() => {
    if (!enabled || !file.isComplete || !file.chunks?.length) return null;
    const blob = new Blob(file.chunks, { type: file.metadata.type });
    return URL.createObjectURL(blob);
  }, [enabled, file.isComplete, file.chunks, file.metadata.type]);

  // Revoke on the next render pass when url changes, and on unmount.
  useEffect(() => {
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [url]);

  return url;
}

interface InlinePreviewProps {
  file: ReceivedFile;
  onExpand: () => void;
}

/**
 * Inline preview — small thumbnail for images, inline audio player, or a
 * stub for other types. Lives in the file list row.
 */
export function InlinePreview({ file, onExpand }: InlinePreviewProps) {
  const url = useBlobUrl(file, true);
  const type = file.metadata.type;

  if (!file.isComplete || !url) return null;

  if (isPreviewableImage(type)) {
    return (
      <button
        onClick={onExpand}
        aria-label={`Preview ${file.metadata.name}`}
        className={cn(
          "relative shrink-0 h-14 w-14 rounded-lg overflow-hidden",
          "border border-border/40 bg-muted/40",
          "hover:ring-2 hover:ring-primary/40 transition-all",
          "group",
        )}
      >
        <img
          src={url}
          alt={file.metadata.name}
          className="h-full w-full object-cover"
          loading="lazy"
        />
        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/30 transition-colors flex items-center justify-center">
          <Maximize2 className="h-4 w-4 text-white opacity-0 group-hover:opacity-100 transition-opacity" />
        </div>
      </button>
    );
  }

  if (isPreviewableAudio(type)) {
    return <InlineAudio url={url} />;
  }

  // Video + PDF + text use the expanded overlay (too tall to render inline).
  if (
    isPreviewableVideo(type) ||
    isPreviewablePdf(type) ||
    isPreviewableText(type)
  ) {
    return (
      <button
        onClick={onExpand}
        aria-label={`Preview ${file.metadata.name}`}
        className={cn(
          "shrink-0 h-14 w-14 rounded-lg",
          "border border-border/40 bg-muted/40",
          "hover:bg-muted transition-colors flex items-center justify-center",
        )}
      >
        {isPreviewableVideo(type) ? (
          <Play className="h-5 w-5 text-foreground/80" />
        ) : (
          <Maximize2 className="h-4 w-4 text-foreground/80" />
        )}
      </button>
    );
  }

  return null;
}

function InlineAudio({ url }: { url: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onEnd = () => setPlaying(false);
    el.addEventListener("ended", onEnd);
    el.addEventListener("pause", onEnd);
    return () => {
      el.removeEventListener("ended", onEnd);
      el.removeEventListener("pause", onEnd);
    };
  }, []);

  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      el.play().then(() => setPlaying(true)).catch(() => {});
    } else {
      el.pause();
      setPlaying(false);
    }
  };

  return (
    <button
      onClick={toggle}
      aria-label={playing ? "Pause audio" : "Play audio"}
      className={cn(
        "shrink-0 h-14 w-14 rounded-lg flex items-center justify-center",
        "bg-primary/10 border border-primary/30 text-primary",
        "hover:bg-primary/20 transition-colors",
      )}
    >
      {playing ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
      <audio ref={audioRef} src={url} preload="metadata" />
    </button>
  );
}

interface FullPreviewProps {
  file: ReceivedFile;
  onClose: () => void;
  onDownload: () => void;
  formatBytes: (n: number) => string;
}

/**
 * Full-screen overlay preview — images, videos, PDFs, text. Opens on
 * thumbnail click from the file list.
 */
export function FullPreview({
  file,
  onClose,
  onDownload,
  formatBytes,
}: FullPreviewProps) {
  const url = useBlobUrl(file, true);
  const [textContent, setTextContent] = useState<string | null>(null);
  const type = file.metadata.type;

  // For text files, read the blob as string so we can render with <pre>.
  useEffect(() => {
    if (!url || !isPreviewableText(type)) return;
    const blob = new Blob(file.chunks, { type });
    blob
      .text()
      .then((t) => {
        // Cap at 100 KiB for safety — larger text files could lock the UI.
        setTextContent(t.length > 100_000 ? t.slice(0, 100_000) + "\n…" : t);
      })
      .catch(() => setTextContent(null));
  }, [url, type, file.chunks]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!url) return null;

  // Portal to document.body so the modal escapes any ancestor with a
  // backdrop-filter / transform / filter (any of which would trap
  // position:fixed inside their stacking context — e.g. the Received Files
  // panel's backdrop-blur card). Rendered app-wide, covers the whole viewport.
  return createPortal(
    <div
      className={cn(
        "fixed inset-0 z-[60] flex items-center justify-center",
        "bg-black/50 backdrop-blur-sm",
        "animate-in fade-in-0 duration-150",
        "p-4 sm:p-8",
      )}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview of ${file.metadata.name}`}
    >
      <div
        className={cn(
          "relative flex flex-col overflow-hidden",
          "bg-background border border-border/50 shadow-2xl",
          "rounded-2xl",
          "w-full max-w-3xl",
          "max-h-[85vh] sm:max-h-[90vh]",
          "animate-in zoom-in-95 duration-150",
        )}
        onClick={(e) => e.stopPropagation()}
        style={{
          // Leave room for the iOS notch / status bar on mobile fullscreen.
          marginTop: "max(0px, env(safe-area-inset-top, 0px))",
        }}
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b border-border/40">
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{file.metadata.name}</p>
            <p className="text-xs text-muted-foreground">
              {formatBytes(file.metadata.size)}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={onDownload}
              aria-label="Download"
              title="Download"
              className="h-9 w-9 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              <Download className="h-4 w-4" />
            </button>
            <button
              onClick={onClose}
              aria-label="Close preview"
              className="h-9 w-9 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body — padded so the modal frame stays visible around content
            and nothing bleeds to the dialog edge. */}
        <div className="flex-1 min-h-0 flex items-center justify-center overflow-auto bg-muted/30 p-4">
          {isPreviewableImage(type) && (
            <img
              src={url}
              alt={file.metadata.name}
              className="max-w-full max-h-full object-contain rounded-lg"
            />
          )}
          {isPreviewableVideo(type) && (
            <video
              src={url}
              controls
              autoPlay
              playsInline
              className="max-w-full max-h-full rounded-lg bg-black"
            />
          )}
          {isPreviewableAudio(type) && (
            <div className="p-6 w-full flex items-center justify-center">
              <audio
                src={url}
                controls
                autoPlay
                className="w-full max-w-md"
              />
            </div>
          )}
          {isPreviewablePdf(type) && (
            <iframe
              src={url}
              title={file.metadata.name}
              className="w-full h-full min-h-[60vh] bg-white border-0"
            />
          )}
          {isPreviewableText(type) && (
            <pre
              className={cn(
                "w-full h-full max-h-full overflow-auto",
                "bg-background text-foreground text-xs p-4",
                "font-mono whitespace-pre-wrap break-words",
              )}
            >
              {textContent ?? "Loading…"}
            </pre>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
