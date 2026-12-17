import { Clipboard } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  CLIPBOARD_IMAGE_MIME_TYPES,
  MAX_CLIPBOARD_TEXT_BYTES,
  makePastedImageFilename,
} from "@/lib/clipboardMessage";

interface ClipboardSendButtonProps {
  /** True when at least one peer has an open data channel. */
  canSend: boolean;
  /** Called when the clipboard holds text (routed to the preview floater). */
  onClipboardText: (text: string) => void;
  /** Called with every image file found in the clipboard (file-send flow). */
  onClipboardImages: (images: File[]) => void;
  /** Visual variant: pill is prominent, inline is subdued, icon fits header. */
  variant?: "pill" | "inline" | "icon";
  className?: string;
}

/**
 * Button entry point for the cross-device clipboard flow.
 *
 * Click reads the user's clipboard via navigator.clipboard.readText() — the
 * click itself is the user gesture the browser requires. On the first use the
 * browser shows a one-time permission prompt; after that it's silent.
 *
 * Mirrors the paste-to-send flow: hands the text up to App.tsx which opens
 * the same ClipboardPastePreview floater.
 */
export function ClipboardSendButton({
  canSend,
  onClipboardText,
  onClipboardImages,
  variant = "inline",
  className,
}: ClipboardSendButtonProps) {
  const handleClick = async () => {
    if (!canSend) {
      toast.info("Connect a device first", { icon: "📱", duration: 2_000 });
      return;
    }

    // Prefer the richer clipboard.read() (handles images + text). Fall back to
    // readText() for browsers that lack the newer API (older Firefox, some
    // iOS WebView embedders).
    const hasRichRead = typeof navigator.clipboard?.read === "function";
    const hasTextRead = typeof navigator.clipboard?.readText === "function";

    if (!hasRichRead && !hasTextRead) {
      toast.error("Clipboard not supported", {
        description: "Try Cmd/Ctrl+V to paste instead",
        duration: 4_000,
      });
      return;
    }

    try {
      if (hasRichRead) {
        const items = await navigator.clipboard.read();

        // Collect every image across items — some browsers surface multiple
        // selected images as separate ClipboardItems in one read() call.
        const imageFiles: File[] = [];
        for (const item of items) {
          const imageType = item.types.find((t) =>
            CLIPBOARD_IMAGE_MIME_TYPES.includes(t),
          );
          if (!imageType) continue;
          const blob = await item.getType(imageType);
          imageFiles.push(
            new File([blob], makePastedImageFilename(imageType), {
              type: imageType,
              lastModified: Date.now(),
            }),
          );
        }
        if (imageFiles.length > 0) {
          onClipboardImages(imageFiles);
          return;
        }

        // No images → look for text in any item.
        for (const item of items) {
          if (!item.types.includes("text/plain")) continue;
          const blob = await item.getType("text/plain");
          const text = await blob.text();
          if (!text) continue;
          if (new Blob([text]).size > MAX_CLIPBOARD_TEXT_BYTES) {
            toast.error("Clipboard too large", {
              description: "Send it as a file instead",
              icon: "⚠️",
              duration: 3_000,
            });
            return;
          }
          onClipboardText(text);
          return;
        }

        toast.info("Nothing to send", {
          description: "Clipboard has no text or image",
          icon: "📋",
          duration: 2_500,
        });
        return;
      }

      // Fallback path: text only via readText()
      const text = await navigator.clipboard.readText();
      if (!text) {
        toast.info("Clipboard is empty", { icon: "📋", duration: 2_000 });
        return;
      }
      if (new Blob([text]).size > MAX_CLIPBOARD_TEXT_BYTES) {
        toast.error("Clipboard too large", {
          description: "Send it as a file instead",
          icon: "⚠️",
          duration: 3_000,
        });
        return;
      }
      onClipboardText(text);
    } catch (error) {
      console.warn("Clipboard read failed:", error);
      toast.error("Couldn't read clipboard", {
        description: "Allow clipboard access, or try Cmd/Ctrl+V",
        duration: 4_000,
      });
    }
  };

  if (variant === "icon") {
    return (
      <button
        onClick={handleClick}
        disabled={!canSend}
        aria-label="Send clipboard to peer"
        title="Send clipboard"
        className={cn(
          "h-8 w-8 flex items-center justify-center rounded-md",
          "text-muted-foreground hover:text-foreground hover:bg-accent",
          "transition-colors duration-150",
          "disabled:opacity-40 disabled:pointer-events-none",
          className,
        )}
      >
        <Clipboard className="h-4 w-4" />
      </button>
    );
  }

  if (variant === "pill") {
    return (
      <button
        onClick={handleClick}
        disabled={!canSend}
        className={cn(
          "flex items-center gap-2 px-3.5 py-2 rounded-full",
          "bg-primary/10 hover:bg-primary/20 border border-primary/30",
          "text-primary text-xs font-semibold",
          "transition-all duration-150 active:scale-95",
          "disabled:opacity-40 disabled:pointer-events-none",
          "shadow-sm",
          className,
        )}
      >
        <Clipboard className="h-3.5 w-3.5" />
        <span>Send clipboard</span>
      </button>
    );
  }

  return (
    <button
      onClick={handleClick}
      disabled={!canSend}
      className={cn(
        "flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl",
        "border border-border/40 bg-background/60 hover:bg-background/90",
        "text-sm font-medium text-foreground",
        "transition-all duration-150 active:scale-[0.98]",
        "disabled:opacity-40 disabled:pointer-events-none",
        className,
      )}
    >
      <Clipboard className="h-4 w-4" />
      <span>Send clipboard</span>
    </button>
  );
}
