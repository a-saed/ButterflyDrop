import { createPeerConnection } from "@/lib/webrtc/config";
import type { Channel } from "./channel";
import type { TrustedDevice } from "./db";
import { randomB64url } from "./encoding";
import type { Identity } from "./identity";
import {
  classifyPath,
  isOfferer,
  nextBackoffMs,
  openSignal,
  sealSignal,
  selectedCandidatePair,
  type LinkPath,
  type SignalBody,
} from "./peerLogic";
import type { SyncSignal } from "./signal";
import {
  decodeControl,
  encodeControl,
  KIND_CHUNK,
  KIND_CONTROL,
  ProtocolVersionError,
  Reassembler,
} from "../engine/frames";

export type LinkState = "idle" | "connecting" | "connected";
export type ControlFrame = { t: string } & Record<string, unknown>;

export const PING_INTERVAL_MS = 20_000;
export const PONG_TIMEOUT_MS = 15_000;
/** PONG timeout when the app comes back to the foreground: someone is waiting. */
export const WAKE_PONG_TIMEOUT_MS = 5_000;
export const STATS_INTERVAL_MS = 10_000;
/** An attempt that hasn't opened its DataChannel by then is abandoned (and retried by the offerer). */
export const CONNECT_TIMEOUT_MS = 30_000;
/** A `remoteUp` this soon after the attempt the previous one started is ignored (peer-up flood). */
export const REMOTE_UP_COALESCE_MS = 1_000;
/**
 * An attempt that has the answer is spared by `remoteUp` only this long: younger, a peer-up most
 * likely means just the remote's socket reconnected; older and still not open, the answering
 * page is probably gone (reload), so start over instead of waiting out CONNECT_TIMEOUT_MS.
 */
export const ANSWERED_ATTEMPT_GRACE_MS = 3_000;
/**
 * All control frames (PING/PONG/BYE and callers' frames) share stream 0. That is safe because a
 * control message's pieces are sent back-to-back synchronously on an ordered channel, so two
 * control messages can never interleave. Chunk data uses the caller's streamId.
 */
const CONTROL_STREAM = 0;
const MAX_PENDING_ICE = 100;
/** Offers already accepted; a replayed old offer must not replace a live connection. */
const MAX_SEEN_CONN_IDS = 32;

export interface SyncPeerOptions {
  identity: Identity;
  remote: TrustedDevice;
  signal: Pick<SyncSignal, "sendSignal">;
  createPc?: () => RTCPeerConnection;
  onFrame: (f: ControlFrame) => void;
  onChunk?: (streamId: number, payload: Uint8Array) => void;
}

interface Conn {
  id: string;
  /** Date.now() when the attempt began. */
  startedAt: number;
  pc: RTCPeerConnection;
  dc: Channel | null;
  remoteRequested: boolean;
  /**
   * Local ICE gathered before our offer/answer was enqueued. Candidates (pooled ones especially)
   * can fire before setLocalDescription resolves; sent first, they'd reach a peer with no
   * connection for this connId yet and be dropped.
   */
  iceOut: SignalBody[] | null;
  remoteSet: boolean;
  pendingIce: RTCIceCandidateInit[];
  /** Outgoing signals are sealed and sent strictly in order. */
  out: Promise<void>;
  detach: (() => void) | null;
}

type Timer = ReturnType<typeof setTimeout>;

/**
 * One WebRTC link to one trusted device. Every SDP/ICE payload is signed on the way out and
 * verified against the stored key on the way in; every async continuation re-checks that its
 * connection is still the current one before touching state.
 */
export class SyncPeer {
  private readonly opts: SyncPeerOptions;
  private readonly offerer: boolean;
  private readonly createPc: () => RTCPeerConnection;
  private readonly reassembler = new Reassembler();
  private readonly listeners = new Set<() => void>();
  private readonly seenConnIds: string[] = [];
  private inbound: Promise<void> = Promise.resolve();

  private conn: Conn | null = null;
  private _state: LinkState = "idle";
  private _path: LinkPath | null = null;
  private _rttMs: number | null = null;
  private _protocolMismatch = false;
  private pingRttMs: number | null = null;
  private online = false;
  private closed = false;
  private attempt = 0;
  /** When the last attempt/link failed (for presence-flap backoff). */
  private lastFailureAt: number | null = null;
  /** When `remoteUp` last started an attempt (for coalescing a peer-up flood). */
  private lastRemoteUpAt: number | null = null;

  private retryTimer: Timer | null = null;
  private connectTimer: Timer | null = null;
  private pongTimer: Timer | null = null;
  /** Removes awaitPong's listener; tied to `pongTimer`. */
  private stopDrainWatch: (() => void) | null = null;
  /** Re-checks an answered attempt spared by `remoteUp` once its grace ends. */
  private graceTimer: Timer | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: SyncPeerOptions) {
    this.opts = opts;
    this.offerer = isOfferer(opts.identity.deviceId, opts.remote.deviceId);
    // No candidate pool: with one, Chromium's answering side now and then gathers no candidates at
    // all (5 of 51 pairings, 0 of 56 without), and the link only comes up after CONNECT_TIMEOUT_MS.
    this.createPc = opts.createPc ?? (() => createPeerConnection({ iceCandidatePoolSize: 0 }));
  }

  get state(): LinkState {
    return this._state;
  }
  get path(): LinkPath | null {
    return this._path;
  }
  get rttMs(): number | null {
    return this._rttMs;
  }
  /** The other device speaks a different frame version ("update the app on <device>"). */
  get protocolMismatch(): boolean {
    return this._protocolMismatch;
  }
  get channel(): Channel | null {
    return this._state === "connected" ? (this.conn?.dc ?? null) : null;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /**
   * Presence. Coming online starts an attempt (offerer only) — including once after a protocol
   * mismatch, since a device reappearing has usually reloaded. Going offline cancels retries but
   * never closes an open channel.
   */
  setOnline(online: boolean): void {
    if (this.closed) return;
    const was = this.online;
    this.online = online;
    if (!online) {
      this.clearRetry();
      return;
    }
    if (was || !this.offerer || this.conn || this.retryTimer) return;
    // A presence flap right after a failure waits out the backoff instead of retrying back-to-back.
    const recent = this.lastFailureAt !== null && Date.now() - this.lastFailureAt < nextBackoffMs(this.attempt);
    if (recent) this.scheduleRetry();
    else this.connect();
  }

  /**
   * The server says this device just (re-)registered. An offer we sent while it had no socket was
   * dropped, so (offerer only) abandon an attempt that has no answer yet and start over now, with
   * the backoff reset. Left alone: a connected link, an attempt younger than
   * ANSWERED_ATTEMPT_GRACE_MS that already has the answer (its offer got through; let it finish, but
   * replace it if it still isn't open when the grace ends), and any
   * peer-up within REMOTE_UP_COALESCE_MS of the attempt the previous one started. The answerer
   * waits for the offer.
   */
  remoteUp(): void {
    if (this.closed || !this.offerer || this._state === "connected") return;
    this.online = true; // it registered, so it is reachable through the server
    const c = this.conn;
    const now = Date.now();
    if (c?.remoteRequested && now - c.startedAt < ANSWERED_ATTEMPT_GRACE_MS) {
      // teardown() clears this timer, so it only ever fires for `c`.
      this.graceTimer ??= setTimeout(() => {
        this.graceTimer = null;
        if (this.online) this.remoteUp();
      }, c.startedAt + ANSWERED_ATTEMPT_GRACE_MS - now);
      return;
    }
    const recent = this.lastRemoteUpAt !== null && now - this.lastRemoteUpAt < REMOTE_UP_COALESCE_MS;
    if (recent && (c || this.retryTimer)) return; // that attempt (or its retry) is still on its way
    this.lastRemoteUpAt = now;
    // The pending backoff timer must go: connect() forgets it without cancelling it, and it would
    // later start a stray attempt (even after the device has gone offline).
    this.clearRetry();
    this.attempt = 0;
    this.lastFailureAt = null;
    if (c) this.teardown(c, false);
    this.connect();
  }

  /** The user asked to try again: (offerer only) start over now, whatever is in progress. */
  restart(): void {
    if (this.closed || !this.offerer || !this.online || this._state === "connected") return;
    this.clearRetry();
    this.attempt = 0;
    this.lastFailureAt = null;
    if (this.conn) this.teardown(this.conn, false);
    this.connect();
  }

  /** The app is in front again: check an open link now, and don't sit out a backoff. */
  wake(): void {
    if (this.closed) return;
    const c = this.conn;
    if (c && this._state === "connected") {
      this.clearTimer("pongTimer");
      this.ping(c, WAKE_PONG_TIMEOUT_MS);
    } else if (!c && this.retryTimer) {
      this.restart();
    }
  }

  /** Feed a `sync-signal` payload from this peer. Verification is serialized so ICE never overtakes its offer. */
  handleSignal(env: unknown): Promise<void> {
    const run = this.inbound.then(async () => {
      if (this.closed) return;
      const body = await openSignal(this.opts.remote, this.opts.identity.deviceId, env);
      if (body && !this.closed) this.dispatch(body);
    });
    this.inbound = run.catch((err) => console.error("[sync] signal handling failed", err));
    return this.inbound;
  }

  /** Throws if the link isn't open or the channel's send() throws. */
  sendControl(frame: ControlFrame): void {
    const c = this.conn;
    if (!c || this._state !== "connected") throw new Error("Sync link is not connected");
    this.sendFrame(c, frame);
  }

  /** Permanent: trust removed or engine disposed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearRetry();
    const c = this.conn;
    if (!c) return;
    if (this._state === "connected") {
      try {
        this.sendFrame(c, { t: "BYE", reason: "closed" });
      } catch {
        // best effort: the link is going down either way
      }
    }
    this.teardown(c, false);
  }

  // ── connection lifecycle ────────────────────────────────────────────────

  private connect(): void {
    this.retryTimer = null;
    if (this.closed || !this.offerer || this.conn) return;
    let c: Conn;
    try {
      c = this.open(randomB64url(9));
    } catch (err) {
      console.error("[sync] could not create a peer connection", err);
      this.scheduleRetry();
      return;
    }
    try {
      this.attachChannel(c, c.pc.createDataChannel("sync", { ordered: true }));
    } catch (err) {
      console.error("[sync] could not create the data channel", err);
      this.teardown(c);
      return;
    }
    void this.makeOffer(c);
  }

  private open(id: string): Conn {
    const pc = this.createPc();
    const c: Conn = {
      id,
      startedAt: Date.now(),
      pc,
      dc: null,
      remoteRequested: false,
      iceOut: [],
      remoteSet: false,
      pendingIce: [],
      out: Promise.resolve(),
      detach: null,
    };
    this.conn = c;
    pc.onicecandidate = (e) => {
      if (this.conn !== c) return;
      const k = e.candidate;
      const candidate = k
        ? { candidate: k.candidate, sdpMid: k.sdpMid, sdpMLineIndex: k.sdpMLineIndex, usernameFragment: k.usernameFragment }
        : null;
      const body: SignalBody = { kind: "ice", connId: c.id, candidate };
      if (c.iceOut) c.iceOut.push(body);
      else this.sendBody(c, body);
    };
    pc.onconnectionstatechange = () => {
      if (this.conn !== c) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") this.teardown(c);
    };
    pc.ondatachannel = (e) => {
      if (this.conn !== c) return;
      if (c.dc || e.channel.label !== "sync") {
        e.channel.close();
        return;
      }
      this.attachChannel(c, e.channel);
    };
    this.clearTimer("connectTimer");
    this.connectTimer = setTimeout(() => {
      if (this.conn === c && this._state !== "connected") this.teardown(c);
    }, CONNECT_TIMEOUT_MS);
    this.setState("connecting");
    return c;
  }

  private async makeOffer(c: Conn): Promise<void> {
    try {
      const offer = await c.pc.createOffer();
      if (this.conn !== c) return;
      await c.pc.setLocalDescription(offer);
      if (this.conn !== c) return;
      this.sendDescription(c, { kind: "offer", connId: c.id, sdp: offer.sdp ?? "" });
    } catch (err) {
      this.failed(c, "offer", err);
    }
  }

  private async acceptOffer(c: Conn, sdp: string): Promise<void> {
    try {
      await c.pc.setRemoteDescription({ type: "offer", sdp });
      if (this.conn !== c) return;
      this.flushIce(c);
      const answer = await c.pc.createAnswer();
      if (this.conn !== c) return;
      await c.pc.setLocalDescription(answer);
      if (this.conn !== c) return;
      this.sendDescription(c, { kind: "answer", connId: c.id, sdp: answer.sdp ?? "" });
    } catch (err) {
      this.failed(c, "answer", err);
    }
  }

  private async acceptAnswer(c: Conn, sdp: string): Promise<void> {
    try {
      await c.pc.setRemoteDescription({ type: "answer", sdp });
      if (this.conn !== c) return;
      this.flushIce(c);
    } catch (err) {
      this.failed(c, "answer", err);
    }
  }

  private failed(c: Conn, what: string, err: unknown): void {
    if (this.conn !== c) return; // a stale attempt failing after it was replaced is expected
    console.warn(`[sync] ${what} failed`, err);
    this.teardown(c);
  }

  private dispatch(body: SignalBody): void {
    const c = this.conn;
    switch (body.kind) {
      case "offer": {
        if (this.offerer) return; // roles are fixed; the answerer never initiates
        if (c?.id === body.connId || this.seenConnIds.includes(body.connId)) return;
        this.seenConnIds.push(body.connId);
        if (this.seenConnIds.length > MAX_SEEN_CONN_IDS) this.seenConnIds.shift();
        if (c) this.teardown(c, false);
        let next: Conn;
        try {
          next = this.open(body.connId);
        } catch (err) {
          console.error("[sync] could not create a peer connection", err);
          return;
        }
        void this.acceptOffer(next, body.sdp);
        return;
      }
      case "answer":
        if (!this.offerer || !c || c.id !== body.connId || c.remoteRequested) return;
        c.remoteRequested = true;
        void this.acceptAnswer(c, body.sdp);
        return;
      case "ice":
        if (!c || c.id !== body.connId || !body.candidate) return;
        if (!c.remoteSet) {
          if (c.pendingIce.length < MAX_PENDING_ICE) c.pendingIce.push(body.candidate);
          return;
        }
        c.pc.addIceCandidate(body.candidate).catch(() => {}); // one bad candidate isn't fatal
        return;
    }
  }

  private flushIce(c: Conn): void {
    c.remoteSet = true;
    for (const k of c.pendingIce.splice(0)) c.pc.addIceCandidate(k).catch(() => {});
  }

  /** The description goes out first, then any ICE gathered while it was being set. */
  private sendDescription(c: Conn, body: SignalBody): void {
    this.sendBody(c, body);
    const held = c.iceOut ?? [];
    c.iceOut = null;
    for (const ice of held) this.sendBody(c, ice);
  }

  private sendBody(c: Conn, body: SignalBody): void {
    const { identity, remote, signal } = this.opts;
    c.out = c.out
      .then(async () => {
        if (this.conn !== c) return;
        const env = await sealSignal(identity, remote.deviceId, body);
        if (this.conn !== c) return;
        signal.sendSignal(remote.deviceId, env);
      })
      .catch((err) => this.failed(c, "signal", err));
  }

  /** Idempotent per connection; `retry` only matters on the offerer. */
  private teardown(c: Conn, retry = true): void {
    if (this.conn !== c) return;
    this.conn = null;
    this.clearLinkTimers();
    this.reassembler.clear();
    c.detach?.();
    c.pc.onicecandidate = null;
    c.pc.onconnectionstatechange = null;
    c.pc.ondatachannel = null;
    try {
      c.dc?.close();
    } catch {
      // already closed
    }
    try {
      c.pc.close();
    } catch {
      // already closed
    }
    this._path = null;
    this._rttMs = null;
    this.pingRttMs = null;
    this._state = "idle";
    if (retry) this.lastFailureAt = Date.now();
    if (retry && !this._protocolMismatch) this.scheduleRetry();
    this.emit();
  }

  private scheduleRetry(): void {
    if (this.closed || !this.offerer || !this.online || this.retryTimer || this.conn) return;
    this.retryTimer = setTimeout(() => this.connect(), nextBackoffMs(this.attempt++));
  }

  // ── data channel ───────────────────────────────────────────────────────

  private attachChannel(c: Conn, raw: RTCDataChannel): void {
    raw.binaryType = "arraybuffer";
    const dc = raw as unknown as Channel;
    c.dc = dc;
    const onOpen = () => this.onOpen(c);
    const onClose = () => this.teardown(c);
    const onMessage = (e?: { data: ArrayBuffer }) => this.onMessage(c, e?.data);
    dc.addEventListener("open", onOpen);
    dc.addEventListener("close", onClose);
    dc.addEventListener("message", onMessage);
    c.detach = () => {
      dc.removeEventListener("open", onOpen);
      dc.removeEventListener("close", onClose);
      dc.removeEventListener("message", onMessage);
    };
    if (dc.readyState === "open") onOpen();
  }

  private onOpen(c: Conn): void {
    if (this.conn !== c || this._state === "connected") return;
    this.clearTimer("connectTimer");
    this.attempt = 0;
    this.lastFailureAt = null;
    this._protocolMismatch = false;
    this.setState("connected");
    void this.readStats(c);
    this.statsTimer = setInterval(() => void this.readStats(c), STATS_INTERVAL_MS);
    this.pingTimer = setInterval(() => this.ping(c), PING_INTERVAL_MS);
  }

  private onMessage(c: Conn, data: unknown): void {
    if (this.conn !== c) return;
    // Any data proves the link is alive; a PONG can be stuck behind the other side's bulk data.
    this.clearTimer("pongTimer");
    if (!(data instanceof ArrayBuffer)) {
      this.teardown(c); // we never send strings: malformed peer data
      return;
    }
    let msg: ReturnType<Reassembler["push"]>;
    try {
      msg = this.reassembler.push(data);
    } catch (err) {
      if (err instanceof ProtocolVersionError) this.protocolFail(c);
      else this.teardown(c);
      return;
    }
    if (!msg) return;
    if (msg.kind === KIND_CHUNK) {
      const { streamId, payload } = msg;
      this.deliver(() => this.opts.onChunk?.(streamId, payload));
      return;
    }
    if (msg.kind !== KIND_CONTROL) return; // unknown kinds within v2 are ignored
    let frame: ControlFrame;
    try {
      frame = decodeControl(msg.payload);
    } catch {
      this.teardown(c);
      return;
    }
    switch (frame.t) {
      case "PING":
        try {
          this.sendFrame(c, { t: "PONG", at: frame.at });
        } catch {
          this.teardown(c);
        }
        return;
      case "PONG":
        if (typeof frame.at === "number") this.pingRttMs = Math.max(0, Date.now() - frame.at);
        return;
      case "BYE":
        if (frame.reason === "protocol") this._protocolMismatch = true;
        this.teardown(c);
        return;
      default:
        this.deliver(() => this.opts.onFrame(frame));
    }
  }

  private protocolFail(c: Conn): void {
    this._protocolMismatch = true;
    try {
      // Best effort: the other side detects the mismatch from our frames' version byte anyway.
      this.sendFrame(c, { t: "BYE", reason: "protocol" });
    } catch {
      // link may already be unusable
    }
    this.teardown(c, false);
  }

  private ping(c: Conn, timeoutMs = PONG_TIMEOUT_MS): void {
    if (this.conn !== c || this.pongTimer) return;
    const queued = c.dc?.bufferedAmount ?? 0; // without the PING itself, which even a dead link swallows
    try {
      this.sendFrame(c, { t: "PING", at: Date.now() });
    } catch {
      this.teardown(c);
      return;
    }
    this.awaitPong(c, timeoutMs, queued);
  }

  /**
   * On a slow link our PING waits behind up to 1 MiB of queued data, so a silent link that is still
   * draining that queue gets another round instead of being dropped mid-transfer.
   */
  private awaitPong(c: Conn, timeoutMs: number, queued: number): void {
    let drained = false;
    const onLow = () => void (drained = true);
    c.dc?.addEventListener("bufferedamountlow", onLow);
    const stop = () => c.dc?.removeEventListener("bufferedamountlow", onLow);
    this.stopDrainWatch?.();
    this.stopDrainWatch = stop;
    this.pongTimer = setTimeout(() => {
      this.clearTimer("pongTimer");
      const left = c.dc?.bufferedAmount ?? 0;
      // With nothing queued before it, the PING's own departure is all that could have drained.
      if (queued > 0 && (drained || left < queued)) this.awaitPong(c, timeoutMs, left);
      else this.teardown(c);
    }, timeoutMs);
  }

  private async readStats(c: Conn): Promise<void> {
    let report: RTCStatsReport;
    try {
      report = await c.pc.getStats();
    } catch {
      return; // keep the last reading
    }
    if (this.conn !== c || this._state !== "connected") return;
    const stats = [...report.values()] as { id: string; type: string; [k: string]: unknown }[];
    const path = classifyPath(stats);
    const rtt = selectedCandidatePair(stats)?.currentRoundTripTime;
    const rttMs = typeof rtt === "number" ? Math.round(rtt * 1000) : this.pingRttMs;
    if (path === this._path && rttMs === this._rttMs) return;
    this._path = path;
    this._rttMs = rttMs;
    this.emit();
  }

  private sendFrame(c: Conn, frame: ControlFrame): void {
    const dc = c.dc;
    if (!dc || dc.readyState !== "open") throw new Error("Sync link is not open");
    for (const piece of encodeControl(frame, CONTROL_STREAM)) dc.send(piece);
  }

  // ── plumbing ───────────────────────────────────────────────────────────

  private deliver(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      console.error("[sync] frame handler threw", err);
    }
  }

  private setState(s: LinkState): void {
    if (this._state === s) return;
    this._state = s;
    this.emit();
  }

  private emit(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (err) {
        console.error("[sync] SyncPeer listener threw", err);
      }
    }
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private clearTimer(k: "connectTimer" | "pongTimer" | "graceTimer"): void {
    const t = this[k];
    if (t) clearTimeout(t);
    this[k] = null;
    if (k !== "pongTimer") return;
    this.stopDrainWatch?.();
    this.stopDrainWatch = null;
  }

  private clearLinkTimers(): void {
    this.clearTimer("connectTimer");
    this.clearTimer("pongTimer");
    this.clearTimer("graceTimer");
    if (this.statsTimer) clearInterval(this.statsTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.statsTimer = this.pingTimer = null;
  }
}
