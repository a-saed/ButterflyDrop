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

/**
 * MIME types we treat as "images in the clipboard worth sending as files."
 * Keep this focused — exotic image formats that no mobile OS surfaces in copy
 * flows aren't worth the complexity.
 */
export const CLIPBOARD_IMAGE_MIME_TYPES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
];

/**
 * Pull every image file from a native ClipboardEvent's DataTransfer list.
 * Browsers that expose a multi-image clipboard (e.g. selecting several photos
 * in an image viewer and hitting copy) hand them over as separate items; we
 * forward all of them so users don't have to paste repeatedly.
 */
export function extractImagesFromClipboardEvent(
  event: ClipboardEvent,
): File[] {
  const items = event.clipboardData?.items;
  if (!items) return [];
  const images: File[] = [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    if (!CLIPBOARD_IMAGE_MIME_TYPES.includes(item.type)) continue;
    const file = item.getAsFile();
    if (file) images.push(file);
  }
  return images;
}

/**
 * Pull EVERY file (image or otherwise) from a native ClipboardEvent. Used so
 * that a user who selected multiple files in their OS file manager and
 * copied + pasted into Butterfly Drop gets them all forwarded in one go.
 */
export function extractFilesFromClipboardEvent(event: ClipboardEvent): File[] {
  const items = event.clipboardData?.items;
  if (!items) return [];
  const files: File[] = [];
  for (const item of items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/**
 * Build a sensible filename for a pasted image so the receiver can save it
 * without a random "image.png". Uses the current timestamp for uniqueness.
 */
export function makePastedImageFilename(mimeType: string): string {
  const ext =
    mimeType === "image/png"
      ? "png"
      : mimeType === "image/jpeg"
        ? "jpg"
        : mimeType === "image/webp"
          ? "webp"
          : mimeType === "image/gif"
            ? "gif"
            : mimeType === "image/heic" || mimeType === "image/heif"
              ? "heic"
              : "bin";
  // 20261218-203144-abc
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = Math.random().toString(36).slice(2, 5);
  return `pasted-${stamp}-${rand}.${ext}`;
}
