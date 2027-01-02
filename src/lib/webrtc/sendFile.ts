// ─── File sending ───
// Streams files over an RTCDataChannel: reads ahead while sending, and never
// needs a timer to go on. No React.

import {
  waitForBufferDrain,
  ChannelClosedError,
  type DrainableChannel,
} from "@/lib/webrtc/waitForBufferDrain";
import type { FlowControl } from "@/lib/webrtc/flowControl";

/** File bytes per message. Some browsers refuse messages above 64 KiB. */
export const PIECE_SIZE = 64 * 1024;
/** For receivers that acknowledge only every tenth piece, so that they do so often enough. */
export const SMALL_PIECE_SIZE = 16 * 1024;

/** One read from disk; a multiple of both piece sizes. */
const READ_SIZE = 1024 * 1024;
/** Bytes, and files, that may be read before they are needed. */
const READ_AHEAD_BYTES = 2 * READ_SIZE;
const READ_AHEAD_COUNT = 16;

/** Stops a queue from growing where no acknowledgements do: many small files to an older receiver. */
const QUEUE_MAX = 512 * 1024;
/** Queued bytes left when the last piece counts as sent. */
const QUEUE_DONE = 64 * 1024;

export type SendChannel = DrainableChannel & {
  send(data: string): void;
  send(data: ArrayBufferView<ArrayBuffer>): void;
};

export interface OutgoingFile {
  id: string;
  file: Blob;
}

export interface SendProgress {
  /** Index of the file whose pieces are being queued. */
  fileIndex: number;
  /** Bytes of all files that have been sent, including those skipped by `firstPiece`. */
  bytesSent: number;
}

interface SendOptions {
  /** Resume: skip this many times PIECE_SIZE bytes of the first file. */
  firstPiece?: number;
  onProgress?: (progress: SendProgress) => void;
}

// ─── Reading ───

interface Block {
  fileIndex: number;
  offset: number;
  size: number;
  data: Promise<ArrayBuffer>;
}

function* planReads(files: OutgoingFile[], firstOffset: number) {
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const { size } = files[fileIndex].file;
    for (let offset = fileIndex === 0 ? firstOffset : 0; offset < size; offset += READ_SIZE) {
      yield { fileIndex, offset, size: Math.min(READ_SIZE, size - offset) };
    }
  }
}

/** The files' contents in order, with the next blocks already being read. */
async function* readBlocks(files: OutgoingFile[], firstOffset: number) {
  const plan = planReads(files, firstOffset);
  const reading: Block[] = [];
  let bytes = 0;
  for (;;) {
    while (bytes < READ_AHEAD_BYTES && reading.length < READ_AHEAD_COUNT) {
      const next = plan.next();
      if (next.done) break;
      const { fileIndex, offset, size } = next.value;
      const data = files[fileIndex].file.slice(offset, offset + size).arrayBuffer();
      data.catch(() => {}); // reported when its turn comes, which a failed transfer never reaches
      reading.push({ fileIndex, offset, size, data });
      bytes += size;
    }
    const block = reading.shift();
    if (!block) return;
    const data = await block.data;
    if (data.byteLength !== block.size) throw new Error("The file changed while it was being sent");
    bytes -= block.size;
    yield { fileIndex: block.fileIndex, offset: block.offset, data };
  }
}

// ─── Sending ───

/**
 * Sends each file's bytes as pairs of messages: a JSON header, then the piece
 * it describes. Resolves once all but the last few pieces have left the
 * channel's queue.
 */
export async function sendFileData(
  channel: SendChannel,
  files: OutgoingFile[],
  flow: FlowControl,
  { firstPiece = 0, onProgress }: SendOptions = {},
): Promise<void> {
  const pieceSize = flow.acksEveryPiece ? PIECE_SIZE : SMALL_PIECE_SIZE;
  const skipped = Math.min(firstPiece * PIECE_SIZE, files[0]?.file.size ?? 0);
  let queued = 0;
  let sent = 0;
  let fileIndex = 0;

  const report = () => {
    // Acknowledgements every tenth piece are too few; what has left the queue comes close.
    sent = Math.max(sent, flow.acked, flow.acksEveryPiece ? 0 : queued - channel.bufferedAmount);
    onProgress?.({ fileIndex, bytesSent: skipped + sent });
  };
  const drainTo = async (target: number) => {
    while (channel.bufferedAmount > target) {
      // In steps, so that progress keeps moving on a slow link.
      await waitForBufferDrain(channel, Math.max(target, channel.bufferedAmount - 2 * PIECE_SIZE));
      report();
    }
  };

  for await (const block of readBlocks(files, skipped)) {
    const { size } = files[block.fileIndex].file;
    for (let at = 0; at < block.data.byteLength; at += pieceSize) {
      await flow.waitForRoom(channel);
      await drainTo(QUEUE_MAX);
      if (channel.readyState !== "open") throw new ChannelClosedError();

      const offset = block.offset + at;
      const piece = new Uint8Array(block.data, at, Math.min(pieceSize, block.data.byteLength - at));
      const sequenceNumber = offset / pieceSize;
      fileIndex = block.fileIndex;
      const fileId = files[fileIndex].id;
      // No other binary message may come between these two: the receiver pairs them by order alone.
      channel.send(
        JSON.stringify({
          type: "chunk",
          fileId,
          sequenceNumber,
          isLastChunk: offset + piece.byteLength >= size,
        }),
      );
      channel.send(piece);
      flow.onSent(fileId, sequenceNumber, piece.byteLength);
      queued += piece.byteLength;
      report();
    }
  }
  await drainTo(QUEUE_DONE);
}
