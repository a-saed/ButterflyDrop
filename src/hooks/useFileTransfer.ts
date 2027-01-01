import { useState, useCallback, useRef } from "react";
import type {
  FileMetadata,
  TransferProgress,
  TransferMetadata,
} from "@/types/transfer";

import { createFileMetadata } from "@/lib/fileUtils";
import { DEFAULT_ACK_INTERVAL, FlowControl } from "@/lib/webrtc/flowControl";
import { PIECE_SIZE, sendFileData } from "@/lib/webrtc/sendFile";
import {
  ChannelClosedError,
  DrainStalledError,
} from "@/lib/webrtc/waitForBufferDrain";
import {
  CLIPBOARD_MESSAGE_TYPE,
  isClipboardMessage,
  type ClipboardMessage,
} from "@/lib/clipboardMessage";
import {
  CHAT_MESSAGE_TYPE,
  isChatMessage,
  type ChatMessage,
} from "@/lib/chatMessage";

// Transfer message types with ACK support for resilience
interface TransferMessage {
  type: "metadata" | "chunk" | "transfer-complete" | "transfer-aborted" | "chunk-ack" | "resume";
  fileId?: string;
  sequenceNumber?: number;
  isLastChunk?: boolean;
  timestamp?: number;
  data?: TransferMetadata;
  /** For metadata: acknowledge every this many chunks. Older receivers do so every 10. */
  ackEvery?: number;
  /** For chunk-ack: highest sequence of the file successfully received, -1 before the first */
  ackedUpTo?: number;
  /** For resume: which sequence to resume from */
  resumeFrom?: number;
}

// Received file with its data
export interface ReceivedFile {
  metadata: FileMetadata;
  chunks: ArrayBuffer[];
  totalReceived: number;
  isComplete: boolean;
  downloadUrl?: string;
}

// Incoming transfer request
export interface IncomingTransfer {
  peerId: string;
  peerName: string;
  files: FileMetadata[];
  totalSize: number;
  timestamp: number;
  /** Set when the transfer originated from a folder sync */
  folderName?: string;
}

// Transfer state for UI
interface TransferState {
  isSending: boolean;
  sendingToPeer: string | null;
  sendProgress: TransferProgress | null;
  sendComplete: boolean;
  sendError: string | null;
  /** Peer name captured at send-complete time (sendingToPeer is cleared before the effect fires) */
  sendCompletePeerName: string | null;

  isReceiving: boolean;
  receivingFromPeer: string | null;
  receiveProgress: TransferProgress | null;
  receiveComplete: boolean;
  receiveError: string | null;
  /** Peer name captured at receive-complete time (incomingTransfer is cleared before the effect fires) */
  receiveCompletePeerName: string | null;

  incomingTransfer: IncomingTransfer | null;
  receivedFiles: ReceivedFile[];
}

const initialState: TransferState = {
  isSending: false,
  sendingToPeer: null,
  sendProgress: null,
  sendComplete: false,
  sendError: null,
  sendCompletePeerName: null,

  isReceiving: false,
  receivingFromPeer: null,
  receiveProgress: null,
  receiveComplete: false,
  receiveError: null,
  receiveCompletePeerName: null,

  incomingTransfer: null,
  receivedFiles: [],
};

/** An empty file is sent without chunks, but needs one to be saved and to count as complete. */
function addEmptyChunk(
  meta: FileMetadata,
  chunks: { seq: number; data: ArrayBuffer }[],
): void {
  if (meta.size === 0 && chunks.length === 0) {
    chunks.push({ seq: 0, data: new ArrayBuffer(0) });
  }
}

/** Answers a message of the sender's: chunks up to `ackedUpTo` of the file have arrived. */
function sendAck(event: MessageEvent, fileId: string, ackedUpTo: number): void {
  try {
    (event.target as RTCDataChannel).send(
      JSON.stringify({
        type: "chunk-ack",
        fileId,
        ackedUpTo,
        timestamp: Date.now(),
      }),
    );
  } catch (error) {
    console.warn("Failed to send chunk ACK:", error);
  }
}

/** The chunk from which to go on with the file that `received` bytes of all files end in. */
function resumePoint(files: File[], received: number): number {
  for (const { size } of files) {
    if (received < size) return Math.floor(received / PIECE_SIZE);
    received -= size;
  }
  return 0;
}

/** How long to wait for a receiver to announce that it acknowledges every chunk. */
const RECEIVER_ANSWER_MS = 300;

/**
 * File transfer hook - Snapdrop-style fast protocol
 *
 * Protocol (SIMPLE & FAST):
 * 1. Send metadata
 * 2. Send chunks: JSON header immediately followed by binary data (sendFile.ts)
 * 3. Send complete
 *
 * The receiver pairs each header with the next binary message, so messages
 * must be handled strictly in the order they arrive.
 */
export function useFileTransfer() {
  const [state, setState] = useState<TransferState>(initialState);

  // Per-peer receiver state
  interface ReceiverState {
    filesMetadata: FileMetadata[];
    receivedChunks: Map<string, { seq: number; data: ArrayBuffer }[]>;
    receivedBytes: number;
    startTime: number;
    lastUpdate: number;
    pendingFileId?: string;
    pendingSequence?: number;
    ackInterval: number;
  }

  const receiversRef = useRef<Map<string, ReceiverState>>(new Map());

  /**
   * Per-peer sync control message handlers.
   * useFolderSync registers a handler here so it can receive sync-manifest /
   * sync-ack / sync-done messages that arrive on the shared data channel.
   */
  const syncHandlersRef = useRef<
    Map<string, (msg: Record<string, unknown>) => void>
  >(new Map());

  /**
   * Global BDP frame handler — set once by useBDP via registerBDPHandler().
   * Receives the raw DataChannel message (string or ArrayBuffer) BEFORE the
   * legacy protocol parser runs. If the handler returns true the message is
   * a BDP frame and has been consumed; the legacy path is skipped.
   */
  const bdpHandlerRef = useRef<
    ((peerId: string, raw: string | ArrayBuffer) => boolean) | null
  >(null);

  /**
   * Handler for incoming clipboard messages. Set once by App.tsx via
   * registerClipboardHandler() so the toast is defined in the UI layer.
   */
  const clipboardHandlerRef = useRef<
    ((peerId: string, message: ClipboardMessage) => void) | null
  >(null);

  /**
   * Buffer for clipboard messages that arrive before App.tsx registers a
   * handler, or during the brief window between effect-cleanup and
   * re-registration. Without this queue a message that lands on the wire in
   * that window is silently dropped — the cause of the "sent but never
   * arrived" flake users saw. The queue flushes as soon as a handler attaches.
   */
  const pendingClipboardMessagesRef = useRef<
    Array<{ peerId: string; message: ClipboardMessage }>
  >([]);

  /**
   * Same queue+handler pattern for chat. Chat messages are more frequent than
   * clipboard sends, so the "silent drop" risk is higher — the queue is
   * especially important here.
   */
  const chatHandlerRef = useRef<
    ((peerId: string, message: ChatMessage) => void) | null
  >(null);
  const pendingChatMessagesRef = useRef<
    Array<{ peerId: string; message: ChatMessage }>
  >([]);

  const receivedFilesBackupRef = useRef<ReceivedFile[]>([]);

  /** The transfer being sent, which needs the receiver's ACKs to go on. */
  const sendingRef = useRef<{ peerId: string; flow: FlowControl } | null>(null);

  const setupChannelsRef = useRef<Set<string>>(new Set());

  /** Per-peer data channel "close" listeners installed by setupReceiver. */
  const closeListenersRef = useRef<
    Map<string, { channel: RTCDataChannel; listener: () => void }>
  >(new Map());

  const formatBytes = useCallback((bytes: number): string => {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
  }, []);

  const downloadFile = useCallback((file: ReceivedFile) => {
    console.log(`📥 Downloading: ${file.metadata.name}`);

    let chunks = file.chunks;

    if (!chunks || chunks.length === 0) {
      const backupFile = receivedFilesBackupRef.current.find(
        (f) => f.metadata.id === file.metadata.id,
      );
      if (backupFile?.chunks) {
        chunks = backupFile.chunks;
      } else {
        alert(`Error: No data for "${file.metadata.name}"`);
        return;
      }
    }

    try {
      const blob = new Blob(chunks, {
        type: file.metadata.type || "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.metadata.name || "download";
      document.body.appendChild(link);
      link.click();
      setTimeout(() => {
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
      }, 100);
    } catch (error) {
      console.error(`Download failed:`, error);
      alert(
        `Download failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  }, []);

  const downloadAllFiles = useCallback(
    (filesToDownload?: ReceivedFile[]) => {
      const files = filesToDownload || state.receivedFiles;
      if (files.length === 0) {
        alert("No files to download");
        return;
      }
      files.forEach((file, index) => {
        if (file.chunks && file.chunks.length > 0) {
          setTimeout(() => downloadFile(file), index * 200);
        }
      });
    },
    [state.receivedFiles, downloadFile],
  );

  const clearReceivedFiles = useCallback(() => {
    setState((prev) => ({
      ...prev,
      receivedFiles: [],
      receiveComplete: false,
      receiveCompletePeerName: null,
    }));
  }, []);

  /**
   * Abandons an in-progress receive from `peerId` (sender cancelled or the
   * channel closed): drops partial buffers and clears the receiving UI.
   */
  const abortReceive = useCallback((peerId: string, reason: string) => {
    if (!receiversRef.current.has(peerId)) return;
    receiversRef.current.delete(peerId);
    setState((prev) => {
      if (!prev.isReceiving || prev.receivingFromPeer !== peerId) return prev;
      return {
        ...prev,
        isReceiving: false,
        receivingFromPeer: null,
        receiveProgress: null,
        incomingTransfer: null,
        receiveError: reason,
      };
    });
  }, []);

  const handleMessage = useCallback(
    async (peerId: string, peerName: string, event: MessageEvent) => {
      try {
        // ── BDP fast path ────────────────────────────────────────────────────
        // BDP frames (both string control frames and binary chunk frames) are
        // intercepted here before any legacy protocol parsing.  The handler
        // returns true when it consumed the message so we skip the rest.
        const bdpHandler = bdpHandlerRef.current;
        if (bdpHandler) {
          const raw = event.data as string | ArrayBuffer;
          if (bdpHandler(peerId, raw)) return;
        }

        // Handle JSON messages
        if (typeof event.data === "string") {
          const message: TransferMessage = JSON.parse(event.data);

          // ── NAT keepalive ────────────────────────────────────────────────
          // Pure app-level ping (useWebRTC_v2's setupDataChannelHandlers) to
          // keep the carrier/hotspot NAT's UDP mapping from timing out
          // between transfers. No payload, nothing to act on.
          if ((message.type as string) === "__keepalive") return;

          // ── Chunk ACK (receiver → sender) ───────────────────────────────
          // Receiver confirms chunks received. The sender paces itself by them
          // and knows from where a failed transfer could be resumed.
          if (message.type === "chunk-ack" && message.ackedUpTo !== undefined) {
            if (sendingRef.current?.peerId === peerId) {
              sendingRef.current.flow.onAck(message.fileId, message.ackedUpTo);
            }
            return;
          }

          // ── Clipboard message ───────────────────────────────────────────
          // Cross-device clipboard. Dispatched to App.tsx via registerClipboard
          // Handler so the UI layer owns the toast + "Copy" affordance. If
          // the handler isn't attached yet (React effect race, cold load with
          // deep-link peer, etc.), queue the message so flush-on-register
          // delivers it instead of dropping it.
          if ((message.type as string) === CLIPBOARD_MESSAGE_TYPE) {
            if (!isClipboardMessage(message)) {
              console.warn(`Ignored malformed clipboard message from ${peerId}`);
              return;
            }
            if (clipboardHandlerRef.current) {
              clipboardHandlerRef.current(peerId, message);
            } else {
              console.log(
                `📋 Queuing clipboard message from ${peerId} (no handler yet)`,
              );
              pendingClipboardMessagesRef.current.push({ peerId, message });
            }
            return;
          }

          // ── Chat message ────────────────────────────────────────────────
          // Same queue-then-flush pattern as clipboard. Handler is owned by
          // App.tsx (or wherever the chat panel lives) so UI state (log,
          // unread badge, sound) stays in the view layer.
          if ((message.type as string) === CHAT_MESSAGE_TYPE) {
            if (!isChatMessage(message)) {
              console.warn(`Ignored malformed chat message from ${peerId}`);
              return;
            }
            if (chatHandlerRef.current) {
              chatHandlerRef.current(peerId, message);
            } else {
              console.log(
                `💬 Queuing chat message from ${peerId} (no handler yet)`,
              );
              pendingChatMessagesRef.current.push({ peerId, message });
            }
            return;
          }

          // ── Sync control messages ──────────────────────────────────────────
          // These are thin JSON envelopes used by useFolderSync to coordinate a
          // sync session.  They don't carry file bytes so they're handled here
          // and forwarded to whoever registered a handler for this peer.
          if (
            typeof message.type === "string" &&
            message.type.startsWith("sync-")
          ) {
            const handler = syncHandlersRef.current.get(peerId);
            if (handler) {
              handler(message as unknown as Record<string, unknown>);
            }
            return;
          }

          if (message.type === "metadata" && message.data) {
            const metadata = message.data;
            console.log(
              `📦 Receiving ${metadata.files.length} files from ${peerName}`,
            );

            const ackInterval = message.ackEvery === 1 ? 1 : DEFAULT_ACK_INTERVAL;
            const receiverState: ReceiverState = {
              filesMetadata: metadata.files,
              receivedChunks: new Map<
                string,
                { seq: number; data: ArrayBuffer }[]
              >(),
              receivedBytes: 0,
              startTime: Date.now(),
              lastUpdate: Date.now(),
              ackInterval,
            };

            metadata.files.forEach((file) => {
              receiverState.receivedChunks.set(file.id, []);
            });

            receiversRef.current.set(peerId, receiverState);

            if (ackInterval === 1 && metadata.files.length > 0) {
              sendAck(event, metadata.files[0].id, -1);
            }

            const totalSize = metadata.files.reduce(
              (sum, f) => sum + f.size,
              0,
            );

            setState((prev) => ({
              ...prev,
              incomingTransfer: {
                peerId,
                peerName,
                files: metadata.files,
                totalSize,
                timestamp: Date.now(),
                folderName: metadata.folderName,
              },
              isReceiving: true,
              receivingFromPeer: peerId,
              receiveError: null,
              receiveComplete: false,
            }));
          } else if (message.type === "chunk" && message.fileId) {
            // Chunk metadata - store fileId for next binary message
            const receiver = receiversRef.current.get(peerId);
            if (receiver) {
              receiver.pendingFileId = message.fileId;
              receiver.pendingSequence = message.sequenceNumber;
            }
          } else if (message.type === "transfer-aborted") {
            console.log(`⛔ Transfer aborted by ${peerName}`);
            abortReceive(peerId, "Sender cancelled the transfer");
          } else if (message.type === "transfer-complete") {
            console.log(`✅ Transfer complete from ${peerName}`);
            const receiver = receiversRef.current.get(peerId);
            if (!receiver) return;

            const receivedFiles: ReceivedFile[] = receiver.filesMetadata.map(
              (meta) => {
                const chunkData = receiver.receivedChunks.get(meta.id) || [];
                addEmptyChunk(meta, chunkData);

                // Sort chunks by sequence number to ensure correct order
                chunkData.sort((a, b) => a.seq - b.seq);

                // Check for missing chunks
                const missingChunks: number[] = [];
                const receivedSeqs = new Set(chunkData.map((c) => c.seq));
                const maxSeq =
                  chunkData.length > 0
                    ? Math.max(...chunkData.map((c) => c.seq))
                    : 0;

                for (let seq = 0; seq <= maxSeq; seq++) {
                  if (!receivedSeqs.has(seq)) {
                    missingChunks.push(seq);
                  }
                }

                if (missingChunks.length > 0) {
                  console.error(
                    `❌ ${meta.name}: Missing ${missingChunks.length} chunks: ${missingChunks.slice(0, 10).join(", ")}${missingChunks.length > 10 ? "..." : ""}`,
                  );
                }

                // Extract ArrayBuffers in correct order and copy them
                const copiedChunks: ArrayBuffer[] = chunkData.map(
                  ({ data }) => {
                    const copy = new ArrayBuffer(data.byteLength);
                    new Uint8Array(copy).set(new Uint8Array(data));
                    return copy;
                  },
                );

                const totalReceived = copiedChunks.reduce(
                  (sum, c) => sum + c.byteLength,
                  0,
                );

                console.log(
                  `📦 ${meta.name}: ${copiedChunks.length} chunks (${chunkData[0]?.seq || 0}-${chunkData[chunkData.length - 1]?.seq || 0}), ${totalReceived}/${meta.size} bytes`,
                );

                return {
                  metadata: meta,
                  chunks: copiedChunks,
                  totalReceived,
                  isComplete:
                    totalReceived >= meta.size * 0.95 &&
                    missingChunks.length === 0,
                };
              },
            );

            receivedFilesBackupRef.current = receivedFiles;

            setState((prev) => ({
              ...prev,
              isReceiving: false,
              receiveComplete: true,
              receiveCompletePeerName: peerName,
              receiveProgress: null,
              incomingTransfer: null,
              receivedFiles,
            }));
          }
        }
        // Handle binary data
        else if (
          event.data instanceof ArrayBuffer ||
          event.data instanceof Blob
        ) {
          const receiver = receiversRef.current.get(peerId);
          if (!receiver) return;

          // Get fileId and sequence from pending chunk metadata
          const fileId = receiver.pendingFileId;
          const seq = receiver.pendingSequence ?? 0;

          if (!fileId) {
            console.error(`❌ No fileId for binary chunk`);
            return;
          }
          receiver.pendingFileId = undefined;
          receiver.pendingSequence = undefined;

          // Awaiting lets later messages in, so the header is taken before.
          const chunk: ArrayBuffer =
            event.data instanceof Blob
              ? await event.data.arrayBuffer()
              : event.data;

          // Store chunk with sequence number
          const chunks = receiver.receivedChunks.get(fileId) || [];
          chunks.push({ seq, data: chunk });
          receiver.receivedChunks.set(fileId, chunks);
          receiver.receivedBytes += chunk.byteLength;

          if (chunks.length % receiver.ackInterval === 0) {
            sendAck(event, fileId, seq);
          }

          // Check if we've received all data (auto-finalize if complete)
          const totalBytes = receiver.filesMetadata.reduce(
            (sum, f) => sum + f.size,
            0,
          );

          // If we've received 100% of expected bytes, finalize immediately
          if (receiver.receivedBytes >= totalBytes) {
            console.log(
              `✅ All bytes received (${receiver.receivedBytes}/${totalBytes}). Auto-finalizing.`,
            );

            // Finalize immediately
            const receivedFiles: ReceivedFile[] = receiver.filesMetadata.map(
              (meta) => {
                const chunkData = receiver.receivedChunks.get(meta.id) || [];
                addEmptyChunk(meta, chunkData);
                chunkData.sort((a, b) => a.seq - b.seq);

                const copiedChunks: ArrayBuffer[] = chunkData.map(
                  ({ data }) => {
                    const copy = new ArrayBuffer(data.byteLength);
                    new Uint8Array(copy).set(new Uint8Array(data));
                    return copy;
                  },
                );

                const totalReceived = copiedChunks.reduce(
                  (sum, c) => sum + c.byteLength,
                  0,
                );
                console.log(
                  `📦 ${meta.name}: ${copiedChunks.length} chunks, ${totalReceived}/${meta.size} bytes`,
                );

                return {
                  metadata: meta,
                  chunks: copiedChunks,
                  totalReceived,
                  isComplete: true,
                };
              },
            );

            receivedFilesBackupRef.current = receivedFiles;

            setState((prev) => ({
              ...prev,
              isReceiving: false,
              receiveComplete: true,
              receiveCompletePeerName: peerName,
              receiveProgress: null,
              incomingTransfer: null,
              receivedFiles,
            }));

            return; // Skip progress update
          }

          // Throttle UI updates to every 50ms for better performance
          const now = Date.now();
          if (now - receiver.lastUpdate > 50) {
            receiver.lastUpdate = now;

            const totalBytes = receiver.filesMetadata.reduce(
              (sum, f) => sum + f.size,
              0,
            );
            const elapsed = (now - receiver.startTime) / 1000;
            const speed = receiver.receivedBytes / elapsed;
            const remaining = totalBytes - receiver.receivedBytes;
            const eta = speed > 0 ? remaining / speed : 0;
            const percentage = (receiver.receivedBytes / totalBytes) * 100;

            const currentFile = receiver.filesMetadata.find(
              (f) => f.id === fileId,
            );

            setState((prev) => ({
              ...prev,
              receiveProgress: {
                fileId,
                fileName: currentFile?.name || "Unknown",
                bytesTransferred: receiver.receivedBytes,
                totalBytes,
                percentage,
                speed,
                eta,
              },
            }));
          }
        }
      } catch (error) {
        console.error(`Error:`, error);
      }
    },
    [abortReceive],
  );

  const setupReceiver = useCallback(
    (
      peerId: string,
      peerName: string,
      dataChannel: RTCDataChannel,
      queuedMessages: MessageEvent[] = [],
    ) => {
      if (!dataChannel || setupChannelsRef.current.has(peerId)) {
        return;
      }

      console.log(`📥 Setting up receiver for ${peerName}`);
      dataChannel.binaryType = "arraybuffer";
      // Messages that arrive before the replay below must not overtake it.
      let held: MessageEvent[] | null =
        queuedMessages.length > 0 ? [...queuedMessages] : null;
      dataChannel.onmessage = (event) => {
        if (held) held.push(event);
        else handleMessage(peerId, peerName, event);
      };

      const onClose = () => abortReceive(peerId, "Connection lost");
      dataChannel.addEventListener("close", onClose);
      closeListenersRef.current.set(peerId, {
        channel: dataChannel,
        listener: onClose,
      });

      setupChannelsRef.current.add(peerId);

      // Replay queued messages after the current effect batch so BDP session
      // lifecycle has run (otherwise bdpHandler would drop BDP frames for unknown peer)
      if (held) {
        setTimeout(() => {
          const events = held ?? [];
          held = null;
          events.forEach((event) => {
            handleMessage(peerId, peerName, event);
          });
        }, 0);
      }
    },
    [handleMessage, abortReceive],
  );

  const sendFiles = useCallback(
    async (
      files: File[],
      dataChannel: RTCDataChannel,
      peerId: string,
      peerName: string,
      /** Optional: set to folder name when this is a folder-sync transfer */
      folderName?: string,
      /** Optional: resume the first file from this chunk (of PIECE_SIZE bytes) */
      resumeFromChunk?: number,
    ) => {
      if (!dataChannel || dataChannel.readyState !== "open") {
        throw new Error("Data channel not open");
      }

      console.log(
        resumeFromChunk !== undefined
          ? `🔄 Resuming transfer to ${peerName} from chunk ${resumeFromChunk}`
          : `🚀 Sending ${files.length} files to ${peerName}`,
      );

      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      const firstPiece = Math.max(0, resumeFromChunk ?? 0);
      const resumedBytes = Math.min(firstPiece * PIECE_SIZE, files[0]?.size ?? 0);

      const startTime = Date.now();
      const flow = new FlowControl();
      sendingRef.current = { peerId, flow };

      setState((prev) => ({
        ...prev,
        isSending: true,
        sendingToPeer: peerId,
        sendProgress: null,
        sendComplete: false,
        sendError: null,
      }));

      try {
        // Send metadata
        const fileMetadata: FileMetadata[] = files.map((f) =>
          createFileMetadata(f),
        );
        const metadata: TransferMetadata = {
          type: folderName ? "folder" : "file",
          files: fileMetadata,
          ...(folderName ? { folderName } : {}),
        };

        dataChannel.send(
          JSON.stringify({
            type: "metadata",
            data: metadata,
            ackEvery: 1,
            timestamp: Date.now(),
          }),
        );

        console.log(`📋 Sent metadata`);
        if (fileMetadata.length > 0) {
          setState((prev) => ({
            ...prev,
            sendProgress: {
              fileId: fileMetadata[0].id,
              fileName: fileMetadata[0].name,
              bytesTransferred: 0,
              totalBytes,
              percentage: 0,
              speed: 0,
              eta: 0,
            },
          }));
        }
        await flow.waitForReceiver(RECEIVER_ANSWER_MS);

        let lastUpdate = Date.now();
        await sendFileData(
          dataChannel,
          files.map((file, i) => ({ id: fileMetadata[i].id, file })),
          flow,
          {
            firstPiece,
            onProgress: ({ fileIndex, bytesSent }) => {
              const now = Date.now();
              if (now - lastUpdate <= 100) return;
              lastUpdate = now;

              const elapsed = (now - startTime) / 1000;
              const speed = (bytesSent - resumedBytes) / elapsed;
              const eta = speed > 0 ? (totalBytes - bytesSent) / speed : 0;

              setState((prev) => ({
                ...prev,
                sendProgress: {
                  fileId: fileMetadata[fileIndex].id,
                  fileName: fileMetadata[fileIndex].name,
                  bytesTransferred: bytesSent,
                  totalBytes,
                  percentage: (bytesSent / totalBytes) * 100,
                  speed,
                  eta,
                },
              }));
            },
          },
        );

        // Send completion
        dataChannel.send(
          JSON.stringify({
            type: "transfer-complete",
            timestamp: Date.now(),
          }),
        );

        console.log(`🎉 Transfer complete!`);

        setState((prev) => ({
          ...prev,
          isSending: false,
          sendComplete: true,
          sendCompletePeerName: peerName,
          sendProgress: null,
          sendingToPeer: null,
        }));
      } catch (error) {
        console.error(`Send error:`, error);

        // On connection loss, offer resume capability
        const resumeFrom = resumePoint(files, resumedBytes + flow.acked);
        const resumeHint =
          resumeFrom > 0 ? ` (can resume from chunk ${resumeFrom})` : "";

        setState((prev) => ({
          ...prev,
          isSending: false,
          sendError:
            error instanceof ChannelClosedError
              ? `Connection lost${resumeHint}`
              : error instanceof DrainStalledError
                ? `Transfer stalled — check the connection and try again${resumeHint}`
                : error instanceof Error
                  ? error.message
                  : "Unknown error",
          sendingToPeer: null,
        }));

        // Tell the receiver to reset if the channel is still usable
        if (dataChannel.readyState === "open") {
          try {
            dataChannel.send(
              JSON.stringify({ type: "transfer-aborted", timestamp: Date.now() }),
            );
          } catch (abortError) {
            console.error("Failed to send transfer-aborted:", abortError);
          }
        }
        throw error;
      } finally {
        if (sendingRef.current?.flow === flow) sendingRef.current = null;
      }
    },
    [],
  );

  const resetSendState = useCallback(() => {
    setState((prev) => ({
      ...prev,
      isSending: false,
      sendingToPeer: null,
      sendProgress: null,
      sendComplete: false,
      sendError: null,
      sendCompletePeerName: null,
    }));
  }, []);

  const cleanupPeer = useCallback((peerId: string) => {
    // Reset an in-progress receive (no-op otherwise): the channel's close may
    // fire after its listener is removed below.
    abortReceive(peerId, "Connection lost");
    receiversRef.current.delete(peerId);
    setupChannelsRef.current.delete(peerId);
    const close = closeListenersRef.current.get(peerId);
    if (close) {
      close.channel.removeEventListener("close", close.listener);
      closeListenersRef.current.delete(peerId);
    }
    syncHandlersRef.current.delete(peerId);
  }, [abortReceive]);

  /**
   * Registers a global BDP frame handler.
   *
   * The handler receives the raw DataChannel message (string or ArrayBuffer)
   * and the peerId it came from. It must return true if the message was a BDP
   * frame (consumed), false to let the legacy protocol process it normally.
   *
   * Called once from App.tsx after useBDP is initialised.
   * Returns an unregister function for cleanup.
   */
  const registerBDPHandler = useCallback(
    (
      handler: (peerId: string, raw: string | ArrayBuffer) => boolean,
    ): (() => void) => {
      bdpHandlerRef.current = handler;
      return () => {
        bdpHandlerRef.current = null;
      };
    },
    [],
  );

  /**
   * Register a handler for incoming clipboard messages. The handler receives
   * the sender's peerId and the parsed ClipboardMessage. Called once from
   * App.tsx; returns an unregister function.
   *
   * On register: drains any messages that arrived while no handler was
   * attached (or during a React effect-cleanup gap) so the "1 in 20 silent
   * drop" case is caught here instead of being lost on the floor.
   *
   * The unregister guards against overwriting a newer handler — if a
   * replacement registered while this one was still live, the stale cleanup
   * leaves the ref alone. That closes the tiny window where React's
   * cleanup-then-re-run order would otherwise null the ref before the new
   * handler installs.
   */
  const registerClipboardHandler = useCallback(
    (
      handler: (peerId: string, message: ClipboardMessage) => void,
    ): (() => void) => {
      clipboardHandlerRef.current = handler;

      // Flush any messages queued while no handler was attached.
      const queue = pendingClipboardMessagesRef.current;
      if (queue.length > 0) {
        pendingClipboardMessagesRef.current = [];
        console.log(`📋 Flushing ${queue.length} buffered clipboard message(s)`);
        for (const { peerId, message } of queue) {
          try {
            handler(peerId, message);
          } catch (err) {
            console.error("Clipboard handler threw on flush:", err);
          }
        }
      }

      return () => {
        // Only null the ref if this handler is still the active one. A
        // concurrent registration (React StrictMode double-invoke, effect
        // dep change) that already replaced it shouldn't be wiped out.
        if (clipboardHandlerRef.current === handler) {
          clipboardHandlerRef.current = null;
        }
      };
    },
    [],
  );

  /**
   * Register a handler for incoming chat messages. Same queue-flush +
   * idempotent-unregister semantics as registerClipboardHandler.
   */
  const registerChatHandler = useCallback(
    (
      handler: (peerId: string, message: ChatMessage) => void,
    ): (() => void) => {
      chatHandlerRef.current = handler;

      const queue = pendingChatMessagesRef.current;
      if (queue.length > 0) {
        pendingChatMessagesRef.current = [];
        console.log(`💬 Flushing ${queue.length} buffered chat message(s)`);
        for (const { peerId, message } of queue) {
          try {
            handler(peerId, message);
          } catch (err) {
            console.error("Chat handler threw on flush:", err);
          }
        }
      }

      return () => {
        if (chatHandlerRef.current === handler) {
          chatHandlerRef.current = null;
        }
      };
    },
    [],
  );

  /**
   * Register a handler for sync control messages (sync-manifest, sync-ack, sync-done)
   * arriving on the data channel for a given peer.
   * Returns an unregister function — call it in a cleanup effect.
   */
  const registerSyncHandler = useCallback(
    (
      peerId: string,
      handler: (msg: Record<string, unknown>) => void,
    ): (() => void) => {
      syncHandlersRef.current.set(peerId, handler);
      return () => {
        syncHandlersRef.current.delete(peerId);
      };
    },
    [],
  );

  return {
    ...state,
    sendFiles,
    setupReceiver,
    downloadFile,
    downloadAllFiles,
    clearReceivedFiles,
    resetSendState,
    cleanupPeer,
    registerSyncHandler,
    registerBDPHandler,
    registerClipboardHandler,
    registerChatHandler,
    formatBytes,
  };
}
