import { useEffect, useRef, useState } from "react";
import { X, Send as SendIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { MAX_CHAT_MESSAGE_BYTES, type ChatLogEntry } from "@/lib/chatMessage";

/**
 * Track the visual viewport height so the mobile panel can shrink when the
 * on-screen keyboard appears instead of having the composer slide off-screen.
 * On desktop VisualViewport is stable, so this just returns window.innerHeight.
 */
function useVisualViewportHeight(): number {
  const [height, setHeight] = useState(() =>
    typeof window === "undefined" ? 0 : window.innerHeight,
  );
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) {
      // No VisualViewport API — track innerHeight as a fallback.
      const onResize = () => setHeight(window.innerHeight);
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }
    const update = () => setHeight(vv.height);
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return height;
}

interface ChatPanelProps {
  /** Entire chat log for this session. Caller owns ordering + storage. */
  log: ChatLogEntry[];
  /** True while any peer has an open data channel (gate on Send). */
  canSend: boolean;
  /** Called with trimmed text when the user presses Enter or taps Send. */
  onSend: (text: string) => void;
  onClose: () => void;
}

/**
 * Slide-in chat panel. Occupies the right edge on desktop and the full bottom
 * half on mobile. Deliberately minimal — the goal is "quickly say something
 * about the file I just sent", not a general-purpose chat app.
 *
 * Message log is ephemeral (lives in parent state only); closing the panel
 * doesn't clear it so the user can reopen to see prior messages mid-session.
 */
export function ChatPanel({ log, canSend, onSend, onClose }: ChatPanelProps) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const viewportHeight = useVisualViewportHeight();

  // Auto-scroll to the newest message whenever the log grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [log.length]);

  // Focus the input on open for keyboard-first users. Mobile keyboards stay
  // closed until tap — don't force them.
  useEffect(() => {
    if (window.matchMedia("(hover: hover)").matches) {
      inputRef.current?.focus();
    }
  }, []);

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (new Blob([trimmed]).size > MAX_CHAT_MESSAGE_BYTES) return;
    onSend(trimmed);
    setDraft("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends, Shift+Enter inserts newline — matches Slack / iMessage.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const overLimit =
    new Blob([draft]).size > MAX_CHAT_MESSAGE_BYTES;

  return (
    <>
      {/* Backdrop — tap-to-close on mobile, click-to-close on desktop */}
      <div
        className="fixed inset-0 bg-black/20 backdrop-blur-sm z-40 animate-in fade-in-0 duration-150"
        onClick={onClose}
      />

      <div
        role="dialog"
        aria-label="Chat with peers"
        className={cn(
          "fixed z-50 flex flex-col",
          "bg-background/98 backdrop-blur-xl border border-border/50 shadow-2xl",
          // Mobile: anchored to the visual viewport top so the keyboard
          // pushing the viewport up still leaves the composer visible.
          // Desktop: right-edge sidebar, unaffected by viewport changes.
          "left-0 right-0 top-0 rounded-t-2xl animate-in slide-in-from-bottom-4 duration-200",
          "sm:top-16 sm:bottom-4 sm:right-4 sm:left-auto sm:w-96 sm:!h-auto sm:rounded-2xl sm:slide-in-from-right-4",
        )}
        style={{
          // On mobile the panel height tracks the visual viewport, so when
          // the keyboard opens the whole panel (including the composer)
          // stays within the visible area. sm:!h-auto overrides this on sm+.
          height: viewportHeight ? `${viewportHeight}px` : "100dvh",
        }}
      >
        {/* Header — padded for the iOS status bar / notch on mobile */}
        <div
          className="flex items-center justify-between px-4 py-3 border-b border-border/40 shrink-0"
          style={{
            paddingTop: "max(0.75rem, env(safe-area-inset-top, 0px))",
          }}
        >
          <div className="flex items-center gap-2">
            <span className="text-lg">💬</span>
            <h2 className="text-sm font-semibold">Chat</h2>
          </div>
          <button
            onClick={onClose}
            aria-label="Close chat"
            className="h-9 w-9 sm:h-7 sm:w-7 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="h-5 w-5 sm:h-4 sm:w-4" />
          </button>
        </div>

        {/* Messages */}
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto px-3 py-3 space-y-2 min-h-0"
        >
          {log.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center gap-2 text-muted-foreground px-4">
              <span className="text-3xl opacity-60">💬</span>
              <p className="text-xs">
                Say something to every connected device.
                <br />
                Messages aren't saved — they live only in this session.
              </p>
            </div>
          ) : (
            log.map((entry) => (
              <ChatBubble key={entry.message.id} entry={entry} />
            ))
          )}
        </div>

        {/* Composer — bottom-anchored. On mobile the parent height tracks
            the visual viewport so this stays visible above the keyboard;
            safe-area padding keeps it clear of the home-indicator / iOS bar. */}
        <div
          className="shrink-0 border-t border-border/40 p-2.5"
          style={{
            paddingBottom: "max(0.625rem, env(safe-area-inset-bottom, 0px))",
          }}
        >
          {overLimit && (
            <p className="text-[11px] text-destructive mb-1.5 px-1">
              Message too long — send as a file instead
            </p>
          )}
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                canSend ? "Type a message…" : "Waiting for a peer…"
              }
              disabled={!canSend}
              rows={1}
              // CRITICAL: 16px font-size prevents iOS Safari's auto-zoom on
              // focus. Anything smaller triggers the viewport zoom, which
              // then hides the send button behind the keyboard. On sm+ we
              // shrink it back to 14px via class override.
              className={cn(
                "flex-1 resize-none rounded-xl px-3 py-2",
                "bg-muted/40 border border-border/40",
                "text-base sm:text-sm placeholder:text-muted-foreground/70",
                "focus:outline-none focus:ring-2 focus:ring-primary/40",
                "max-h-32 min-h-[40px]",
                "disabled:opacity-50",
              )}
              style={{ lineHeight: "1.4" }}
            />
            <button
              onClick={handleSend}
              disabled={!canSend || !draft.trim() || overLimit}
              aria-label="Send message"
              className={cn(
                "h-10 w-10 sm:h-9 sm:w-9 flex items-center justify-center rounded-xl shrink-0",
                "bg-primary text-primary-foreground shadow-sm",
                "hover:bg-primary/90 active:scale-95 transition-all duration-150",
                "disabled:opacity-40 disabled:pointer-events-none",
              )}
            >
              <SendIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

function ChatBubble({ entry }: { entry: ChatLogEntry }) {
  const isSent = entry.direction === "sent";
  const time = new Date(entry.message.timestamp).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });

  return (
    <div
      className={cn(
        "flex flex-col gap-0.5 max-w-[85%]",
        isSent ? "ml-auto items-end" : "mr-auto items-start",
      )}
    >
      {!isSent && (
        <span className="text-[10px] font-medium text-muted-foreground px-2.5">
          {entry.message.senderName}
        </span>
      )}
      <div
        className={cn(
          "px-3 py-1.5 rounded-2xl text-sm break-words whitespace-pre-wrap",
          isSent
            ? "bg-primary text-primary-foreground rounded-br-sm"
            : "bg-muted text-foreground rounded-bl-sm",
        )}
      >
        {entry.message.content}
      </div>
      <span className="text-[10px] text-muted-foreground/70 px-2.5">
        {time}
      </span>
    </div>
  );
}
