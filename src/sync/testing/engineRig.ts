import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { randomB64url, toB64url } from "../core/encoding";
import { SyncEngine } from "../engine/engine";
import { openFolderDb, type FolderDb } from "../engine/folderDb";
import { decodeControl, decodeHeader, encodeControl, KIND_CHUNK, Reassembler } from "../engine/frames";
import type { EngineFrame } from "../engine/protocol";
import type { DeviceId, FolderRecord, Hash, Member } from "../engine/types";
import { createFakeChannelPair, type FakeChannelPair, type FakeChannelPairOptions } from "./fakeChannelPair";
import { MemoryChunkCache, MemoryStore } from "./memoryStore";

const CONTROL_STREAM = 0;
/** Fake time per step. Small, so that the clock does not run ahead of the work done in real time. */
const STEP_MS = 5;
const TICKS_PER_STEP = 5;
/** So many event loop turns without anything to do mean that nothing is left. */
const QUIET_TICKS = 25;
const SETTLE_LIMIT_MS = 5 * 60_000;

export interface RigDevice {
  id: DeviceId;
  publicKey: string;
  engine: SyncEngine;
  db: FolderDb;
  cache: MemoryChunkCache;
  /** How far the device's clock is ahead: the engine's, and the one its files are dated by. */
  clockAhead: number;
  /** Gets every database that a restart opens, before the engine does. */
  onDbOpen: ((db: FolderDb) => void) | undefined;
  /** Runs before a folder's store is opened: may reject, or take its time. */
  beforeOpen: ((folderId: string) => Promise<void>) | undefined;
  store(folderId: string): MemoryStore;
  /** Drops the device's links and starts a new engine on the same database, stores and cache. */
  restart(): Promise<void>;
}

export interface SentFrame {
  from: number;
  to: number;
  frame: EngineFrame;
}

export interface Rig {
  devices: RigDevice[];
  /** Every control frame sent, in order. */
  frames: SentFrame[];
  /** Called for every control frame, and for the first piece of every chunk, as it is sent. */
  onSend: ((from: number, to: number, what: EngineFrame | "chunk") => void) | undefined;
  /** A link that is already up goes down only once the new one is. */
  connect(i: number, j: number, o?: FakeChannelPairOptions): void;
  disconnect(i: number, j: number): void;
  /** Writes accepted members directly into the databases, past the sharing frames. */
  share(folderId: string, ...to: number[]): Promise<void>;
  /** Until no work is left anywhere. Timers that only retry something later don't count as work. */
  settle(): Promise<void>;
  /** Lets time pass while `p` is pending. */
  run<T>(p: Promise<T>): Promise<T>;
  /** Lets time pass until `done`. */
  until(done: () => boolean): Promise<void>;
  /** Lets `ms` of fake time pass. */
  elapse(ms: number): Promise<void>;
  expectConverged(folderId: string): void;
  bytesSent(i: number, j: number): number;
  /** Sends device j a frame as if from device i. */
  inject(i: number, j: number, frame: { t: string } & Record<string, unknown>): void;
  link(i: number, j: number): FakeChannelPair | undefined;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * A key and the id that follows from it. The same in every run, and in the order of the devices ("A…", "B…"),
 * as conflicts are decided by the ids.
 */
export function rigIdentity(index: number): { id: DeviceId; publicKey: string } {
  const initial = String.fromCharCode(65 + index);
  for (let nonce = 0; ; nonce++) {
    const key = Buffer.from(`device ${index}, key ${nonce}`);
    const id = createHash("sha256").update(key).digest("base64url").slice(0, 22);
    if (id.startsWith(initial)) return { id, publicKey: toB64url(key) };
  }
}

const rigs: { close(): Promise<void> }[] = [];
const rejections: unknown[] = [];
const onRejection = (error: unknown) => void rejections.push(error);

/**
 * Call once per test file that uses `makeRig`: a fake clock for the engines, and a check that no test leaves
 * a timer or an unhandled rejection behind.
 */
export function setupRigs(): void {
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
    for (const rig of rigs.splice(0)) await rig.close();
    const timers = vi.getTimerCount();
    process.off("unhandledRejection", onRejection);
    vi.restoreAllMocks();
    vi.useRealTimers();
    expect(rejections.splice(0)).toEqual([]);
    expect(timers).toBe(0);
  });
}

async function openIn(factory: IDBFactory): Promise<FolderDb> {
  const before = globalThis.indexedDB;
  globalThis.indexedDB = factory;
  try {
    // indexedDB is read before the first await.
    return await openFolderDb();
  } finally {
    globalThis.indexedDB = before;
  }
}

/** `o` applies to every link unless `connect` gets its own. */
export async function makeRig(n: number, o: FakeChannelPairOptions = {}): Promise<Rig> {
  if (!vi.isFakeTimers()) throw new Error("call setupRigs() in the test file");
  const now = () => Date.now();
  const devices: RigDevice[] = [];
  const links = new Map<string, FakeChannelPair>();
  const frames: SentFrame[] = [];
  const bytes = new Map<string, number>();
  /** Messages sent and not delivered yet, per link. */
  const inFlight = new Map<FakeChannelPair, number>();

  const linkKey = (i: number, j: number) => `${Math.min(i, j)}-${Math.max(i, j)}`;

  function disconnect(i: number, j: number): void {
    const pair = links.get(linkKey(i, j));
    if (!pair) return;
    links.delete(linkKey(i, j));
    inFlight.delete(pair);
    pair.breakLink();
  }

  /** One device's end of a link, with real frames as core/peer.ts sends them. */
  function wire(pair: FakeChannelPair, side: 0 | 1, from: number, to: number): void {
    const channel = pair[side];
    const reassembler = new Reassembler();
    const peerId = devices[to].id;
    const { engine } = devices[from];
    const direction = `${from}>${to}`;

    const count = (change: number) => {
      const old = inFlight.get(pair);
      if (old !== undefined) inFlight.set(pair, old + change);
    };
    const rawSend = channel.send.bind(channel);
    channel.send = (d) => {
      rawSend(d);
      const { kind, pieceIndex } = decodeHeader(d);
      if (kind === KIND_CHUNK && pieceIndex === 0) rig.onSend?.(from, to, "chunk");
      count(1);
      bytes.set(direction, (bytes.get(direction) ?? 0) + d.byteLength);
    };
    const send = (frame: EngineFrame) => {
      for (const piece of encodeControl(frame, CONTROL_STREAM)) channel.send(piece);
      frames.push({ from, to, frame });
      rig.onSend?.(from, to, frame);
    };

    channel.addEventListener("open", () => engine.peerUp({ peerId, channel, send }));
    channel.addEventListener("message", (e) => {
      count(-1);
      // core/peer.ts too drops what still comes over a replaced link.
      if (links.get(linkKey(from, to)) !== pair) return;
      const message = reassembler.push(e!.data);
      if (!message) return;
      const { kind, streamId, payload } = message;
      const known =
        kind === KIND_CHUNK
          ? engine.onChunk(peerId, streamId, payload)
          : engine.onFrame(peerId, decodeControl(payload));
      if (!known) throw new Error(`device ${from} does not know a message from ${to}`);
    });
    channel.addEventListener("close", () => {
      if (links.get(linkKey(from, to)) === pair) links.delete(linkKey(from, to));
      inFlight.delete(pair);
      engine.peerDown(peerId);
    });
  }

  function connect(i: number, j: number, own: FakeChannelPairOptions = o): void {
    const old = links.get(linkKey(i, j));
    const pair = createFakeChannelPair(own);
    links.set(linkKey(i, j), pair);
    inFlight.set(pair, 0);
    wire(pair, 0, i, j);
    wire(pair, 1, j, i);
    pair[1].addEventListener("open", () => old?.breakLink());
  }

  async function addDevice(index: number): Promise<void> {
    const { id, publicKey } = rigIdentity(index);
    const factory = new IDBFactory();
    const stores = new Map<string, MemoryStore>();
    const start = async (db: FolderDb) => {
      device.db = db;
      device.onDbOpen?.(db);
      device.engine = new SyncEngine({
        me: id,
        self: () => ({ name: `Device ${index}`, publicKey }),
        db,
        cache: device.cache,
        openStore: async (folderId) => {
          await device.beforeOpen?.(folderId);
          return device.store(folderId);
        },
        now: () => now() + device.clockAhead,
      });
      await device.engine.start();
    };
    const device: RigDevice = {
      id,
      publicKey,
      engine: undefined!,
      db: undefined!,
      cache: new MemoryChunkCache(),
      clockAhead: 0,
      onDbOpen: undefined,
      beforeOpen: undefined,
      store: (folderId) => {
        let store = stores.get(folderId);
        if (!store) stores.set(folderId, (store = new MemoryStore(() => now() + device.clockAhead)));
        return store;
      },
      restart: async () => {
        for (let j = 0; j < n; j++) if (j !== index) disconnect(index, j);
        await run(device.engine.stop());
        device.db.close();
        await run(openIn(factory).then(start));
      },
    };
    devices.push(device);
    await run(openIn(factory).then(start));
  }

  async function share(folderId: string, ...to: number[]): Promise<void> {
    let source: FolderRecord | null = null;
    for (const d of devices) source ??= await run(d.db.getFolder(folderId));
    if (!source) throw new Error(`nobody has folder ${folderId}`);
    const record = source;
    const at = now();
    const added = to
      .filter((i) => !record.members.some((m) => m.deviceId === devices[i].id))
      .map((i): Member => ({
        deviceId: devices[i].id,
        name: `Device ${i}`,
        publicKey: devices[i].publicKey,
        addedBy: record.createdBy,
        addedAt: at,
        acceptedAt: at,
        updatedAt: at,
        updatedBy: devices[i].id,
      }));
    const members = [...record.members, ...added];
    for (const d of devices) {
      if (!members.some((m) => m.deviceId === d.id)) continue;
      await run(
        d.db.updateFolder(folderId, (f) => ({
          ...(f ?? { ...record, emptied: undefined, epoch: randomB64url(16) }),
          members,
        })),
      );
      await run(d.engine.reloadFolders());
    }
  }

  function work(): string[] {
    const out = devices.flatMap((d, i) => d.engine.pendingWork().map((w) => `device ${i}: ${w}`));
    for (const [pair, count] of inFlight) {
      if (count > 0) out.push(`${count} messages in flight on ${[...links].find(([, p]) => p === pair)?.[0]}`);
      if (pair[0].readyState === "connecting") out.push("a link is opening");
    }
    return out;
  }

  const dump = () =>
    [
      `still busy after ${SETTLE_LIMIT_MS} ms:`,
      ...work(),
      ...devices.map((d, i) => `device ${i}: ${JSON.stringify(d.engine.getSnapshot(), null, 1)}`),
      "last frames:",
      ...frames.slice(-20).map(({ from, to, frame }) => `${from} > ${to}: ${JSON.stringify(frame).slice(0, 200)}`),
    ].join("\n");

  /** Lets time pass until `done`, which is asked after every event loop turn. */
  async function until(done: () => boolean): Promise<void> {
    const end = Date.now() + SETTLE_LIMIT_MS;
    for (;;) {
      for (let i = 0; i < TICKS_PER_STEP; i++) {
        if (done()) return;
        await tick();
      }
      if (done()) return;
      if (Date.now() >= end) throw new Error(dump());
      vi.advanceTimersByTime(STEP_MS);
    }
  }

  async function settle(): Promise<void> {
    let quiet = 0;
    await until(() => {
      quiet = work().length ? 0 : quiet + 1;
      return quiet > QUIET_TICKS;
    });
  }

  async function run<T>(p: Promise<T>): Promise<T> {
    let over = false;
    const done = () => void (over = true);
    p.then(done, done);
    await until(() => over);
    return p;
  }

  async function elapse(ms: number): Promise<void> {
    const end = Date.now() + ms;
    await until(() => Date.now() >= end);
  }

  rigs.push({
    close: async () => {
      for (const key of [...links.keys()]) disconnect(...(key.split("-").map(Number) as [number, number]));
      for (const d of devices) {
        await run(d.engine.stop());
        d.db.close();
      }
    },
  });
  const rig: Rig = {
    devices,
    frames,
    onSend: undefined,
    connect,
    disconnect,
    share,
    settle,
    run,
    until,
    elapse,
    expectConverged(folderId) {
      const members = devices.filter((d) => d.engine.getSnapshot().some((f) => f.folderId === folderId));
      const [first, ...others] = members.map((d) => [...d.store(folderId).files()].sort());
      expect(others.length).toBeGreaterThan(0);
      for (const files of others) expect(files).toEqual(first);
    },
    bytesSent: (i, j) => bytes.get(`${i}>${j}`) ?? 0,
    inject: (i, j, frame) => void devices[j].engine.onFrame(devices[i].id, frame),
    link: (i, j) => links.get(linkKey(i, j)),
  };
  for (let i = 0; i < n; i++) await addDevice(i);
  return rig;
}

/** The chunks device `i` has asked anyone for, in order. */
export const requestedBy = (rig: Rig, i: number): Hash[] =>
  rig.frames.flatMap(({ from, frame }) => (from === i && frame.t === "CHUNK_REQ" ? [frame.hash] : []));
