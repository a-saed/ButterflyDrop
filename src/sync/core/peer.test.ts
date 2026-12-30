import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real config module touches `window`/`fetch` at import time; SyncPeer tests always inject createPc.
const { createPeerConnection } = vi.hoisted(() => ({
  createPeerConnection: vi.fn<(override?: Partial<RTCConfiguration>) => RTCPeerConnection>(() => {
    throw new Error("tests must inject createPc");
  }),
}));
vi.mock("@/lib/webrtc/config", () => ({ createPeerConnection }));

import { SyncPeer } from "./peer";
import { createIdentity, type Identity, type Platform } from "./identity";
import type { TrustedDevice } from "./db";
import type { SyncSignal } from "./signal";
import { createFakeRtcNetwork, statsFor, type FakeRtcNetwork } from "../testing/fakePeerConnection";
import { encodePieces, KIND_CHUNK, KIND_CONTROL, PROTOCOL_VERSION } from "../engine/frames";

const platform: Platform = { os: "linux", browser: "chrome", form: "desktop" };
const realImmediate = setImmediate;
const realNow = performance.now.bind(performance);

/**
 * Run fake timers that are due now plus real WebCrypto work (it resolves off the fake clock),
 * without advancing fake time. With a condition: until it holds (≤ 3 s real time). Without:
 * for 25 ms real time, enough for any pending sign/verify to land.
 */
async function settle(cond?: () => boolean): Promise<void> {
  const end = realNow() + (cond ? 3000 : 25);
  while (realNow() < end) {
    if (cond?.()) return;
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((r) => realImmediate(r));
  }
  if (cond && !cond()) throw new Error("settle: condition not met");
}

const trusted = (i: Identity): TrustedDevice => ({
  deviceId: i.deviceId,
  publicKeySpki: i.publicKeySpki,
  name: i.name,
  platform,
  trustedAt: 0,
  lastSeenAt: null,
});

interface Routed {
  from: string;
  to: string;
  env: { body: { kind: string; connId: string } };
}

function makeRouter() {
  const peers = new Map<string, SyncPeer>();
  const log: Routed[] = [];
  let drop: ((m: Routed) => boolean) | null = null;
  const held: Routed[] = [];
  const deliver = (m: Routed) => queueMicrotask(() => void peers.get(m.to)?.handleSignal(m.env));
  return {
    peers,
    log,
    held,
    setDrop(fn: ((m: Routed) => boolean) | null) {
      drop = fn;
    },
    deliver,
    signal(from: string): SyncSignal {
      return {
        sendSignal(to: string, payload: unknown) {
          const m: Routed = { from, to, env: JSON.parse(JSON.stringify(payload)) };
          log.push(m);
          if (drop?.(m)) held.push(m);
          else deliver(m);
        },
      } as unknown as SyncSignal;
    },
  };
}

describe("SyncPeer", () => {
  let a: Identity; // offerer (smaller deviceId)
  let b: Identity;
  beforeAll(async () => {
    const ids = await Promise.all([createIdentity("A", platform), createIdentity("B", platform)]);
    ids.sort((x, y) => (x.deviceId < y.deviceId ? -1 : 1));
    [a, b] = ids;
  });

  let net: FakeRtcNetwork;
  let router: ReturnType<typeof makeRouter>;
  let pa: SyncPeer;
  let pb: SyncPeer;
  let framesA: Record<string, unknown>[];
  let framesB: Record<string, unknown>[];
  let chunksB: [number, Uint8Array][];

  beforeEach(() => {
    vi.useFakeTimers();
    net = createFakeRtcNetwork();
    router = makeRouter();
    framesA = [];
    framesB = [];
    chunksB = [];
    pa = new SyncPeer({
      identity: a,
      remote: trusted(b),
      signal: router.signal(a.deviceId),
      createPc: net.createPc,
      onFrame: (f) => framesA.push(f),
    });
    pb = new SyncPeer({
      identity: b,
      remote: trusted(a),
      signal: router.signal(b.deviceId),
      createPc: net.createPc,
      onFrame: (f) => framesB.push(f),
      onChunk: (s, p) => chunksB.push([s, p]),
    });
    router.peers.set(a.deviceId, pa);
    router.peers.set(b.deviceId, pb);
  });

  afterEach(() => {
    pa.close();
    pb.close();
    vi.useRealTimers();
  });

  const bothConnected = () => pa.state === "connected" && pb.state === "connected";
  async function connect() {
    pa.setOnline(true);
    pb.setOnline(true);
    await settle(bothConnected);
  }

  it("connects and exchanges a control frame", async () => {
    let changes = 0;
    pa.onChange(() => changes++);
    await connect();
    expect(changes).toBeGreaterThan(0);
    expect(net.pcs).toHaveLength(2);
    expect(net.pcs[0].dataChannelLabels).toEqual(["sync"]);

    pa.sendControl({ t: "HELLO", n: 1 });
    const big = "x".repeat(150_000); // spans three pieces
    pa.sendControl({ t: "BIG", s: big });
    await settle(() => framesB.length === 2);
    expect(framesB).toEqual([{ t: "HELLO", n: 1 }, { t: "BIG", s: big }]);

    pb.sendControl({ t: "BACK" });
    await settle(() => framesA.length === 1);
    expect(framesA).toEqual([{ t: "BACK" }]);

    for (const piece of encodePieces(KIND_CHUNK, 7, new Uint8Array([1, 2, 3]))) pa.channel!.send(piece);
    await settle(() => chunksB.length === 1);
    expect(chunksB[0][0]).toBe(7);
    expect([...chunksB[0][1]]).toEqual([1, 2, 3]);

    // default fake stats: host/host, 4 ms
    await settle(() => pa.path !== null);
    expect(pa.path).toBe("lan");
    expect(pa.rttMs).toBe(4);
  });

  it("delivers each side's ICE candidates to the other's PC", async () => {
    await connect();
    const [pcA, pcB] = net.pcs;
    // the fake surfaces one candidate per side before setLocalDescription resolves (like pooled ones)
    await settle(() => pcA.addedCandidates.length > 0 && pcB.addedCandidates.length > 0);
    expect(pcB.addedCandidates).toEqual([{ candidate: `candidate:fake ${pcA.id}`, sdpMid: "0", sdpMLineIndex: 0 }]);
    expect(pcA.addedCandidates).toEqual([{ candidate: `candidate:fake ${pcB.id}`, sdpMid: "0", sdpMLineIndex: 0 }]);
    // and the description always leads on the wire
    for (const from of [a.deviceId, b.deviceId]) {
      const kinds = router.log.filter((m) => m.from === from).map((m) => m.env.body.kind);
      expect(kinds[0]).toBe(from === a.deviceId ? "offer" : "answer");
    }
  });

  it("a presence flap right after a failure waits out the backoff", async () => {
    await connect();
    pa.setOnline(false);
    net.pcs[0].channelPair!.breakLink();
    await settle(() => pa.state === "idle");
    const n = net.pcs.length;
    pa.setOnline(true); // flap back within the 1 s window
    expect(net.pcs).toHaveLength(n);
    await vi.advanceTimersByTimeAsync(999);
    expect(net.pcs).toHaveLength(n);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.pcs).toHaveLength(n + 1);
    await settle(bothConnected);

    // after a clean idle (no recent failure) coming online connects at once
    pa.setOnline(false);
    net.pcs[n].channelPair!.breakLink();
    await settle(() => pa.state === "idle");
    await vi.advanceTimersByTimeAsync(5000);
    const m = net.pcs.length;
    pa.setOnline(true);
    expect(net.pcs).toHaveLength(m + 1);
  });

  it("only passes verified signals to the peer connection", async () => {
    pa.setOnline(true);
    await settle(() => router.log.some((m) => m.env.body.kind === "offer"));
    const offer = router.log.find((m) => m.env.body.kind === "offer")!;
    const fresh = makeRouter();
    const net2 = createFakeRtcNetwork();
    const other = new SyncPeer({
      identity: b,
      remote: trusted(a),
      signal: fresh.signal(b.deviceId),
      createPc: net2.createPc,
      onFrame: () => {},
    });
    const tampered = JSON.parse(JSON.stringify(offer.env));
    tampered.body.connId = "forged";
    await other.handleSignal(tampered);
    await other.handleSignal({ body: offer.env.body });
    await other.handleSignal("junk");
    expect(net2.pcs).toHaveLength(0);
    expect(other.state).toBe("idle");
    await other.handleSignal(offer.env);
    expect(net2.pcs).toHaveLength(1);
    other.close();
  });

  it("ignores signals for a stale connId", async () => {
    await connect();
    const firstOffer = router.log.find((m) => m.env.body.kind === "offer")!;
    const firstAnswer = router.log.find((m) => m.env.body.kind === "answer")!;
    const firstIce = router.log.filter((m) => m.env.body.kind === "ice");
    expect(firstIce.length).toBeGreaterThan(0);

    // Break the link; hold the answerer's next answer so the offerer sits in "connecting".
    router.setDrop((m) => m.env.body.kind === "answer");
    net.pcs[0].channelPair!.breakLink();
    await settle(() => pa.state === "idle" && pb.state === "idle");
    await vi.advanceTimersByTimeAsync(1000);
    await settle(() => router.held.length === 1);
    expect(pa.state).toBe("connecting");
    const pcCount = net.pcs.length;

    // A replayed answer from the old connection must not touch the new PC.
    router.deliver(firstAnswer);
    for (const m of firstIce) router.deliver(m);
    await settle();
    expect(pa.state).toBe("connecting");
    expect(net.pcs[pcCount - 2].remoteDescription).toBeNull();

    router.setDrop(null);
    router.deliver(router.held[0]);
    await settle(bothConnected);
    const channelA = pa.channel;
    const channelB = pb.channel;

    // A replayed old offer must not make the answerer replace its live PC.
    router.deliver(firstOffer);
    router.deliver(firstAnswer);
    for (const m of firstIce) router.deliver(m);
    await settle();
    expect(net.pcs).toHaveLength(pcCount);
    expect(bothConnected()).toBe(true);
    expect(pa.channel).toBe(channelA);
    expect(pb.channel).toBe(channelB);
  });

  it("retries with backoff after the link breaks", async () => {
    await connect();
    net.pcs[0].channelPair!.breakLink();
    await settle(() => pa.state === "idle");
    const t0 = Date.now();
    expect(net.pcs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(net.pcs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.pcs).toHaveLength(3);
    await settle(bothConnected);

    // attempt resets on connected; now make every connection fail and watch the delays grow.
    net.failConnections = true;
    const created: number[] = [];
    net.onCreate = () => created.push(Date.now() - t0);
    net.pcs[2].fail();
    await settle(() => pa.state === "idle");
    // each attempt creates the offerer's PC, then the answerer's, then both fail
    await vi.advanceTimersByTimeAsync(1000);
    await settle(() => pa.state === "idle" && created.length === 2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(created).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => pa.state === "idle" && created.length === 4);
    await vi.advanceTimersByTimeAsync(4000);
    await settle(() => created.length === 6);
    const offererStarts = created.filter((_, i) => i % 2 === 0);
    const gaps = offererStarts.slice(1).map((t, i) => t - offererStarts[i]);
    expect(gaps).toEqual([2000, 4000]);
    expect(pb.state).not.toBe("connected");
  });

  it("keepalive tears down after 15 s without PONG", async () => {
    await connect();
    // B goes silent: nothing it sends reaches A.
    vi.spyOn(pb.channel!, "send").mockImplementation(() => {});
    const start = Date.now();
    await vi.advanceTimersByTimeAsync(20_000 + 15_000 - 1);
    expect(Date.now() - start).toBe(34_999);
    expect(pa.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(1);
    expect(pa.state).toBe("idle");
  });

  it("keepalive: any data from the other side proves the link is alive", async () => {
    await connect();
    const b = pb.channel!;
    (pb as unknown as { ping(): void }).ping = () => {}; // its PINGs would be swallowed below too
    const send = b.send.bind(b);
    // B's PONG is stuck behind its bulk data, but chunks keep arriving.
    vi.spyOn(b, "send").mockImplementation((d) => void (new Uint8Array(d)[1] === KIND_CHUNK && send(d)));
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      for (const p of encodePieces(KIND_CHUNK, 7, new Uint8Array(10))) b.send(p);
      await settle();
    }
    expect(pa.state).toBe("connected");
  });

  it("keepalive: a slow link that is still draining our data isn't dropped", async () => {
    await connect();
    vi.spyOn(pb.channel!, "send").mockImplementation(() => {});
    (pb as unknown as { ping(): void }).ping = () => {}; // B is receiving our data, so it has no doubts
    const ch = pa.channel! as unknown as { bufferedAmount: number };
    ch.bufferedAmount = 1_000_000;
    await vi.advanceTimersByTimeAsync(20_000);
    ch.bufferedAmount = 500_000; // the PING is still queued behind this
    await vi.advanceTimersByTimeAsync(15_000);
    expect(pa.state).toBe("connected");
    await vi.advanceTimersByTimeAsync(15_000); // nothing drained this time
    expect(pa.state).toBe("idle");
  });

  it("wake() finds a dead link within 5 s and keeps a healthy one", async () => {
    await connect();
    pa.wake();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pa.state).toBe("connected");
    vi.spyOn(pb.channel!, "send").mockImplementation(() => {});
    pa.wake();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pa.state).toBe("idle");
  });

  it("keepalive keeps a healthy link up", async () => {
    await connect();
    const channel = pa.channel;
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
    }
    expect(bothConnected()).toBe(true);
    expect(pa.channel).toBe(channel);
    expect(framesA).toEqual([]); // PING/PONG never reach onFrame
    expect(framesB).toEqual([]);
  });

  it("re-reads path every 10 s while connected", async () => {
    await connect();
    await settle(() => pa.path === "lan");
    net.pcs[0].stats = statsFor("relay", "srflx", 0.08);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle(() => pa.path === "relay");
    expect(pa.rttMs).toBe(80);
  });

  it("setOnline(false) keeps an open channel", async () => {
    await connect();
    const channel = pa.channel;
    pa.setOnline(false);
    pb.setOnline(false);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(bothConnected()).toBe(true);
    expect(pa.channel).toBe(channel);

    // …but cancels retries once the link does drop.
    const n = net.pcs.length;
    net.pcs[0].channelPair!.breakLink();
    await settle(() => pa.state === "idle");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(net.pcs).toHaveLength(n);
    pa.setOnline(true);
    pb.setOnline(true);
    await settle(bothConnected);
  });

  it("tears down and retries on malformed peer data", async () => {
    await connect();
    pb.channel!.send(new Uint8Array([PROTOCOL_VERSION, KIND_CONTROL, 0]).buffer); // shorter than header
    await settle(() => pa.state === "idle");
    expect(pa.protocolMismatch).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await settle(bothConnected);
  });

  it("stops without retry on a protocol version mismatch", async () => {
    await connect();
    const frame = new Uint8Array(encodePieces(KIND_CONTROL, 0, new TextEncoder().encode('{"t":"X"}'))[0]);
    frame[0] = PROTOCOL_VERSION + 1;
    pb.channel!.send(frame.buffer);
    await settle(() => pa.state === "idle" && pb.state === "idle");
    expect(pa.protocolMismatch).toBe(true);
    expect(pb.protocolMismatch).toBe(true); // learned from BYE {reason:"protocol"}
    const n = net.pcs.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(net.pcs).toHaveLength(n);
    expect(pa.state).toBe("idle");
  });

  it("sendControl throws when not connected", () => {
    expect(() => pa.sendControl({ t: "X" })).toThrow();
  });

  it("surfaces send() exceptions", async () => {
    await connect();
    vi.spyOn(pa.channel!, "send").mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => pa.sendControl({ t: "X" })).toThrow("boom");
  });

  it("close() is idempotent and leaves no timers behind", async () => {
    await connect();
    pa.close();
    pa.close();
    await settle(() => pb.state === "idle");
    pb.close();
    await settle();
    expect(pa.state).toBe("idle");
    expect(pa.channel).toBeNull();
    expect(net.pcs.every((pc) => pc.connectionState === "closed")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    // signals and presence after close are ignored
    pa.setOnline(true);
    for (const m of router.log) await pb.handleSignal(m.env);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(net.pcs).toHaveLength(2);
  });

  it("gives up a connection attempt that never completes", async () => {
    router.setDrop(() => true); // signaling black hole
    pa.setOnline(true);
    await settle(() => pa.state === "connecting");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pa.state).toBe("idle");
    await vi.advanceTimersByTimeAsync(1000);
    expect(pa.state).toBe("connecting");
    expect(net.pcs).toHaveLength(2);
  });

  it("creates real connections without ICE pre-gathering (Chromium answerers can hang with it)", () => {
    const opts = { identity: a, remote: trusted(b), signal: { sendSignal: () => {} }, onFrame: () => {} };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const offerer = new SyncPeer(opts);
    offerer.setOnline(true);
    expect(createPeerConnection).toHaveBeenCalledWith({ iceCandidatePoolSize: 0 });
    offerer.close();
    errors.mockRestore();
  });

  describe("remoteUp", () => {
    it("offerer connected → no-op", async () => {
      await connect();
      const n = net.pcs.length;
      pa.remoteUp();
      await settle();
      expect(net.pcs).toHaveLength(n);
      expect(bothConnected()).toBe(true);
    });

    it("answerer → no-op", async () => {
      pb.setOnline(true);
      pb.remoteUp();
      await settle();
      expect(net.pcs).toHaveLength(0);
      expect(pb.state).toBe("idle");
    });

    it("offerer idle (never online) → connects now", async () => {
      pb.setOnline(true);
      pa.remoteUp();
      await settle(bothConnected);
    });

    it("offerer with a pending attempt → replaces it; the stale attempt's signals are ignored", async () => {
      router.setDrop(() => true); // the answerer is "away": the first offer goes nowhere
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => router.held.some((m) => m.env.body.kind === "offer"));
      expect(pa.state).toBe("connecting");
      const oldConn = router.held[0].env.body.connId;
      pa.remoteUp();
      await settle(() => router.held.filter((m) => m.env.body.kind === "offer").length === 2);
      expect(net.pcs[0].connectionState).toBe("closed");
      router.setDrop(null);
      // Deliver everything, stale attempt first: pb answers the old offer, pa must ignore that answer.
      for (const m of router.held.splice(0)) router.deliver(m);
      await settle(bothConnected);
      const newConn = router.log.filter((m) => m.env.body.kind === "offer")[1].env.body.connId;
      expect(newConn).not.toBe(oldConn);
      const live = net.pcs.filter((pc) => pc.connectionState === "connected");
      expect(live).toHaveLength(2);
      expect(live).not.toContain(net.pcs[0]);
      // No leaked timers: nothing new happens for a minute.
      const n = net.pcs.length;
      for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(10_000);
      expect(net.pcs).toHaveLength(n);
      expect(bothConnected()).toBe(true);
    });

    it("offerer in backoff → connects now and resets the backoff", async () => {
      net.failConnections = true;
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => pa.state === "idle" && net.pcs.length === 2);
      await vi.advanceTimersByTimeAsync(1000); // attempt 2 fails too → next backoff would be 2 s
      await settle(() => pa.state === "idle" && net.pcs.length === 4);
      pa.remoteUp(); // no fake time passes: the backoff timer is cancelled, a new attempt starts now
      await settle(() => net.pcs.length === 6 && pa.state === "idle"); // …and fails as well
      // Backoff was reset: the next retry comes after 1 s (attempt 0), not 2 s.
      net.failConnections = false;
      await vi.advanceTimersByTimeAsync(999);
      expect(net.pcs).toHaveLength(6);
      await vi.advanceTimersByTimeAsync(1);
      expect(net.pcs).toHaveLength(7);
      await settle(bothConnected);
      // and the cancelled 2 s timer doesn't fire a second attempt
      const n = net.pcs.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(net.pcs).toHaveLength(n);
    });

    it("a peer-up flood during an attempt that already has the answer doesn't tear it down", async () => {
      // Hold the DataChannel open: both sides have both descriptions ("ICE checking"), not connected yet.
      let release: (() => void) | null = null;
      net.onCreate = (pc) =>
        queueMicrotask(() => {
          const pair = pc.channelPair;
          if (!pair || release) return;
          const open = pair.open;
          pair.open = () => void (release = open);
        });
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => release !== null);
      expect(pa.state).toBe("connecting");
      for (let i = 0; i < 20; i++) {
        pa.remoteUp();
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(net.pcs).toHaveLength(2);
      expect(net.pcs[0].connectionState).not.toBe("closed");
      release!();
      await settle(bothConnected);
      expect(net.pcs).toHaveLength(2);
    });

    it("an answered attempt that still hasn't opened after 3 s is replaced on peer-up (answerer reloaded)", async () => {
      let release: (() => void) | null = null;
      net.onCreate = (pc) =>
        queueMicrotask(() => {
          const pair = pc.channelPair;
          if (!pair || release) return;
          const open = pair.open;
          pair.open = () => void (release = open); // the first link never opens
        });
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => release !== null);
      expect(pa.state).toBe("connecting");
      await vi.advanceTimersByTimeAsync(3000);
      // The answerer reloads: a fresh SyncPeer with the same identity takes over its signaling.
      const pb2 = new SyncPeer({
        identity: b,
        remote: trusted(a),
        signal: router.signal(b.deviceId),
        createPc: net.createPc,
        onFrame: () => {},
      });
      router.peers.set(b.deviceId, pb2);
      pb2.setOnline(true);
      pa.remoteUp();
      expect(net.pcs[0].connectionState).toBe("closed");
      await settle(() => pa.state === "connected" && pb2.state === "connected"); // no 30 s timeout
      expect(net.pcs).toHaveLength(4);
      pb2.close();
    });

    it("a peer-up ignored during the answered grace is re-checked once the grace ends (answerer reloaded early)", async () => {
      let release: (() => void) | null = null;
      net.onCreate = (pc) =>
        queueMicrotask(() => {
          const pair = pc.channelPair;
          if (!pair || release) return;
          const open = pair.open;
          pair.open = () => void (release = open); // the first link never opens
        });
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => release !== null);
      await vi.advanceTimersByTimeAsync(500);
      const pb2 = new SyncPeer({
        identity: b,
        remote: trusted(a),
        signal: router.signal(b.deviceId),
        createPc: net.createPc,
        onFrame: () => {},
      });
      router.peers.set(b.deviceId, pb2);
      pb2.setOnline(true);
      pa.remoteUp(); // the only peer-up this reload produces
      expect(net.pcs[0].connectionState).not.toBe("closed");
      await vi.advanceTimersByTimeAsync(2500);
      expect(net.pcs[0].connectionState).toBe("closed");
      await settle(() => pa.state === "connected" && pb2.state === "connected"); // no 30 s timeout
      expect(net.pcs).toHaveLength(4);
      pb2.close();
    });

    it("the re-check leaves a link that opened in the meantime alone", async () => {
      let release: (() => void) | null = null;
      net.onCreate = (pc) =>
        queueMicrotask(() => {
          const pair = pc.channelPair;
          if (!pair || release) return;
          const open = pair.open;
          pair.open = () => void (release = open);
        });
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => release !== null);
      pa.remoteUp();
      release!();
      await settle(bothConnected);
      await vi.advanceTimersByTimeAsync(5000);
      expect(bothConnected()).toBe(true);
      expect(net.pcs).toHaveLength(2);
    });

    it("a peer-up flood with no answer is coalesced (≤ 1 new attempt per second)", async () => {
      router.setDrop(() => true); // the answerer never hears the offers
      pb.setOnline(true);
      for (let i = 0; i < 20; i++) {
        pa.remoteUp();
        await vi.advanceTimersByTimeAsync(100);
      }
      await settle();
      expect(net.pcs.length).toBeGreaterThanOrEqual(2);
      expect(net.pcs.length).toBeLessThanOrEqual(3);
      expect(net.pcs.slice(0, -1).every((pc) => pc.connectionState === "closed")).toBe(true);
      // The surviving attempt is the newest; delivering everything (stale offers first) links on it.
      router.setDrop(null);
      for (const m of router.held.splice(0)) router.deliver(m);
      await settle(bothConnected);
    });

    it("a single peer-up after a quiet second still replaces an unanswered attempt at once", async () => {
      router.setDrop(() => true);
      pb.setOnline(true);
      pa.remoteUp();
      await settle(() => pa.state === "connecting");
      await vi.advanceTimersByTimeAsync(1000);
      pa.remoteUp();
      expect(net.pcs).toHaveLength(2);
      expect(net.pcs[0].connectionState).toBe("closed");
    });

    it("cancels a pending backoff retry (it would otherwise fire later, even after going offline)", async () => {
      net.failConnections = true;
      pa.setOnline(true);
      pb.setOnline(true);
      await settle(() => pa.state === "idle" && net.pcs.length === 2); // failed → retry due in 1 s
      net.failConnections = false;
      pa.remoteUp(); // replaces the pending retry with an attempt now
      await settle(bothConnected);
      pa.setOnline(false);
      net.pcs[2].channelPair!.breakLink();
      await settle(() => pa.state === "idle");
      const n = net.pcs.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(net.pcs).toHaveLength(n); // offline: nothing retries
    });

    it("after close() → no-op", async () => {
      pa.close();
      pa.remoteUp();
      await settle();
      expect(net.pcs).toHaveLength(0);
    });
  });
});
