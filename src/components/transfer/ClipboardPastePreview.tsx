import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Clipboard, Send, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { previewClipboardText } from "@/lib/clipboardMessage";
import type { PeerInfo } from "@/types/webrtc";

interface ClipboardPastePreviewProps {
  /** The full clipboard text that will be sent (not the truncated preview). */
  content: string;
  /** Candidate peers we can send to. Must be at least one. */
  peers: PeerInfo[];
  /**
   * Suggested peer to pre-select (last-used clipboard target, or the peer
   * selected in the main UI). If undefined, the first peer is chosen.
   */
  defaultPeerId?: string;
  onSend: (peerId: string) => void;
  onCancel: () => void;
}

/**
 * Floating preview shown when the user pastes clipboard content into the app.
 *
 * - Shows a truncated preview of the clipboard (so user can verify)
 * - If 1 peer: single Send button
 * - If 2+ peers: dropdown picker, defaulting to the last-used/selected peer
 * - Enter sends, Esc cancels
 * - Auto-focuses the Send button so keyboard-only flow works
 */
export function ClipboardPastePreview({
  content,
  peers,
  defaultPeerId,
  onSend,
  onCancel,
}: ClipboardPastePreviewProps) {
  const [targetPeerId, setTargetPeerId] = useState<string>(
    defaultPeerId && peers.some((p) => p.id === defaultPeerId)
      ? defaultPeerId
      : peers[0]?.id,
  );
  const sendButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    sendButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      } else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (targetPeerId) onSend(targetPeerId);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [targetPeerId, onSend, onCancel]);

  const targetPeer = peers.find((p) => p.id === targetPeerId);
  const preview = previewClipboardText(content, 120);
  const byteCount = new Blob([content]).size;
  const sizeLabel =
    byteCount < 1024
      ? `${byteCount} B`
      : byteCount < 1024 * 1024
        ? `${(byteCount / 1024).toFixed(1)} KB`
        : `${(byteCount / 1024 / 1024).toFixed(2)} MB`;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/60 backdrop-blur-sm animate-in fade-in duration-150"
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-labelledby="clipboard-preview-title"
    >
      <div
        className={cn(
          "w-full max-w-md bg-card border border-border/50 rounded-2xl shadow-2xl",
          "animate-in zoom-in-95 duration-150",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-4 sm:p-5">
          <div className="flex items-start gap-3 mb-3">
            <div className="shrink-0 h-10 w-10 rounded-xl bg-primary/10 flex items-center justify-center">
              <Clipboard className="h-5 w-5 text-primary" />
            </div>
            <div className="flex-1 min-w-0">
              <h2
                id="clipboard-preview-title"
                className="text-sm font-semibold text-foreground"
              >
                Send clipboard
              </h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {sizeLabel} · text
              </p>
            </div>
            <button
              onClick={onCancel}
              className="shrink-0 text-muted-foreground hover:text-foreground transition-colors"
              aria-label="Cancel"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="bg-muted/50 rounded-lg p-3 mb-4 max-h-32 overflow-y-auto">
            <p className="text-sm text-foreground font-mono break-words whitespace-pre-wrap">
              {preview}
            </p>
          </div>

          {peers.length > 1 && (
            <div className="mb-3">
              <label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                Send to
              </label>
              <select
                value={targetPeerId}
                onChange={(e) => setTargetPeerId(e.target.value)}
                className="w-full bg-background border border-border/50 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40"
              >
                {peers.map((peer) => (
                  <option key={peer.id} value={peer.id}>
                    {peer.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={onCancel}
              className="flex-1"
            >
              Cancel
            </Button>
            <Button
              ref={sendButtonRef}
              size="sm"
              onClick={() => targetPeerId && onSend(targetPeerId)}
              disabled={!targetPeerId}
              className="flex-1 gap-1.5"
            >
              <Send className="h-3.5 w-3.5" />
              Send
              {peers.length === 1 && targetPeer && (
                <span className="opacity-70">to {targetPeer.name}</span>
              )}
            </Button>
          </div>

          <p className="text-[10px] text-muted-foreground text-center mt-3">
            Press <kbd className="px-1.5 py-0.5 rounded bg-muted">Enter</kbd> to
            send · <kbd className="px-1.5 py-0.5 rounded bg-muted">Esc</kbd> to
            cancel
          </p>
        </div>
      </div>
    </div>
  );
}
