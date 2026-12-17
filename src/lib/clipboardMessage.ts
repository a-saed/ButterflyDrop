/**
 * Cross-device clipboard protocol.
 *
 * A single JSON message type that travels on the same WebRTC data channel as
 * file transfers. The receive handler in useFileTransfer dispatches these to
 * whoever registered a clipboard handler (App.tsx wires this to a sonner toast
 * with a "Copy" button).
 *
 * V1 is text only. Images / binary clipboard entries can be added later by
 * introducing an optional `binary` frame following this header, following the
 * same pattern as file chunks (JSON header → binary payload).
 */

export const CLIPBOARD_MESSAGE_TYPE = "clipboard" as const;

/** Maximum length of text payload we accept / send. 1 MiB is generous for any
 * realistic clipboard snippet (passwords, URLs, snippets of code, markdown
 * pasted from a document). Prevents a mis-clicked "copy entire book" from
 * being shoved over the data channel. */
export const MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024;

export interface ClipboardMessage {
  type: typeof CLIPBOARD_MESSAGE_TYPE;
  /** MIME type of the content. V1 only emits "text/plain". */
  mime: "text/plain";
  /** The clipboard text itself. */
  content: string;
  /** Human-readable sender device name so the toast can say who it came from. */
  senderName: string;
  /** Milliseconds since epoch — used by the receiver to collapse stale sends. */
  timestamp: number;
}

export function isClipboardMessage(value: unknown): value is ClipboardMessage {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === CLIPBOARD_MESSAGE_TYPE &&
    typeof v.content === "string" &&
    typeof v.senderName === "string"
  );
}

/**
 * Build a short preview of clipboard text for UI display.
 * Collapses whitespace and truncates long content to keep the toast / preview
 * readable (full content still goes through — this is display-only).
 */
export function previewClipboardText(text: string, maxChars = 80): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, maxChars - 1) + "…";
}
