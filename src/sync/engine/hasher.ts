import { toB64url } from "../core/encoding";
import { Chunker } from "./fastcdc";
import type { ChunkRef, Hash } from "./types";

// Bounds how many finished chunks exist at once when a stream yields large pieces.
const FEED = 1024 * 1024;

const digest = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));

export async function sha256(data: Uint8Array): Promise<Hash> {
  return toB64url(await digest(data));
}

export class TooManyChunksError extends Error {
  override name = "TooManyChunksError";
}

export async function hashFile(
  s: ReadableStream<Uint8Array>,
  maxChunks = Infinity,
): Promise<{ size: number; hash: Hash; chunks: ChunkRef[] }> {
  const chunker = new Chunker();
  const chunks: ChunkRef[] = [];
  const digests: Uint8Array[] = [];
  let size = 0;
  const add = async (chunk: Uint8Array) => {
    if (chunks.length >= maxChunks) throw new TooManyChunksError();
    const raw = await digest(chunk);
    digests.push(raw);
    chunks.push({ hash: toB64url(raw), size: chunk.length });
    size += chunk.length;
  };

  const reader = s.getReader();
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      for (let at = 0; at < next.value.length; at += FEED) {
        for (const chunk of chunker.push(next.value.subarray(at, at + FEED))) await add(chunk);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const last = chunker.finish();
  if (last) await add(last);

  const all = new Uint8Array(digests.length * 32);
  digests.forEach((d, i) => all.set(d, i * 32));
  return { size, hash: await sha256(all), chunks };
}

export async function verifyChunk(data: Uint8Array, ref: ChunkRef): Promise<boolean> {
  return data.length === ref.size && (await sha256(data)) === ref.hash;
}
