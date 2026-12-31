import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel } from "../core/channel";
import { randomB64url } from "../core/encoding";
import { createFakeChannelPair, type FakeChannelPairOptions } from "../testing/fakeChannelPair";
import { MemoryChunkCache, MemoryStore } from "../testing/memoryStore";
import { openFolderDb, type FolderDb } from "./folderDb";
import { decodeControl, encodeControl, encodePieces, KIND_CHUNK, MAX_MESSAGE, MAX_PAYLOAD, Reassembler } from "./frames";
import { hashFile, sha256 } from "./hasher";
import { parseFrame, type EngineFrame } from "./protocol";
import { Downloader, FAILURE_MEMORY_MS, Uploader, type ChunkFailure, type PeerLink } from "./transfer";
import type { ChunkRef, Hash } from "./types";

const KiB = 1024;
const MiB = 1024 * KiB;
const F = randomB64url(16);
const G = randomB64url(16);

type ChunkReq = Extract<EngineFrame, { t: "CHUNK_REQ" }>;

const opened: FolderDb[] = [];
const rejections: unknown[] = [];
const onRejection = (error: unknown) => void rejections.push(error);

beforeEach(() => {
  // Real hashing runs on other threads, so on a busy machine the fake clock would run ahead of it.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(
    async (_, data) => new Uint8Array(createHash("sha256").update(data as Uint8Array).digest()).buffer,
  );
  // setImmediate stays real: fake-indexeddb runs on it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  process.on("unhandledRejection", onRejection);
});

afterEach(async () => {
  await idle();
  process.off("unhandledRejection", onRejection);
  for (const db of opened.splice(0)) db.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  expect(rejections.splice(0)).toEqual([]);
});

/** Lets IndexedDB and zero-delay deliveries finish; the clock stands still. */
async function idle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

async function until(done: () => boolean, maxMs = 0): Promise<void> {
  const end = Date.now() + maxMs;
  for (let rounds = 0; !done(); rounds++) {
    if (Date.now() < end) await vi.advanceTimersByTimeAsync(20);
    else if (rounds > 200 + maxMs / 20) throw new Error("did not happen in time");
    await idle();
  }
}

function noise(length: number, seed: number): Uint8Array {
  let x = seed;
  return Uint8Array.from({ length }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 24;
  });
}

const refOf = async (data: Uint8Array): Promise<ChunkRef> => ({ hash: await sha256(data), size: data.length });

/** The channel, counting the listeners on it. */
function countListeners(ch: Channel): () => number {
  let count = 0;
  const add = ch.addEventListener.bind(ch);
  const remove = ch.removeEventListener.bind(ch);
  ch.addEventListener = (t, fn) => {
    count++;
    add(t, fn);
  };
  ch.removeEventListener = (t, fn) => {
    count--;
    remove(t, fn);
  };
  return () => count;
}

// ── a downloader whose peer is the test ──────────────────────────────────

function loneDownloader(cache = new MemoryChunkCache()) {
  const sent: EngineFrame[] = [];
  const events = { chunks: 0, failed: [] as [string, Hash, ChunkFailure][], stuck: 0 };
  const channel = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    send: vi.fn(),
    close: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  const link: PeerLink = { peerId: "peer", channel: channel as unknown as Channel, send: (f) => void sent.push(f) };
  const down = new Downloader({
    link,
    cache,
    now: () => Date.now(),
    onChunk: () => void events.chunks++,
    onFailed: (...failure) => void events.failed.push(failure),
    onStuck: () => void events.stuck++,
  });
  const requests = () => sent.filter((f): f is ChunkReq => f.t === "CHUNK_REQ");
  const cancels = () => sent.flatMap((f) => (f.t === "CANCEL" ? [f.requestId] : []));
  return { down, cache, link, channel, sent, events, requests, cancels };
}

describe("Downloader", () => {
  it("never more than 8 requests or 8 MiB outstanding", async () => {
    const parts = Array.from({ length: 20 }, (_, i) => noise(100 + i, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    d.down.want(F, refs);
    await idle();
    expect(d.requests().map((r) => r.requestId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (let i = 0; i < 20; i++) {
      expect(d.down.stats.outstanding).toBeLessThanOrEqual(8);
      expect(d.down.onData(i + 1, parts[i])).toBe(true);
      await idle();
    }
    expect(d.events).toEqual({ chunks: 20, failed: [], stuck: 0 });
    expect(d.requests()).toHaveLength(20);
    expect(d.down.stats).toEqual({ outstanding: 0, bytes: 0 });
    expect(vi.getTimerCount()).toBe(0);

    const big = loneDownloader();
    const bigRefs = refs.map((r) => ({ ...r, size: 3 * MiB }));
    big.down.want(F, bigRefs);
    await idle();
    expect(big.down.stats).toEqual({ outstanding: 2, bytes: 6 * MiB });
    big.down.onError(1);
    await idle();
    expect(big.down.stats).toEqual({ outstanding: 2, bytes: 6 * MiB });
    big.down.close();
  });

  it("60 s of silence is stuck, and any chunk of ours restarts the clock", async () => {
    const parts = [noise(10, 1), noise(10, 2)];
    const d = loneDownloader();
    d.down.want(F, await Promise.all(parts.map(refOf)));
    await idle();
    await vi.advanceTimersByTimeAsync(59_000);
    d.down.onData(1, parts[0]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(d.events.stuck).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(d.events.stuck).toBe(1);
    d.down.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a wait before the first request does not count as silence", async () => {
    const d = loneDownloader();
    await vi.advanceTimersByTimeAsync(300_000);
    d.down.want(F, [await refOf(noise(10, 1))]);
    await idle();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(d.events.stuck).toBe(0);
    d.down.close();
  });

  it("a corrupt chunk is requested again once, then failed", async () => {
    const data = noise(100, 1);
    const ref = await refOf(data);
    const d = loneDownloader();
    d.down.want(F, [ref]);
    await idle();
    d.down.onData(1, noise(100, 2));
    await idle();
    expect(d.requests().map((r) => r.requestId)).toEqual([1, 2]);
    d.down.onData(2, data.subarray(1));
    await idle();
    expect(d.events).toEqual({ chunks: 0, failed: [[F, ref.hash, "corrupt"]], stuck: 0 });
    expect(d.cache.size).toBe(0);

    d.down.want(F, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(2);
    expect(d.events.failed).toHaveLength(1);
  });

  it("a good second answer is kept", async () => {
    const data = noise(100, 1);
    const d = loneDownloader();
    d.down.want(F, [await refOf(data)]);
    await idle();
    d.down.onData(1, noise(100, 2));
    await idle();
    d.down.onData(2, data);
    await idle();
    expect(d.events).toEqual({ chunks: 1, failed: [], stuck: 0 });
  });

  it("the same chunk in two files is requested once, and a failure is told to both folders", async () => {
    const ref = await refOf(noise(100, 1));
    const d = loneDownloader();
    d.down.want(F, [ref, { ...ref }]);
    d.down.want(G, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(1);
    d.down.onError(1);
    await idle();
    expect(d.events.failed).toEqual([[F, ref.hash, "unavailable"], [G, ref.hash, "unavailable"]]);
    expect(d.requests()).toHaveLength(1);
  });

  it("want may be called from onFailed", async () => {
    const refs = await Promise.all([1, 2].map((s) => refOf(noise(10, s))));
    const d = loneDownloader();
    d.events.failed.push = () => {
      d.down.want(F, [refs[1]]);
      return 0;
    };
    d.down.want(F, [refs[0]]);
    await idle();
    d.down.onError(1);
    await idle();
    expect(d.cancels()).toEqual([]);
    expect(d.requests().map((r) => r.hash)).toEqual([refs[0].hash, refs[1].hash]);
    d.down.close();
  });

  it("a wrong size in one folder does not fail the chunk for another", async () => {
    const data = noise(100, 1);
    const ref = await refOf(data);
    const d = loneDownloader();
    d.down.want(F, [{ ...ref, size: 99 }]);
    d.down.want(G, [ref]);
    await idle();
    d.down.onError(1);
    await idle();
    expect(d.events.failed).toEqual([[F, ref.hash, "unavailable"]]);
    expect(d.requests()[1]).toMatchObject({ folderId: G, size: 100 });
    d.down.onData(2, data);
    await idle();
    expect(d.events.chunks).toBe(1);
  });

  it("a refusal for a folder that no longer wants the chunk is not held against the other", async () => {
    const ref = await refOf(noise(100, 1));
    const d = loneDownloader();
    d.down.want(F, [ref]);
    d.down.want(G, [ref]);
    await idle();
    d.down.want(F, []);
    expect(d.cancels()).toEqual([]);
    d.down.onError(1);
    await idle();
    expect(d.events.failed).toEqual([]);
    expect(d.requests()[1]).toMatchObject({ requestId: 2, folderId: G });
    d.down.close();
  });

  it("want replaces the list: queued chunks are dropped, outstanding ones cancelled", async () => {
    const parts = Array.from({ length: 12 }, (_, i) => noise(100, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    d.down.want(F, refs.slice(0, 11));
    await idle();
    d.down.want(F, [refs[0], refs[11]]);
    await idle();
    expect(d.cancels()).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(d.requests().slice(8).map((r) => r.hash)).toEqual([refs[11].hash]);

    expect(d.down.onData(2, parts[1])).toBe(true);
    d.down.onError(3);
    await idle();
    expect(d.events).toEqual({ chunks: 0, failed: [], stuck: 0 });
    expect(d.cache.size).toBe(0);
    expect(d.down.stats).toEqual({ outstanding: 2, bytes: 200 });
    d.down.want(F, []);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("chunks already in the cache are skipped", async () => {
    const [a, b] = [noise(10, 1), noise(10, 2)];
    const refs = await Promise.all([a, b].map(refOf));
    const d = loneDownloader();
    await d.cache.put(refs[0].hash, a);
    d.down.want(F, refs);
    await idle();
    expect(d.requests().map((r) => r.hash)).toEqual([refs[1].hash]);
    d.down.close();
  });

  it("unsolicited chunks are ignored", async () => {
    const data = noise(100, 1);
    const d = loneDownloader();
    expect(d.down.onData(1, data)).toBe(false);
    d.down.want(F, [await refOf(data)]);
    await idle();
    expect(d.down.onData(0, data)).toBe(false);
    expect(d.down.onData(2, data)).toBe(false);
    d.down.onError(2);
    d.down.onData(1, data);
    d.down.onData(1, noise(100, 2));
    await idle();
    expect(d.events).toEqual({ chunks: 1, failed: [], stuck: 0 });
    expect(d.cache.size).toBe(1);
  });

  it("onChunk comes after the chunk is saved, and a slow disk is not a stuck peer", async () => {
    const data = noise(100, 1);
    const d = loneDownloader();
    let saved = () => {};
    d.cache.put = () => new Promise<void>((r) => (saved = r));
    d.down.want(F, [await refOf(data)]);
    await idle();
    d.down.onData(1, data);
    await idle();
    expect(d.events.chunks).toBe(0);
    expect(d.down.stats.outstanding).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    saved();
    await idle();
    expect(d.events.chunks).toBe(1);
  });

  it("a chunk that can't be saved fails, and one already requested is still kept", async () => {
    const parts = [noise(10, 1), noise(10, 2)];
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    vi.spyOn(d.cache, "put").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    d.down.want(F, refs);
    await idle();
    d.down.onData(1, parts[0]);
    await idle();
    d.down.onData(2, parts[1]);
    await idle();
    expect(d.events).toEqual({ chunks: 1, failed: [[F, refs[0].hash, "storage"]], stuck: 0 });
  });

  it("after a failed save nothing new is requested until want is called", async () => {
    const parts = Array.from({ length: 12 }, (_, i) => noise(100, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    vi.spyOn(d.cache, "put").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    d.down.want(F, refs);
    await idle();
    d.down.onData(1, parts[0]);
    await idle();
    for (let i = 1; i < 8; i++) d.down.onData(i + 1, parts[i]);
    await idle();
    expect(d.events).toEqual({ chunks: 7, failed: [[F, refs[0].hash, "storage"]], stuck: 0 });
    expect(d.requests()).toHaveLength(8);
    expect(d.down.stats.outstanding).toBe(0);

    d.down.want(F, [refs[0], ...refs.slice(8)]);
    await idle();
    expect(d.requests().slice(8).map((r) => r.hash)).toEqual(refs.slice(8).map((r) => r.hash));
    d.down.close();
  });

  it("a save that fails during the cache check stops that request too", async () => {
    const parts = [noise(10, 1), noise(10, 2)];
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    d.down.want(F, [refs[0]]);
    await idle();
    let checked: (has: boolean) => void = () => {};
    vi.spyOn(d.cache, "has").mockReturnValueOnce(new Promise((r) => (checked = r)));
    vi.spyOn(d.cache, "put").mockRejectedValueOnce(new Error("full"));
    d.down.want(F, refs);
    d.down.onData(1, parts[0]);
    await idle();
    checked(false);
    await idle();
    expect(d.requests()).toHaveLength(1);
    expect(d.events.failed).toEqual([[F, refs[0].hash, "storage"]]);
  });

  it("a failed chunk is requested again only when wanted 60 s later", async () => {
    const ref = await refOf(noise(100, 1));
    const d = loneDownloader();
    d.down.want(F, [ref]);
    await idle();
    d.down.onError(1);
    await vi.advanceTimersByTimeAsync(FAILURE_MEMORY_MS - 1);
    d.down.want(F, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(1);
    expect(d.events.failed).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(d.requests()).toHaveLength(1);
    d.down.want(F, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(2);
    d.down.onError(2);
    d.down.want(F, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(2);
    expect(d.events.failed).toHaveLength(2);
  });

  it("a failed save nobody was told of does not stop the rest", async () => {
    const parts = Array.from({ length: 11 }, (_, i) => noise(100, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    /** Has F's first chunk arrive, and its save fail once `meanwhile` has run. */
    const failSave = async (d: ReturnType<typeof loneDownloader>, meanwhile: () => void) => {
      let refuse = () => {};
      vi.spyOn(d.cache, "put").mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error("full")))));
      d.down.want(F, [refs[0]]);
      await idle();
      d.down.onData(1, parts[0]);
      await idle();
      meanwhile();
      refuse();
      await idle();
    };

    const replaced = loneDownloader();
    await failSave(replaced, () => replaced.down.want(F, refs.slice(1)));
    expect(replaced.events.failed).toEqual([]);
    for (let i = 1; i <= 10; i++) replaced.down.onData(i + 1, parts[i]);
    await idle();
    for (let i = 1; i <= 10; i++) replaced.down.onData(i + 1, parts[i]);
    await idle();
    expect(replaced.events.chunks).toBe(10);

    const shared = loneDownloader();
    await failSave(shared, () => {
      shared.down.want(G, [refs[0]]);
      shared.down.want(F, []);
    });
    expect(shared.events.failed).toEqual([[G, refs[0].hash, "storage"]]);

    const otherSize = loneDownloader();
    await failSave(otherSize, () => {
      otherSize.down.want(G, [{ ...refs[0], size: 99 }]);
      otherSize.down.want(F, []);
    });
    expect(otherSize.events.failed).toEqual([]);
    expect(otherSize.requests()[1]).toMatchObject({ folderId: G, size: 99 });
    otherSize.down.close();
  });

  it("a peer that keeps refusing is not stuck", async () => {
    const refs = await Promise.all(Array.from({ length: 100 }, (_, i) => refOf(noise(10, i + 1))));
    const d = loneDownloader();
    d.down.want(F, refs);
    for (let id = 1; id <= 90; id++) {
      await idle();
      await vi.advanceTimersByTimeAsync(1000);
      d.down.onError(id);
    }
    await idle();
    expect(d.down.stats.outstanding).toBe(8);
    expect(d.events.stuck).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.events.stuck).toBe(1);
    d.down.close();
  });

  it("late data for a cancelled request is progress once; repeats are not", async () => {
    const parts = [1, 2, 3].map((s) => noise(10, s));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    d.down.want(F, refs);
    await idle();
    d.down.want(F, [refs[0], refs[2]]);
    await vi.advanceTimersByTimeAsync(30_000);
    d.down.onData(1, parts[0]);
    await idle();
    await vi.advanceTimersByTimeAsync(30_000);
    d.down.onData(2, parts[1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(d.down.onData(1, parts[0])).toBe(true);
    expect(d.down.onData(2, parts[1])).toBe(true);
    d.down.onError(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(d.events.stuck).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(d.events.stuck).toBe(1);
    d.down.close();
  });

  it("damage is forgotten once no folder wants the chunk", async () => {
    const ref = await refOf(noise(100, 1));
    const bad = noise(100, 2);
    const d = loneDownloader();
    d.down.want(F, [ref]);
    await idle();
    d.down.onData(1, bad);
    await idle();
    d.down.want(F, []);
    d.down.want(F, [ref]);
    await idle();
    expect(d.requests()).toHaveLength(3);
    d.down.onData(3, bad);
    await idle();
    expect(d.events.failed).toEqual([]);
    d.down.onData(4, bad);
    await idle();
    expect(d.events.failed).toEqual([[F, ref.hash, "corrupt"]]);
  });

  it("a callback that throws is logged and stalls nothing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const parts = Array.from({ length: 10 }, (_, i) => noise(100, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    const seen: number[] = [];
    const told: string[] = [];
    const down = new Downloader({
      link: d.link,
      cache: d.cache,
      now: () => Date.now(),
      onChunk: () => {
        seen.push(down.stats.outstanding);
        throw new Error("onChunk");
      },
      onFailed: (folderId) => {
        seen.push(down.stats.outstanding);
        told.push(folderId);
        throw new Error("onFailed");
      },
      onStuck: () => {},
    });
    down.want(F, refs);
    down.want(G, [refs[1]]);
    await idle();
    down.onData(1, parts[0]);
    await idle();
    down.onError(2);
    await idle();
    expect(seen).toEqual([7, 7, 7]);
    expect(told).toEqual([F, G]);
    expect(d.requests()).toHaveLength(10);
    expect(log).toHaveBeenCalledTimes(3);
    down.close();
  });

  it("a chunk being saved is not cancelled, and nothing is reported if close comes first", async () => {
    const data = noise(100, 1);
    const ref = await refOf(data);
    for (const full of [false, true]) {
      const d = loneDownloader();
      let finish = () => {};
      d.cache.put = () => new Promise<void>((resolve, reject) => (finish = full ? () => reject(new Error("full")) : resolve));
      d.down.want(F, [ref]);
      await idle();
      d.down.onData(1, data);
      await idle();
      d.down.want(F, []);
      expect(d.cancels()).toEqual([]);
      d.down.want(F, [ref]);
      d.down.close();
      finish();
      await idle();
      expect(d.events).toEqual({ chunks: 0, failed: [], stuck: 0 });
      expect(d.requests()).toHaveLength(1);
    }
  });

  it("does nothing after close, even with a chunk being saved", async () => {
    const parts = Array.from({ length: 10 }, (_, i) => noise(100, i + 1));
    const refs = await Promise.all(parts.map(refOf));
    const d = loneDownloader();
    d.down.want(F, refs);
    await idle();
    const before = d.sent.length;
    d.down.onData(1, parts[0]);
    d.down.onData(2, parts[0]);
    d.down.close();
    d.down.onData(3, parts[2]);
    d.down.onError(4);
    d.down.want(F, refs);
    await idle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(d.sent).toHaveLength(before);
    expect(d.events).toEqual({ chunks: 0, failed: [], stuck: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a request that can't be sent: quiet on a closed link, closes an open one", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const refs = await Promise.all([1, 2].map((s) => refOf(noise(10, s))));
    for (const state of ["closed", "open"]) {
      const d = loneDownloader();
      d.link.send = () => {
        d.channel.readyState = state;
        throw new Error("send failed");
      };
      d.down.want(F, refs);
      await idle();
      expect(d.down.stats.outstanding).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(d.channel.close).toHaveBeenCalledTimes(state === "open" ? 1 : 0);
      expect(log).toHaveBeenCalledTimes(state === "open" ? 1 : 0);
    }
  });
});

// ── both ends over a link ────────────────────────────────────────────────

async function makeRig(files: Record<string, Uint8Array>, opts: FakeChannelPairOptions = {}) {
  const db = await openFolderDb(nanoid());
  opened.push(db);
  await db.updateFolder(F, () => ({
    folderId: F,
    name: "Photos",
    nameUpdatedAt: 1,
    nameUpdatedBy: "up",
    createdBy: "up",
    createdAt: 1,
    members: [],
    epoch: "epoch",
    headSeq: 0,
    lastStamp: 0,
    scannedSeq: 0,
    status: "active",
  }));
  const store = new MemoryStore(() => 1);
  const refs: Record<string, ChunkRef[]> = {};
  for (const [path, data] of Object.entries(files)) {
    store.userWrite(path, data);
    const content = await hashFile(await store.read(path));
    refs[path] = content.chunks;
    const entry = { path, kind: "file" as const, mtime: 1, ...content, vv: { up: 1 }, modifiedBy: "up", deleted: false };
    await db.commit(F, [{ entry, observed: { size: content.size, mtime: 1 } }]);
  }

  const pair = createFakeChannelPair(opts);
  const [near, far] = pair;
  const linkOver = (channel: Channel, peerId: string): PeerLink => ({
    peerId,
    channel,
    send: (f) => encodeControl(f, 0).forEach((piece) => channel.send(piece)),
  });
  const listeners = countListeners(far);

  const events = { chunks: 0, failed: [] as Hash[], stuck: 0, stale: 0 };
  const access = { read: true };
  const cache = new MemoryChunkCache();
  const down = new Downloader({
    link: linkOver(near, "up"),
    cache,
    now: () => Date.now(),
    onChunk: () => void events.chunks++,
    onFailed: (_, hash) => void events.failed.push(hash),
    onStuck: () => void events.stuck++,
  });
  const up = new Uploader({
    link: linkOver(far, "down"),
    db,
    storeFor: (id) => (id === F ? store : null),
    mayRead: () => access.read,
    onStale: () => void events.stale++,
  });

  /** What reached the downloading side. */
  const got = { errors: [] as { requestId: number; code: string }[], streams: [] as number[], chunkPieces: 0 };
  const nearParts = new Reassembler();
  near.addEventListener("message", (e) => {
    if (new Uint8Array(e!.data)[1] === KIND_CHUNK) got.chunkPieces++;
    const m = nearParts.push(e!.data);
    if (!m) return;
    if (m.kind === KIND_CHUNK) {
      got.streams.push(m.streamId);
      down.onData(m.streamId, m.payload);
      return;
    }
    const f = parseFrame(decodeControl(m.payload));
    if (f?.t !== "CHUNK_ERR") throw new Error("unexpected frame");
    got.errors.push({ requestId: f.requestId, code: f.code });
    down.onError(f.requestId);
  });
  const farParts = new Reassembler();
  const onFarMessage = (e?: { data: ArrayBuffer }) => {
    const f = parseFrame(decodeControl(farParts.push(e!.data)!.payload));
    if (f?.t === "CHUNK_REQ") up.request(f);
    else if (f?.t === "CANCEL") up.cancel(f.requestId);
    else throw new Error("unexpected frame");
  };
  far.addEventListener("message", onFarMessage);
  await idle();
  const base = listeners();

  const req = (requestId: number, ref: ChunkRef, folderId = F): ChunkReq => ({ t: "CHUNK_REQ", requestId, folderId, ...ref });
  return { pair, near, far, db, store, refs, events, access, cache, down, up, got, req, extraListeners: () => listeners() - base };
}

describe("transfer over a link", () => {
  it("a slow reader keeps the sender's bufferedAmount under 1 MiB + one piece", async () => {
    const r = await makeRig({ "a.bin": noise(4 * MiB, 7) }, { bytesPerMs: 200 });
    let most = 0;
    let largest = 0;
    const send = r.far.send.bind(r.far);
    r.far.send = (d) => {
      send(d);
      most = Math.max(most, r.far.bufferedAmount);
      largest = Math.max(largest, d.byteLength);
    };
    r.down.want(F, r.refs["a.bin"]);
    await until(() => r.events.chunks === r.refs["a.bin"].length, 60_000);
    expect(most).toBeGreaterThan(MiB / 2);
    expect(most).toBeLessThan(MiB + MAX_MESSAGE);
    expect(largest).toBeLessThanOrEqual(MAX_MESSAGE);
    expect(r.far.bufferedAmountLowThreshold).toBe(256 * KiB);
    expect(r.extraListeners()).toBe(0);
  });

  it("a 0.2 MB/s, 200 ms link moves 4 MiB without being called stuck", async () => {
    const r = await makeRig({ "a.bin": noise(4 * MiB, 7) }, { bytesPerMs: 210, latencyMs: 200 });
    const started = Date.now();
    r.down.want(F, r.refs["a.bin"]);
    await until(() => r.events.chunks === r.refs["a.bin"].length, 60_000);
    // 20 s is the line rate.
    expect(Date.now() - started).toBeLessThan(24_000);
    expect(r.events).toMatchObject({ failed: [], stuck: 0, stale: 0 });
    for (const { hash } of r.refs["a.bin"]) expect(await sha256((await r.cache.get(hash))!)).toBe(hash);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a peer that may not read the folder gets NOT_AVAILABLE and no bytes", async () => {
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) });
    r.access.read = false;
    r.down.want(F, r.refs["a.bin"]);
    r.up.request(r.req(99, r.refs["a.bin"][0], G));
    await until(() => r.got.errors.length === 2);
    expect(r.got.errors.map((e) => e.code)).toEqual(["NOT_AVAILABLE", "NOT_AVAILABLE"]);
    expect(r.got.chunkPieces).toBe(0);
    expect(r.events).toMatchObject({ failed: [r.refs["a.bin"][0].hash], stale: 0 });
  });

  it("access lost while the chunk is read stops it", async () => {
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) });
    const read = r.store.readRange.bind(r.store);
    r.store.readRange = async (...args) => {
      r.access.read = false;
      return read(...args);
    };
    r.up.request(r.req(1, r.refs["a.bin"][0]));
    await until(() => r.got.errors.length === 1);
    expect(r.got.chunkPieces).toBe(0);
  });

  it.each(["access lost", "cancelled"])("%s while the chunk waits for room: nothing of it is sent", async (how) => {
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) }, { bytesPerMs: 200 });
    // An index batch or a speed test has filled the buffer.
    for (let i = 0; i < 16; i++) r.far.send(encodePieces(KIND_CHUNK, 1000 + i, new Uint8Array(MAX_PAYLOAD))[0]);
    r.up.request(r.req(1, r.refs["a.bin"][0]));
    await until(() => r.extraListeners() > 0);
    if (how === "cancelled") r.up.cancel(1);
    else r.access.read = false;
    await until(() => r.far.bufferedAmount === 0, 20_000);
    expect(r.got.streams).not.toContain(1);
    expect(r.got.chunkPieces).toBe(16);
    expect(r.got.errors).toHaveLength(how === "cancelled" ? 0 : 1);
    expect(r.extraListeners()).toBe(0);
  });

  it("a file changed since the scan is not served", async () => {
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) });
    r.store.userWrite("a.bin", noise(100 * KiB, 2));
    r.down.want(F, r.refs["a.bin"]);
    await until(() => r.events.stale === 1);
    await idle();
    expect(r.got).toEqual({ errors: [{ requestId: 1, code: "NOT_AVAILABLE" }], streams: [], chunkPieces: 0 });
  });

  it("another file with the same content is used when the first has changed", async () => {
    const data = noise(100 * KiB, 1);
    const r = await makeRig({ "a.bin": data, "b.bin": data });
    r.store.userDelete("a.bin");
    r.down.want(F, r.refs["a.bin"]);
    await until(() => r.events.chunks === 1);
    expect(r.events).toMatchObject({ failed: [], stale: 0 });
  });

  it("an unknown chunk or a wrong size is NOT_AVAILABLE, but not stale", async () => {
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) });
    const [ref] = r.refs["a.bin"];
    r.up.request(r.req(1, { ...ref, size: ref.size - 1 }));
    r.up.request(r.req(2, await refOf(noise(5, 5))));
    await until(() => r.got.errors.length === 2);
    expect(r.got.errors.every((e) => e.code === "NOT_AVAILABLE")).toBe(true);
    expect(r.events.stale).toBe(0);
  });

  it("an index that can't be read is READ_ERROR, and the next request is served", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await makeRig({ "a.bin": noise(100 * KiB, 1) });
    vi.spyOn(r.db, "findChunk").mockRejectedValueOnce(new Error("no index"));
    r.up.request(r.req(1, r.refs["a.bin"][0]));
    r.up.request(r.req(2, r.refs["a.bin"][0]));
    await until(() => r.got.streams.length === 1);
    expect(r.got.errors).toEqual([{ requestId: 1, code: "READ_ERROR" }]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("callbacks that throw don't stop the requests behind them", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await makeRig({ "a.bin": noise(100, 1), "b.bin": noise(100, 2) });
    r.store.userDelete("a.bin");
    const mayRead = vi.fn(() => true).mockImplementationOnce(() => {
      throw new Error("mayRead");
    });
    const onStale = vi.fn(() => {
      throw new Error("onStale");
    });
    const up = new Uploader({
      link: { peerId: "down", channel: r.far, send: (f) => encodeControl(f, 0).forEach((p) => r.far.send(p)) },
      db: r.db,
      storeFor: () => r.store,
      mayRead,
      onStale,
    });
    up.request(r.req(1, r.refs["b.bin"][0]));
    up.request(r.req(2, r.refs["a.bin"][0]));
    up.request(r.req(3, r.refs["b.bin"][0]));
    await until(() => r.got.streams.length === 1);
    expect(r.got.streams).toEqual([3]);
    expect(r.got.errors).toEqual([
      { requestId: 1, code: "READ_ERROR" },
      { requestId: 2, code: "NOT_AVAILABLE" },
    ]);
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("request 65 gets READ_ERROR; the 64 before it are served in order", async () => {
    const r = await makeRig({ "a.bin": noise(100, 1) });
    for (let id = 1; id <= 65; id++) r.up.request(r.req(id, r.refs["a.bin"][0]));
    await until(() => r.got.streams.length === 64);
    expect(r.got.errors).toEqual([{ requestId: 65, code: "READ_ERROR" }]);
    expect(r.got.streams).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
  });

  it("cancel stops a chunk that hasn't started; one that has is sent whole", async () => {
    const r = await makeRig({ "a.bin": noise(4 * MiB, 7) }, { bytesPerMs: 200 });
    const refs = r.refs["a.bin"];
    refs.forEach((ref, i) => r.up.request(r.req(i + 1, ref)));
    await until(() => r.extraListeners() > 0, 1000);
    // Everything is cancelled while the sender waits for room, part-way through a chunk.
    refs.forEach((_, i) => r.up.cancel(i + 1));
    await until(() => r.far.bufferedAmount === 0, 20_000);
    await idle();
    const sent = r.got.streams.length;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(refs.length);
    const pieces = refs.slice(0, sent).reduce((n, ref) => n + Math.ceil(ref.size / (MAX_MESSAGE - 16)), 0);
    expect(r.got.chunkPieces).toBe(pieces);
    expect(r.got.errors).toEqual([]);
  });

  it("close during a send leaves no listeners", async () => {
    for (const end of ["uploader", "link"] as const) {
      const r = await makeRig({ "a.bin": noise(4 * MiB, 7) }, { bytesPerMs: 200 });
      r.refs["a.bin"].forEach((ref, i) => r.up.request(r.req(i + 1, ref)));
      await until(() => r.extraListeners() > 0, 1000);
      const send = vi.spyOn(r.far, "send");
      if (end === "uploader") r.up.close();
      else r.pair.breakLink();
      await idle();
      expect(r.extraListeners()).toBe(0);
      r.up.request(r.req(99, r.refs["a.bin"][0]));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(send).not.toHaveBeenCalled();
      expect(r.events.stale).toBe(0);
    }
  });

  it("close while a stale file is read: no answer, no onStale", async () => {
    const r = await makeRig({ "a.bin": noise(100, 1) });
    r.store.userDelete("a.bin");
    const send = vi.spyOn(r.far, "send");
    r.up.request(r.req(1, r.refs["a.bin"][0]));
    r.up.close();
    await idle();
    expect(send).not.toHaveBeenCalled();
    expect(r.events.stale).toBe(0);
  });

  it("a send that throws on an open channel closes it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await makeRig({ "a.bin": noise(4 * MiB, 7) });
    const send = vi.spyOn(r.far, "send").mockImplementation(() => {
      throw new Error("OperationError");
    });
    r.refs["a.bin"].forEach((ref, i) => r.up.request(r.req(i + 1, ref)));
    await until(() => r.far.readyState === "closed");
    await idle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(r.extraListeners()).toBe(0);
  });
});
