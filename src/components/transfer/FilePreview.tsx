import { useEffect, useMemo, useState, useRef } from "react";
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

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/85 backdrop-blur-sm flex flex-col animate-in fade-in-0 duration-150"
      onClick={onClose}
    >
      {/* Header */}
      <div
        className="shrink-0 flex items-center justify-between gap-3 px-4 py-3"
        style={{
          paddingTop: "max(0.75rem, env(safe-area-inset-top, 0px))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0 text-white/90">
          <p className="text-sm font-medium truncate">{file.metadata.name}</p>
          <p className="text-xs text-white/60">
            {formatBytes(file.metadata.size)}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={onDownload}
            aria-label="Download"
            className="h-9 w-9 flex items-center justify-center rounded-md text-white/90 hover:bg-white/10 transition-colors"
          >
            <Download className="h-5 w-5" />
          </button>
          <button
            onClick={onClose}
            aria-label="Close preview"
            className="h-9 w-9 flex items-center justify-center rounded-md text-white/90 hover:bg-white/10 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div
        className="flex-1 min-h-0 flex items-center justify-center p-4 overflow-auto"
        onClick={(e) => e.stopPropagation()}
      >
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
            className="max-w-full max-h-full rounded-lg bg-black"
          />
        )}
        {isPreviewableAudio(type) && (
          <audio src={url} controls autoPlay className="w-full max-w-md" />
        )}
        {isPreviewablePdf(type) && (
          <iframe
            src={url}
            title={file.metadata.name}
            className="w-full h-full bg-white rounded-lg"
          />
        )}
        {isPreviewableText(type) && (
          <pre
            className={cn(
              "max-w-full max-h-full overflow-auto rounded-lg",
              "bg-background/95 text-foreground text-xs p-4",
              "font-mono whitespace-pre-wrap break-words",
            )}
          >
            {textContent ?? "Loading…"}
          </pre>
        )}
      </div>
    </div>
  );
}
