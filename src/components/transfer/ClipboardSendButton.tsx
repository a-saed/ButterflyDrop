import { Clipboard } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { MAX_CLIPBOARD_TEXT_BYTES } from "@/lib/clipboardMessage";

interface ClipboardSendButtonProps {
  /** True when at least one peer has an open data channel. */
  canSend: boolean;
  /** Called with the clipboard text when the user clicks and permission is granted. */
  onClipboardRead: (text: string) => void;
  /** Visual variant: pill is prominent, inline is subdued. */
  variant?: "pill" | "inline";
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
  onClipboardRead,
  variant = "inline",
  className,
}: ClipboardSendButtonProps) {
  const handleClick = async () => {
    if (!canSend) {
      toast.info("Connect a device first", { icon: "📱", duration: 2_000 });
      return;
    }

    if (!navigator.clipboard?.readText) {
      toast.error("Clipboard not supported", {
        description: "Try Cmd/Ctrl+V to paste instead",
        duration: 4_000,
      });
      return;
    }

    try {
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
      onClipboardRead(text);
    } catch (error) {
      // User denied permission, or browser blocked read
      console.warn("Clipboard read failed:", error);
      toast.error("Couldn't read clipboard", {
        description: "Allow clipboard access, or try Cmd/Ctrl+V",
        duration: 4_000,
      });
    }
  };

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
