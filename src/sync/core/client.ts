// The app has no store for folders yet, so the engine must stay out of its bundle: only its type is used here.
import type { SyncEngine } from "../engine/engine";
import type { SyncDb, TrustedDevice } from "./db";
import {
  createIdentity,
  defaultDeviceName,
  detectPlatform,
  keyFingerprint,
  type Identity,
  type Platform,
} from "./identity";
import { PairingSession, type PairingState } from "./pairing";
import { SyncPeer, type ControlFrame, type LinkState } from "./peer";
import { isOfferer } from "./peerLogic";
import type { LinkPath } from "./peerLogic";
import { SyncSignal, type ServerState, type SocketLike } from "./signal";
import { onSpeedReply, runSpeedTest, SpeedTestReceiver, type SpeedResult } from "./speedTest";

export type { SpeedResult };

export interface DeviceView {
  deviceId: string;
  name: string;
  platform: Platform;
  trustedAt: number;
  lastSeenAt: number | null;
  /** Listed by the server as online, or reachable right now over an open link. */
  online: boolean;
  link: LinkState;
  path: LinkPath | null;
  rttMs: number | null;
  /** Online for STALL_AFTER_MS without a link: something in between is blocking it. Still retrying. */
  stalled: boolean;
}

export interface SyncSnapshot {
  /** "error": startup failed (storage or lock); the engine is not running. */
  status: "starting" | "other-tab" | "ready" | "unsupported" | "error";
  server: ServerState;
  self: { deviceId: string; name: string; platform: Platform; fingerprint: string } | null;
  /** Sorted: connected first, then online, then by lastSeenAt (most recent first). */
  devices: DeviceView[];
  pairing: PairingState;
}

/** The subset of `navigator.locks.request` the client uses. */
export type LockFn = (
  name: string,
  opts: { ifAvailable?: boolean },
  cb: (lock: unknown | null) => Promise<void>,
) => Promise<void>;

export interface SyncClientOptions {
  db: SyncDb;
  signalUrl: string;
  origin: string;
  createSocket?: (url: string) => SocketLike;
  createPc?: () => RTCPeerConnection;
  /** Defaults to `navigator.locks.request`; without Web Locks the client runs unlocked. */
  lock?: LockFn;
  /** Defaults to checking `crypto.subtle`, `indexedDB` and `RTCPeerConnection`. */
  isSupported?: () => boolean;
  /** Adds the folder engine. It is started here; whoever makes it owns what it was given, such as its database. */
  createEngine?: (id: Identity) => Promise<SyncEngine>;
}

export const ENGINE_LOCK = "butterfly-sync-engine";
export const DEFAULT_SPEED_TEST_BYTES = 64 * 1024 * 1024;
export const MAX_NAME_LENGTH = 40;
/** lastSeenAt is refreshed this often for connected devices, and persisted at most this often. */
export const LAST_SEEN_PERSIST_MS = 60_000;
/** An online device we still can't link to after this long is shown as stalled. */
export const STALL_AFTER_MS = 20_000;

/** Frames kept per device while the folder engine is being created. */
const MAX_HELD_FRAMES = 1000;

const IDLE: PairingState = { phase: "idle" };

function defaultIsSupported(): boolean {
  return (
    typeof globalThis.crypto?.subtle !== "undefined" &&
    typeof indexedDB !== "undefined" &&
    typeof RTCPeerConnection !== "undefined"
  );
}

function defaultLock(): LockFn | null {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return null;
  return async (name, opts, cb) => {
    await locks.request(name, opts, cb as (l: Lock | null) => Promise<void>);
  };
}

function localPlatform(): Platform {
  if (typeof navigator === "undefined") return detectPlatform("");
  return detectPlatform(navigator.userAgent, {
    brave: "brave" in navigator,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

interface Entry {
  device: TrustedDevice;
  peer: SyncPeer;
  receiver: SpeedTestReceiver;
  unsub: () => void;
  wasConnected: boolean;
  lastPersistAt: number;
  persistPending: boolean;
  /** Runs while the device is online but not linked; `stalled` once it has fired. */
  stallTimer: ReturnType<typeof setTimeout> | null;
  stalled: boolean;
  /** Running speed tests; aborted when the link drops, the device is removed or the client stops. */
  speedTests: Set<AbortController>;
  /** What the device has said on this link before the folder engine was there. It says most of it only once. */
  held: ControlFrame[];
}

/**
 * Sync for one tab: identity, server connection, pairing, one SyncPeer per trusted device, and
 * the folder engine on top of them if `createEngine` is given. UI reads it through
 * `subscribe`/`getSnapshot` (useSyncExternalStore).
 */
export class SyncClient {
  private readonly opts: SyncClientOptions;
  private readonly listeners = new Set<() => void>();
  private readonly entries = new Map<string, Entry>();
  private readonly presence = new Set<string>();

  private snap: SyncSnapshot = { status: "starting", server: "offline", self: null, devices: [], pairing: IDLE };
  private status: SyncSnapshot["status"] = "starting";
  private server: ServerState = "offline";
  private identity: Identity | null = null;
  private fingerprint = "";
  private signal: SyncSignal | null = null;
  private pairing: PairingSession | null = null;
  private pairingUnsub: (() => void) | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private started: Promise<void> | null = null;
  private stopped = false;
  private stopping: Promise<void> = Promise.resolve();
  private releaseLock: (() => void) | null = null;
  private _engine: SyncEngine | null = null;
  /** The engine that gets the links and frames: from its creation on, so earlier than `engine`. */
  private attached: SyncEngine | null = null;
  private creatingEngine = false;
  /** Settles once the engine has started, or has failed and is stopped. Never rejects. */
  private engineBoot: Promise<void> | null = null;

  constructor(opts: SyncClientOptions) {
    this.opts = opts;
  }

  // ── store contract ─────────────────────────────────────────────────────

  getSnapshot = (): SyncSnapshot => this.snap;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  /** Null until it has started, if it could not start, and after `stop`. */
  get engine(): SyncEngine | null {
    return this._engine;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────

  /** Resolves once the client is ready, or reports "other-tab"/"unsupported". Not restartable after stop(). */
  start(): Promise<void> {
    this.started ??= this.boot();
    return this.started;
  }

  /** Everything ends at once; resolves when the folder engine no longer writes to its database and stores. */
  stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.teardown();
      this.changed();
    }
    return this.stopping;
  }

  private teardown(): void {
    const engineDone = this.stopEngine(); // while the links are still up
    if (this.tick) clearInterval(this.tick);
    this.tick = null;
    for (const e of this.entries.values()) {
      this.flushLastSeen(e, true);
      this.dropEntry(e);
    }
    this.entries.clear();
    this.presence.clear();
    this.pairingUnsub?.();
    this.pairing?.dispose();
    this.pairing = null;
    this.signal?.stop();
    this.signal = null;
    const release = this.releaseLock;
    this.releaseLock = null;
    // Another tab's engine must not start on the same files while this one still writes.
    if (engineDone) this.stopping = engineDone.then(() => release?.());
    else release?.();
    this.server = "offline";
  }

  /** Startup failed: release everything (including the lock) and report "error". */
  private startFailed(err: unknown): void {
    console.error("[sync] engine failed to start", err);
    this.stopped = true;
    this.teardown();
    this.status = "error";
    this.changed();
  }

  private async boot(): Promise<void> {
    if (!(this.opts.isSupported ?? defaultIsSupported)()) {
      this.status = "unsupported";
      this.changed();
      return;
    }
    try {
      const lock = this.opts.lock ?? defaultLock();
      if (lock) {
        const granted = await this.acquire(lock, true);
        if (this.stopped) return;
        if (!granted) {
          this.status = "other-tab";
          this.changed();
          // Take over in the background once the other tab lets go; a failure there shows as "error".
          void this.acquire(lock, false)
            .then((ok) => (ok && !this.stopped ? this.run() : undefined))
            .catch((err) => this.startFailed(err));
          return;
        }
      }
      await this.run();
    } catch (err) {
      this.startFailed(err);
      throw err;
    }
  }

  /** Resolves true once the lock is held (until stop()), false if `ifAvailable` and taken. */
  private acquire(lock: LockFn, ifAvailable: boolean): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      lock(ENGINE_LOCK, ifAvailable ? { ifAvailable: true } : {}, async (l) => {
        if (!l) return resolve(false);
        if (this.stopped) return resolve(false);
        resolve(true);
        await new Promise<void>((r) => (this.releaseLock = r));
      }).catch(reject);
    });
  }

  private async run(): Promise<void> {
    const { db } = this.opts;
    let identity = await db.getIdentity();
    if (!identity) {
      identity = await createIdentity(defaultDeviceName(localPlatform()), localPlatform());
      await db.putIdentity(identity);
    }
    const fingerprint = await keyFingerprint(identity.publicKeySpki);
    const devices = await db.listTrusted();
    if (this.stopped) return;

    this.identity = identity;
    this.fingerprint = fingerprint;
    const signal = new SyncSignal({
      url: this.opts.signalUrl,
      identity,
      getTrusted: () => [...this.entries.keys()],
      createSocket: this.opts.createSocket,
    });
    this.signal = signal;
    signal.on("state", (s) => this.onServerState(s));
    signal.on("presence", (ids) => this.onPresence(ids));
    signal.on("signal", ({ from, payload }) => {
      const e = this.entries.get(from);
      if (e) void e.peer.handleSignal(payload); // unknown or removed devices are ignored
    });
    signal.on("peer-up", ({ deviceId }) => this.onPeerUp(deviceId));
    for (const d of devices) this.addDevice(d);
    this.newPairing();
    this.tick = setInterval(() => this.onTick(), LAST_SEEN_PERSIST_MS);
    this.status = "ready";
    signal.start();
    this.changed();
    if (this.opts.createEngine) this.engineBoot = this.bootEngine(this.opts.createEngine, identity);
  }

  // ── folder engine ──────────────────────────────────────────────────────

  /** Nothing else waits for this, and a failure only means that there are no folders. */
  private async bootEngine(create: (id: Identity) => Promise<SyncEngine>, identity: Identity): Promise<void> {
    let engine: SyncEngine | null = null;
    this.creatingEngine = true;
    try {
      engine = await create(identity);
      if (!this.stopped) {
        this.attachEngine(engine);
        await engine.start();
      }
      if (!this.stopped) {
        this._engine = engine;
        return;
      }
    } catch (err) {
      console.error("[sync] the folder engine failed to start", err);
    }
    this.creatingEngine = false;
    this.attached = null;
    for (const e of this.entries.values()) e.held = [];
    await engine?.stop().catch((err) => console.error("[sync] the folder engine failed to stop", err));
  }

  private attachEngine(engine: SyncEngine): void {
    this.creatingEngine = false;
    this.attached = engine;
    for (const e of this.entries.values()) {
      this.linkEngine(e);
      for (const f of e.held.splice(0)) engine.onFrame(e.device.deviceId, f);
    }
  }

  /** Call when a link has come up: every link has its own channel, so each needs a PeerLink of its own. */
  private linkEngine({ device, peer }: Entry): void {
    const { channel } = peer;
    if (!channel) return;
    this.attached?.peerUp({
      peerId: device.deviceId,
      channel,
      send: (f) => {
        if (peer.channel !== channel) throw new Error("Sync link was replaced");
        peer.sendControl(f);
      },
    });
  }

  /** Null if there is nothing to wait for. An engine still to come has written nothing, and `bootEngine` stops it. */
  private stopEngine(): Promise<void> | null {
    if (!this.engineBoot || this.creatingEngine) return null;
    const engine = this.attached;
    this._engine = null;
    this.attached = null;
    return Promise.all([
      engine?.stop().catch((err) => console.error("[sync] the folder engine failed to stop", err)),
      this.engineBoot,
    ]).then(() => {});
  }

  // ── actions ────────────────────────────────────────────────────────────

  startInvite(): void {
    this.pairing?.startInvite();
  }
  joinLink(link: string): void {
    this.pairing?.join(link);
  }
  confirmPairing(): void {
    this.pairing?.confirm();
  }
  cancelPairing(): void {
    this.pairing?.cancel();
  }
  /** Back to idle after done/error (cancels anything in progress). */
  resetPairing(): void {
    if (!this.pairing) return;
    this.pairing.cancel();
    this.newPairing();
    this.changed();
  }

  /** "Try now" on a device that won't connect. Only one side can start a link; the other asks for it. */
  retryDevice(deviceId: string): void {
    const e = this.entries.get(deviceId);
    if (!e || !this.signal || !this.identity || e.peer.state === "connected") return;
    this.clearStall(e);
    if (isOfferer(this.identity.deviceId, deviceId)) {
      this.signal.wake();
      e.peer.restart();
    } else {
      this.signal.reconnect(); // the server announces us, and the other side starts over
    }
    this.changed();
  }

  /** The app is in front again, or the network came back: check everything now. */
  wake(): void {
    this.signal?.wake();
    for (const e of this.entries.values()) e.peer.wake();
  }

  async renameSelf(name: string): Promise<void> {
    const n = name.trim();
    if (n.length < 1 || n.length > MAX_NAME_LENGTH) {
      throw new RangeError(`Device name must be 1–${MAX_NAME_LENGTH} characters`);
    }
    const id = this.identity;
    if (!id) throw new Error("Sync is not running");
    // Mutated in place: the signal, pairing session and peers share this object. The server
    // learns the new name on the next registration (SyncSignal has no re-announce message).
    id.name = n;
    this.changed();
    await this.opts.db.putIdentity(id);
  }

  async removeDevice(deviceId: string): Promise<void> {
    const e = this.entries.get(deviceId);
    if (!e) return;
    await this.opts.db.removeTrusted(deviceId); // stored first: a failed write leaves everything as it was
    if (this.entries.get(deviceId) !== e) return; // removed or re-paired meanwhile
    this.dropEntry(e);
    this.entries.delete(deviceId);
    this.presence.delete(deviceId);
    this.signal?.updateTrust();
    this.changed();
  }

  /** `opts.signal` lets the caller cancel; the client also aborts on link loss, removal and stop. */
  runSpeedTest(
    deviceId: string,
    bytes = DEFAULT_SPEED_TEST_BYTES,
    onProgress?: (sent: number) => void,
    opts: { signal?: AbortSignal } = {},
  ): Promise<SpeedResult> {
    const e = this.entries.get(deviceId);
    if (!e) return Promise.reject(new Error("That device isn't paired"));
    const ac = new AbortController();
    const outer = opts.signal;
    const onOuterAbort = () => ac.abort();
    if (outer?.aborted) ac.abort();
    else outer?.addEventListener("abort", onOuterAbort, { once: true });
    e.speedTests.add(ac);
    return runSpeedTest(e.peer, bytes, onProgress, { signal: ac.signal }).finally(() => {
      e.speedTests.delete(ac);
      outer?.removeEventListener("abort", onOuterAbort);
    });
  }

  // ── devices ────────────────────────────────────────────────────────────

  private addDevice(d: TrustedDevice): void {
    const id = this.identity!;
    const signal = this.signal!;
    const deviceId = d.deviceId;
    const peer = new SyncPeer({
      identity: id,
      remote: d,
      signal,
      createPc: this.opts.createPc,
      onFrame: (f) => this.onFrame(deviceId, f),
      onChunk: (s, p) => {
        if (!this.entries.get(deviceId)?.receiver.onChunk(s, p)) this.attached?.onChunk(deviceId, s, p);
      },
    });
    const receiver = new SpeedTestReceiver((f) => peer.sendControl(f));
    const entry: Entry = {
      device: { ...d },
      peer,
      receiver,
      unsub: () => {},
      wasConnected: false,
      lastPersistAt: 0,
      persistPending: false,
      stallTimer: null,
      stalled: false,
      speedTests: new Set(),
      held: [],
    };
    entry.unsub = peer.onChange(() => this.onPeerChange(entry));
    this.entries.set(deviceId, entry);
    if (this.presence.has(deviceId)) peer.setOnline(true);
  }

  private async onTrusted(d: TrustedDevice): Promise<void> {
    await this.opts.db.putTrusted(d);
    if (this.stopped || !this.identity) return;
    const old = this.entries.get(d.deviceId);
    if (old) {
      // Re-paired: the stored key may have changed, so start from a fresh peer.
      this.entries.delete(d.deviceId);
      this.dropEntry(old);
    }
    this.addDevice(d);
    this.signal?.updateTrust();
    this.changed();
  }

  private onFrame(deviceId: string, f: ControlFrame): void {
    const e = this.entries.get(deviceId);
    if (!e) return;
    if (e.receiver.onFrame(f)) return;
    if (onSpeedReply(e.peer, f)) return;
    if (this.attached) {
      this.attached.onFrame(deviceId, f); // frames it doesn't know either are ignored
    } else if (this.creatingEngine) {
      if (e.held.length < MAX_HELD_FRAMES) e.held.push(f);
      else console.error(`[sync] too many frames from ${deviceId} before the folder engine started; dropping ${f.t}`);
    }
  }

  private onPeerChange(e: Entry): void {
    if (this.entries.get(e.device.deviceId) !== e) return;
    const connected = e.peer.state === "connected";
    if (connected !== e.wasConnected) {
      e.wasConnected = connected;
      if (connected) {
        this.linkEngine(e);
      } else {
        e.receiver.reset();
        this.abortSpeedTests(e);
        e.held = [];
        this.attached?.peerDown(e.device.deviceId);
      }
      this.touch(e);
    }
    this.changed();
  }

  private onServerState(s: ServerState): void {
    this.server = s;
    if (s !== "online" && this.presence.size > 0) {
      // We can't see presence without the server; open links stay up regardless.
      for (const e of this.entries.values()) {
        if (this.presence.has(e.device.deviceId)) this.touch(e);
        e.peer.setOnline(false);
      }
      this.presence.clear();
    }
    this.changed();
  }

  private onPresence(ids: string[]): void {
    const next = new Set(Array.isArray(ids) ? ids : []);
    for (const e of this.entries.values()) {
      const id = e.device.deviceId;
      const was = this.presence.has(id);
      const now = next.has(id);
      if (was === now) continue;
      if (now) this.presence.add(id);
      else {
        this.presence.delete(id);
        this.touch(e);
      }
      e.peer.setOnline(now);
    }
    this.changed();
  }

  /**
   * A trusted device just registered. That is presence too: record it first, so a later presence
   * list without it takes it offline (setOnline(false) cancels the offerer's retries) even if the
   * hub never listed it.
   */
  private onPeerUp(deviceId: string): void {
    const e = this.entries.get(deviceId);
    if (!e) return; // unknown or removed devices are ignored
    const was = this.presence.has(deviceId);
    this.presence.add(deviceId);
    e.peer.remoteUp();
    // remoteUp skips a connected link without marking the peer online; do it here, after remoteUp,
    // so an idle offerer starts exactly one attempt.
    if (!was) e.peer.setOnline(true);
    this.changed();
  }

  private onTick(): void {
    let any = false;
    for (const e of this.entries.values()) {
      if (e.peer.state === "connected") {
        this.touch(e);
        any = true;
      } else if (e.persistPending) {
        this.flushLastSeen(e, false);
      }
    }
    if (any) this.changed();
  }

  /** Mark the device as seen now; persist if the last write is at least a minute old. */
  private touch(e: Entry): void {
    e.device.lastSeenAt = Date.now();
    e.persistPending = true;
    this.flushLastSeen(e, false);
  }

  private flushLastSeen(e: Entry, force: boolean): void {
    if (!e.persistPending || this.entries.get(e.device.deviceId) !== e) return;
    const now = Date.now();
    if (!force && now - e.lastPersistAt < LAST_SEEN_PERSIST_MS) return;
    e.persistPending = false;
    e.lastPersistAt = now;
    this.opts.db.putTrusted({ ...e.device }).catch((err) => console.error("[sync] could not save last-seen time", err));
  }

  private abortSpeedTests(e: Entry): void {
    for (const ac of [...e.speedTests]) ac.abort();
    e.speedTests.clear();
  }

  /** Start, keep or clear the stall clock of every device to match its current state. */
  private trackStalls(): void {
    for (const e of this.entries.values()) {
      const waiting = this.presence.has(e.device.deviceId) && e.peer.state !== "connected";
      if (!waiting) this.clearStall(e);
      else if (!e.stalled) {
        e.stallTimer ??= setTimeout(() => {
          e.stallTimer = null;
          e.stalled = true;
          this.changed();
        }, STALL_AFTER_MS);
      }
    }
  }

  private clearStall(e: Entry): void {
    if (e.stallTimer) clearTimeout(e.stallTimer);
    e.stallTimer = null;
    e.stalled = false;
  }

  /** Stop everything for one device (the caller removes it from `entries`). */
  private dropEntry(e: Entry): void {
    e.unsub();
    this.abortSpeedTests(e);
    e.receiver.reset();
    this.clearStall(e);
    e.peer.close();
    // After the close: the engine ignores this for a channel that is still open.
    this.attached?.peerDown(e.device.deviceId);
  }

  // ── pairing ────────────────────────────────────────────────────────────

  private newPairing(): void {
    this.pairingUnsub?.();
    this.pairing?.dispose();
    this.pairing = new PairingSession({
      signal: this.signal!,
      identity: this.identity!,
      origin: this.opts.origin,
      onTrusted: (d) => this.onTrusted(d),
    });
    this.pairingUnsub = this.pairing.onChange(() => this.changed());
  }

  // ── snapshot ───────────────────────────────────────────────────────────

  private build(): SyncSnapshot {
    const id = this.identity;
    const self =
      id && this.status === "ready"
        ? { deviceId: id.deviceId, name: id.name, platform: id.platform, fingerprint: this.fingerprint }
        : null;
    const devices: DeviceView[] = [...this.entries.values()].map(({ device: d, peer, stalled }) => ({
      deviceId: d.deviceId,
      name: d.name,
      platform: d.platform,
      trustedAt: d.trustedAt,
      lastSeenAt: d.lastSeenAt,
      online: this.presence.has(d.deviceId) || peer.state === "connected",
      link: peer.state,
      path: peer.path,
      rttMs: peer.rttMs,
      stalled,
    }));
    devices.sort(
      (a, b) =>
        Number(b.link === "connected") - Number(a.link === "connected") ||
        Number(b.online) - Number(a.online) ||
        (b.lastSeenAt ?? -1) - (a.lastSeenAt ?? -1) ||
        a.name.localeCompare(b.name) ||
        (a.deviceId < b.deviceId ? -1 : 1),
    );
    return {
      status: this.status,
      server: this.server,
      self,
      devices,
      pairing: this.pairing?.state ?? IDLE,
    };
  }

  /** Rebuild the snapshot; notify only if something visible changed. */
  private changed(): void {
    this.trackStalls();
    const next = this.build();
    const prev = this.snap;
    if (
      next.status === prev.status &&
      next.server === prev.server &&
      next.pairing === prev.pairing &&
      JSON.stringify(next.self) === JSON.stringify(prev.self) &&
      JSON.stringify(next.devices) === JSON.stringify(prev.devices)
    ) {
      return;
    }
    this.snap = next;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (err) {
        console.error("[sync] SyncClient listener threw", err);
      }
    }
  }
}
