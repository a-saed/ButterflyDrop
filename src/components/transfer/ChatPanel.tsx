import { useEffect, useMemo, useRef, useState } from "react";
import { X, Send as SendIcon, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  EVERYONE_THREAD_ID,
  MAX_CHAT_MESSAGE_BYTES,
  type ChatLogEntry,
} from "@/lib/chatMessage";
import type { PeerInfo } from "@/types/webrtc";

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
  /** Peers available to chat with. */
  peers: PeerInfo[];
  /** Peer ids whose data channels are open. */
  readyPeerIds: string[];
  /** Currently selected thread (peerId or EVERYONE_THREAD_ID). */
  selectedThread: string;
  onSelectThread: (threadId: string) => void;
  /** Per-thread unread counts keyed by peerId / EVERYONE_THREAD_ID. */
  unreadByThread: Record<string, number>;
  /** Called with trimmed text + selected thread when the user sends. */
  onSend: (text: string, threadId: string) => void;
  onClose: () => void;
}

/**
 * Hybrid group + 1-on-1 chat panel. Top strip picks the thread — "Everyone"
 * (broadcast) or any single peer (DM). Each thread has its own messages and
 * unread badge; switching threads is a free, local operation.
 *
 * The log itself is a single ChatLogEntry[] in the parent; this component
 * only filters it by thread for display.
 */
export function ChatPanel({
  log,
  peers,
  readyPeerIds,
  selectedThread,
  onSelectThread,
  unreadByThread,
  onSend,
  onClose,
}: ChatPanelProps) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const viewportHeight = useVisualViewportHeight();

  // Messages visible in the currently selected thread.
  const visibleLog = useMemo(() => {
    if (selectedThread === EVERYONE_THREAD_ID) {
      // Broadcast thread: only messages explicitly scoped broadcast, or legacy
      // (no scope) messages for backward compatibility.
      return log.filter(
        (entry) =>
          entry.message.scope === "broadcast" ||
          entry.message.scope === undefined,
      );
    }
    // Direct thread: messages sent by us TO this peer, or received FROM
    // this peer with direct scope.
    return log.filter((entry) => {
      if (entry.message.scope !== "direct") return false;
      if (entry.direction === "sent") return entry.peerId === selectedThread;
      return entry.peerId === selectedThread;
    });
  }, [log, selectedThread]);

  const canSend =
    selectedThread === EVERYONE_THREAD_ID
      ? readyPeerIds.length > 0
      : readyPeerIds.includes(selectedThread);

  const selectedPeer = useMemo(
    () => peers.find((p) => p.id === selectedThread) ?? null,
    [peers, selectedThread],
  );

  // Auto-scroll to the newest message whenever the visible thread grows or
  // when the thread changes.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleLog.length, selectedThread]);

  useEffect(() => {
    if (window.matchMedia("(hover: hover)").matches) {
      inputRef.current?.focus();
    }
  }, [selectedThread]);

  const handleSend = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (new Blob([trimmed]).size > MAX_CHAT_MESSAGE_BYTES) return;
    onSend(trimmed, selectedThread);
    setDraft("");
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  const overLimit = new Blob([draft]).size > MAX_CHAT_MESSAGE_BYTES;

  const composerPlaceholder = (() => {
    if (!canSend) return "Waiting for a peer…";
    if (selectedThread === EVERYONE_THREAD_ID) {
      return peers.length <= 1 ? "Type a message…" : "Message everyone…";
    }
    return selectedPeer
      ? `Message ${selectedPeer.name}…`
      : "Type a message…";
  })();

  return (
    <>
      {/* Backdrop */}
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
          // Mobile: full-width-ish modal with breathing room around all edges
          // (not bleeding to the screen edge). Rounded all corners.
          "inset-x-3 top-3 rounded-2xl animate-in slide-in-from-bottom-4 duration-200",
          // Desktop: 420px sidebar, generous breathing room from edges.
          "sm:top-20 sm:bottom-6 sm:right-6 sm:left-auto sm:inset-x-auto sm:w-[420px] sm:!h-auto sm:rounded-2xl sm:slide-in-from-right-4",
        )}
        style={{
          // Mobile: shrink from viewport height by top+bottom insets so it
          // never bleeds to the edges or overlaps the home indicator.
          height: viewportHeight
            ? `calc(${viewportHeight}px - 1.5rem - max(0.75rem, env(safe-area-inset-bottom, 0px)))`
            : "calc(100dvh - 1.5rem - 0.75rem)",
        }}
      >
        {/* Header — padded for the iOS notch on mobile */}
        <div
          className="flex items-center justify-between px-5 py-3.5 border-b border-border/40 shrink-0"
          style={{
            paddingTop: "max(0.875rem, env(safe-area-inset-top, 0px))",
          }}
        >
          <div className="flex items-center gap-2.5">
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

        {/* Thread tabs — "Everyone" plus one per peer. Horizontal scroll if
            the device roster grows wider than the panel. */}
        <div className="shrink-0 border-b border-border/40">
          <div className="flex items-stretch gap-1 px-2 py-2 overflow-x-auto scrollbar-hide">
            <ThreadTab
              active={selectedThread === EVERYONE_THREAD_ID}
              onClick={() => onSelectThread(EVERYONE_THREAD_ID)}
              label="Everyone"
              icon={<Users className="h-3 w-3" />}
              unread={unreadByThread[EVERYONE_THREAD_ID] ?? 0}
              disabled={peers.length === 0}
            />
            {peers.map((peer) => (
              <ThreadTab
                key={peer.id}
                active={selectedThread === peer.id}
                onClick={() => onSelectThread(peer.id)}
                label={peer.name}
                unread={unreadByThread[peer.id] ?? 0}
                offline={!readyPeerIds.includes(peer.id)}
              />
            ))}
          </div>
        </div>

        {/* Messages */}
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto px-4 py-4 space-y-3 min-h-0"
        >
          {visibleLog.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center gap-2 text-muted-foreground px-6">
              <span className="text-3xl opacity-60">
                {selectedThread === EVERYONE_THREAD_ID ? "📣" : "💬"}
              </span>
              <p className="text-xs leading-relaxed">
                {selectedThread === EVERYONE_THREAD_ID ? (
                  <>
                    Broadcast to every connected device.
                    <br />
                    Messages aren't saved.
                  </>
                ) : (
                  <>
                    Just you and {selectedPeer?.name ?? "this peer"}.
                    <br />
                    Messages aren't saved.
                  </>
                )}
              </p>
            </div>
          ) : (
            visibleLog.map((entry) => (
              <ChatBubble key={entry.message.id} entry={entry} />
            ))
          )}
        </div>

        {/* Composer */}
        <div
          className="shrink-0 border-t border-border/40 p-3"
          style={{
            paddingBottom: "max(0.75rem, env(safe-area-inset-bottom, 0px))",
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
              placeholder={composerPlaceholder}
              disabled={!canSend}
              rows={1}
              className={cn(
                "flex-1 resize-none rounded-xl px-3.5 py-2.5",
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

function ThreadTab({
  active,
  onClick,
  label,
  icon,
  unread,
  disabled,
  offline,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  icon?: React.ReactNode;
  unread: number;
  disabled?: boolean;
  offline?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "relative shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg",
        "text-xs font-medium transition-all duration-150",
        active
          ? "bg-primary/10 text-primary border border-primary/30"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/60 border border-transparent",
        disabled && "opacity-40 pointer-events-none",
        offline && !active && "opacity-60",
      )}
    >
      {icon}
      <span className="max-w-[120px] truncate">{label}</span>
      {offline && !active && (
        <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
      )}
      {unread > 0 && !active && (
        <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
      )}
    </button>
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
          "px-3.5 py-2 rounded-2xl text-sm break-words whitespace-pre-wrap",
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
