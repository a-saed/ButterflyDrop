import { useEffect, useRef, useState } from "react";
import { X, Send as SendIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { MAX_CHAT_MESSAGE_BYTES, type ChatLogEntry } from "@/lib/chatMessage";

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
          // Mobile: bottom sheet. Desktop: right-edge sidebar.
          "inset-x-0 bottom-0 top-16 rounded-t-2xl animate-in slide-in-from-bottom-4 duration-200",
          "sm:top-16 sm:bottom-4 sm:right-4 sm:left-auto sm:w-96 sm:rounded-2xl sm:slide-in-from-right-4",
        )}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-border/40 shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-lg">💬</span>
            <h2 className="text-sm font-semibold">Chat</h2>
          </div>
          <button
            onClick={onClose}
            aria-label="Close chat"
            className="h-7 w-7 flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
          >
            <X className="h-4 w-4" />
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

        {/* Composer */}
        <div className="shrink-0 border-t border-border/40 p-2.5">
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
              className={cn(
                "flex-1 resize-none rounded-xl px-3 py-2",
                "bg-muted/40 border border-border/40",
                "text-sm placeholder:text-muted-foreground/70",
                "focus:outline-none focus:ring-2 focus:ring-primary/40",
                "max-h-32 min-h-[36px]",
                "disabled:opacity-50",
              )}
              style={{ lineHeight: "1.4" }}
            />
            <button
              onClick={handleSend}
              disabled={!canSend || !draft.trim() || overLimit}
              aria-label="Send message"
              className={cn(
                "h-9 w-9 flex items-center justify-center rounded-xl shrink-0",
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
