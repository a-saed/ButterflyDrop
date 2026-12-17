/**
 * Chat message type carried on the WebRTC data channel alongside file bytes,
 * BDP sync envelopes, and the clipboard message type. Deliberately mirrors
 * clipboardMessage.ts so the two features can share handler patterns in
 * useFileTransfer without special-casing.
 *
 * Chat is ephemeral by design: messages live in memory on each peer only.
 * There is no persistence, no replay on reconnect, no server copy. That
 * matches the broader BDP model — nothing you send touches a server.
 */

export const CHAT_MESSAGE_TYPE = "chat" as const;

/** Upper bound on any single chat message. Anything longer should be a file. */
export const MAX_CHAT_MESSAGE_BYTES = 8 * 1024; // 8 KiB

export interface ChatMessage {
  type: typeof CHAT_MESSAGE_TYPE;
  /** Client-generated id for deduplication and React keys. */
  id: string;
  /** The text content. UTF-8 string, size-capped by MAX_CHAT_MESSAGE_BYTES. */
  content: string;
  /** Device name of the sender, as it appears in the peer list. */
  senderName: string;
  /** Unix epoch milliseconds, set at send time on the sender's device. */
  timestamp: number;
  /**
   * Thread scope:
   * - 'broadcast' — intended for every connected peer ("Everyone" thread)
   * - 'direct'    — this copy was sent only to the receiver; it belongs in
   *                 the 1-on-1 thread between sender and receiver.
   * Receivers filter messages into the right thread using this flag; a DM
   * never shows up in another peer's Everyone tab. Older clients that lack
   * the field are treated as broadcast for backward compatibility.
   */
  scope?: "broadcast" | "direct";
}

export function isChatMessage(v: unknown): v is ChatMessage {
  if (typeof v !== "object" || v === null) return false;
  const m = v as Record<string, unknown>;
  return (
    m.type === CHAT_MESSAGE_TYPE &&
    typeof m.id === "string" &&
    typeof m.content === "string" &&
    typeof m.senderName === "string" &&
    typeof m.timestamp === "number" &&
    (m.scope === undefined || m.scope === "broadcast" || m.scope === "direct")
  );
}

/**
 * Sentinel peerId used by the UI to represent the "Everyone" thread. Not a
 * real peer; chosen so it can never collide with a server-issued peer id.
 */
export const EVERYONE_THREAD_ID = "__everyone__" as const;

/**
 * Local chat log entry. Combines on-wire ChatMessage with a direction flag so
 * the panel can render "sent" vs "received" bubbles from a single array.
 * peerId is the sender's peer id for received messages, or null for ones we
 * sent ourselves (useful later for per-peer filtering / typing indicators).
 */
export interface ChatLogEntry {
  message: ChatMessage;
  direction: "sent" | "received";
  peerId: string | null;
}

/**
 * Compact id generator for chat messages. Not cryptographic — just enough to
 * dedupe local echoes and serve as a stable React key within a session.
 */
export function makeChatId(): string {
  return (
    Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
  );
}
