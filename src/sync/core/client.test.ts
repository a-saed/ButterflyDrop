import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeRtcNetwork } from "../testing/fakePeerConnection";

const rtc = vi.hoisted(() => ({ net: null as FakeRtcNetwork | null }));
vi.mock("@/lib/webrtc/config", () => ({
  createPeerConnection: () => {
    if (!rtc.net) throw new Error("no fake RTC network");
    return rtc.net.createPc();
  },
}));

import { SyncHub } from "../../../server/src/sync/hub";
import { createFakeRtcNetwork } from "../testing/fakePeerConnection";
import { hubSocketFactory } from "../testing/fakeSocket";
import { createMemorySyncDb, type SyncDb } from "./db";
import { SyncClient, type LockFn, type SyncSnapshot } from "./client";

const ORIGIN = "https://drop.example";
const realImmediate = setImmediate;
const realNow = performance.now.bind(performance);

/** Due fake timers + off-clock WebCrypto work, without advancing fake time (see peer.test.ts). */
async function settle(cond?: () => boolean, ms = 5000): Promise<void> {
  const end = realNow() + (cond ? ms : 25);
  while (realNow() < end) {
    if (cond?.()) return;
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((r) => realImmediate(r));
  }
  if (cond && !cond()) throw new Error("settle: condition not met");
}

/** Advance fake time in steps, letting crypto land between them. */
async function advance(ms: number, step = 1000): Promise<void> {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t));
    await settle();
  }
}

/** Advance fake time in 1 s steps until `cond` holds (or fail after `maxMs`). */
async function advanceUntil(cond: () => boolean, maxMs: number): Promise<void> {
  for (let t = 0; t <= maxMs; t += 1000) {
    await settle();
    if (cond()) return;
    await vi.advanceTimersByTimeAsync(1000);
  }
  throw new Error("advanceUntil: condition not met");
}

/** A shared Web Locks stand-in (two "tabs" of one browser). */
function fakeLocks(): LockFn {
  const held = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();
  return async (name, opts, cb) => {
    if (held.has(name)) {
      if (opts.ifAvailable) return cb(null);
      await new Promise<void>((r) => {
        const q = waiters.get(name) ?? [];
        q.push(r);
        waiters.set(name, q);
      });
    }
    held.add(name);
    try {
      await cb({ name });
    } finally {
      held.delete(name);
      waiters.get(name)?.shift()?.();
    }
  };
}

interface Side {
  client: SyncClient;
  db: SyncDb;
  sockets: ReturnType<typeof hubSocketFactory>;
}

function makeClient(hub: SyncHub, extra: { db?: SyncDb; lock?: LockFn } = {}): Side {
  const db = extra.db ?? createMemorySyncDb();
  const sockets = hubSocketFactory(hub);
  const client = new SyncClient({
    db,
    signalUrl: "ws://fake",
    origin: ORIGIN,
    createSocket: sockets,
    lock: extra.lock,
    isSupported: () => true,
  });
  return { client, db, sockets };
}

/** Feed a raw server message to the client's current socket. */
function inject(s: Side, msg: object) {
  const sock = s.sockets.sockets[s.sockets.sockets.length - 1];
  sock.onmessage?.({ data: JSON.stringify(msg) });
}

/** Break the newest open fake DataChannel pair (both ends close). */
function breakCurrentLink() {
  const pc = [...rtc.net!.pcs].reverse().find((p) => p.channelPair && p.connectionState !== "closed");
  pc!.channelPair!.breakLink();
}

/**
 * The open DataChannel pair between `from` and its peer: `from`'s end stops draining chunks (the
 * sender parks on backpressure) and neither end fires "close" when closed (a dead transport).
 */
function stallAndMuteLink(from: Side, to: Side) {
  const pc = [...rtc.net!.pcs].reverse().find((p) => p.channelPair && p.connectionState !== "closed")!;
  const pair = pc.channelPair!;
  const fromIsOfferer = snap(from).self!.deviceId < snap(to).self!.deviceId;
  const end = fromIsOfferer ? pair[0] : pair[1];
  const send = end.send.bind(end);
  end.send = (d: ArrayBuffer) => {
    if (new Uint8Array(d)[1] === 0x02) (end as { bufferedAmount: number }).bufferedAmount += d.byteLength;
    else send(d);
  };
  for (const e of pair) e.close = () => {};
}

/** Start two clients and return them as [offerer, answerer]. */
async function orderedPair(mk: () => Side): Promise<[Side, Side]> {
  const x = mk();
  const y = mk();
  await startAll(x, y);
  return snap(x).self!.deviceId < snap(y).self!.deviceId ? [x, y] : [y, x];
}

const snap = (s: Side): SyncSnapshot => s.client.getSnapshot();
const view = (s: Side, other: Side) =>
  snap(s).devices.find((d) => d.deviceId === snap(other).self?.deviceId);
const serverOnline = (...ss: Side[]) => ss.every((s) => snap(s).server === "online");
const linked = (a: Side, b: Side) =>
  view(a, b)?.link === "connected" && view(b, a)?.link === "connected";

async function startAll(...ss: Side[]) {
  await Promise.all(ss.map((s) => s.client.start()));
  await settle(() => serverOnline(...ss));
}

async function pair(a: Side, b: Side) {
  a.client.startInvite();
  await settle(() => snap(a).pairing.phase === "showing");
  const st = snap(a).pairing as Extract<SyncSnapshot["pairing"], { phase: "showing" }>;
  b.client.joinLink(st.link);
  await settle(() => snap(a).pairing.phase === "confirm" && snap(b).pairing.phase === "confirm");
  a.client.confirmPairing();
  b.client.confirmPairing();
  await settle(() => snap(a).pairing.phase === "done" && snap(b).pairing.phase === "done");
}

describe("SyncClient", () => {
  let hub: SyncHub;
  let sides: Side[];

  beforeEach(() => {
    vi.useFakeTimers();
    rtc.net = createFakeRtcNetwork();
    hub = new SyncHub();
    sides = [];
  });

  afterEach(() => {
    for (const s of sides) s.client.stop();
    rtc.net = null;
    vi.useRealTimers();
  });

  const side = (extra?: Parameters<typeof makeClient>[1]) => {
    const s = makeClient(hub, extra);
    sides.push(s);
    return s;
  };

  it("a link that can't come up is reported as stalled after 20 s; retry (either side) restarts it", async () => {
    const [a, b] = await orderedPair(side);
    rtc.net!.failConnections = true;
    await pair(a, b);
    await advance(18_000);
    expect(view(a, b)).toMatchObject({ online: true, stalled: false });
    await advance(4_000);
    expect(view(a, b)!.stalled).toBe(true);
    expect(view(b, a)!.stalled).toBe(true);
    a.client.retryDevice(snap(b).self!.deviceId);
    expect(view(a, b)!.stalled).toBe(false); // back to "Connecting…"
    await advance(22_000);
    expect(view(a, b)!.stalled).toBe(true);
    rtc.net!.failConnections = false;
    b.client.retryDevice(snap(a).self!.deviceId); // the answerer can't offer, but can ask
    await settle(() => linked(a, b));
    expect(view(a, b)!.stalled).toBe(false);
    await advance(25_000);
    expect(view(a, b)!.stalled).toBe(false);
  });

  it("wake() recovers a phone whose server connection and link both died silently", async () => {
    const [a, b] = await orderedPair(side);
    await pair(a, b);
    await settle(() => linked(a, b));
    for (const s of b.sockets.sockets) s.send = () => {};
    const pc = [...rtc.net!.pcs].reverse().find((p) => p.channelPair && p.connectionState !== "closed")!;
    for (const e of pc.channelPair!) e.send = () => {};
    b.client.wake();
    a.client.wake();
    await advanceUntil(() => linked(a, b), 15_000);
  });

  it("pairs then connects", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    expect(snap(a).status).toBe("ready");
    expect(snap(a).self?.fingerprint).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){3}$/);
    await pair(a, b);
    await settle(() => linked(a, b));
    expect(view(a, b)).toMatchObject({ online: true, link: "connected", name: snap(b).self!.name });
    expect(view(b, a)).toMatchObject({ online: true, link: "connected" });
    await settle(() => view(a, b)?.path !== null);
    expect(view(a, b)?.path).toBe("lan");
    expect(await a.db.listTrusted()).toHaveLength(1);
    expect(await b.db.listTrusted()).toHaveLength(1);
  });

  it("reconnects to stored devices after a restart", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    a.client.stop();
    b.client.stop();
    const a2 = side({ db: a.db });
    const b2 = side({ db: b.db });
    await startAll(a2, b2);
    expect(snap(a2).self?.deviceId).toBe(snap(a).self?.deviceId);
    // Whichever registers first, the hub's sync-peer-up makes the offerer (re)start at once:
    // no fake time needs to pass.
    await settle(() => linked(a2, b2));
  });

  it("answerer reloads within the hub's grace → relinked within 5 s", async () => {
    const [off, ans] = await orderedPair(() => side());
    await pair(off, ans);
    await settle(() => linked(off, ans));
    ans.client.stop(); // reload: the hub keeps it "online" for 12 s
    await settle(() => view(off, ans)?.link !== "connected");
    await advance(2000, 500); // the offerer's 1 s retry goes out and is dropped (no socket)
    expect(view(off, ans)?.link).toBe("connecting");
    const ans2 = side({ db: ans.db });
    await ans2.client.start();
    const t0 = Date.now();
    await advanceUntil(() => linked(off, ans2), 5000);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("keeps an open link when presence drops", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    const pcs = rtc.net!.pcs.length;
    a.sockets.drop();
    b.sockets.drop();
    await settle(() => snap(a).server !== "online" && snap(b).server !== "online");
    expect(linked(a, b)).toBe(true);
    await advance(3000, 500);
    await settle(() => serverOnline(a, b));
    await settle(() => view(a, b)?.online === true && view(b, a)?.online === true);
    expect(linked(a, b)).toBe(true);
    expect(rtc.net!.pcs.length).toBe(pcs);
    // Presence was re-applied to the peers: the offerer only retries a broken link while online.
    breakCurrentLink();
    await settle(() => view(a, b)?.link !== "connected");
    await advance(1500, 500);
    await settle(() => linked(a, b));
    expect(rtc.net!.pcs.length).toBe(pcs + 2);
  });

  it("ignores presence, signals and peer-up for unknown or removed devices", async () => {
    const [a, b] = await orderedPair(() => side()); // a is the offerer: it would be the one to reconnect
    const stranger = "S".repeat(22);
    inject(a, { type: "sync-presence", online: [stranger] });
    inject(a, { type: "sync-peer-up", deviceId: stranger });
    inject(a, { type: "sync-signal", from: stranger, payload: { body: { kind: "offer", connId: "x", sdp: "fake:0:offer" }, sig: "AA" } });
    await settle();
    expect(snap(a).devices).toHaveLength(0);
    expect(rtc.net!.pcs).toHaveLength(0);

    await pair(a, b);
    await settle(() => linked(a, b));
    const bId = snap(b).self!.deviceId;
    await a.client.removeDevice(bId);
    await settle(() => view(b, a)?.link === "idle");
    const pcs = rtc.net!.pcs.length;
    inject(a, { type: "sync-presence", online: [bId] });
    inject(a, { type: "sync-peer-up", deviceId: bId });
    inject(a, { type: "sync-signal", from: bId, payload: { body: { kind: "offer", connId: "y", sdp: "fake:0:offer" }, sig: "AA" } });
    await advance(5000);
    expect(snap(a).devices).toHaveLength(0);
    expect(rtc.net!.pcs.length).toBe(pcs);
  });

  it("peer-up counts as presence, so a later offline presence stops the offerer's retries", async () => {
    const [off, ans] = await orderedPair(() => side());
    await pair(off, ans);
    await settle(() => linked(off, ans));
    const ansId = snap(ans).self!.deviceId;
    ans.client.stop();
    // Let the hub's 12 s grace pass (it pushes offline presence) and any attempt time out.
    await advance(45_000, 1000);
    expect(view(off, ans)).toMatchObject({ online: false, link: "idle" });
    const pcs = rtc.net!.pcs.length;

    // A hub that announces the device but never lists it.
    inject(off, { type: "sync-peer-up", deviceId: ansId });
    await settle();
    expect(view(off, ans)).toMatchObject({ online: true, link: "connecting" });
    expect(rtc.net!.pcs.length).toBe(pcs + 1);

    inject(off, { type: "sync-presence", online: [] });
    await settle();
    expect(view(off, ans)?.online).toBe(false);
    // The attempt times out (30 s) and, now offline, nothing retries.
    await advance(60_000, 1000);
    expect(view(off, ans)?.link).toBe("idle");
    expect(rtc.net!.pcs.length).toBe(pcs + 1);
  });

  it("aborts a running speed test when the link drops", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    const bId = snap(b).self!.deviceId;
    // Stall the sender on backpressure: chunks enter the buffer and never drain.
    const ch = rtc.net!.pcs.find((p) => p.channelPair && p.connectionState !== "closed")!;
    const offerSide = snap(a).self!.deviceId < bId ? ch.channelPair![0] : ch.channelPair![1];
    const send = offerSide.send.bind(offerSide);
    offerSide.send = (d: ArrayBuffer) => {
      if (new Uint8Array(d)[1] === 0x02) (offerSide as { bufferedAmount: number }).bufferedAmount += d.byteLength;
      else send(d);
    };
    let err: unknown = null;
    void a.client.runSpeedTest(bId, 4 * 1024 * 1024).catch((e) => (err = e));
    await settle();
    expect(err).toBeNull();
    // The transport dies without the channel ever firing "close" (allowed after pc.close()):
    // only the client noticing the link state change can stop the test.
    for (const end of ch.channelPair!) end.close = () => {};
    for (const pc of rtc.net!.pcs) if (pc.connectionState !== "closed") pc.fail();
    await settle(() => err !== null);
    await advance(1500, 500);
    await settle(() => linked(a, b));
    const r = await (async () => {
      let res: { bytes: number } | null = null;
      void a.client.runSpeedTest(bId, 65_520).then((x) => (res = x));
      await settle(() => res !== null);
      return res!;
    })();
    expect(r.bytes).toBe(65_520);
  });

  it("removeDevice and stop abort running speed tests", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    // Dead transport (no "close" events), sender parked: only the client's abort can end the test.
    stallAndMuteLink(a, b);
    let err: unknown = null;
    void a.client.runSpeedTest(snap(b).self!.deviceId, 4 * 1024 * 1024).catch((e) => (err = e));
    await settle();
    expect(err).toBeNull();
    await a.client.removeDevice(snap(b).self!.deviceId);
    await settle(() => err !== null);
    expect(String(err)).toMatch(/cancelled/);

    const c = side();
    const d = side();
    await startAll(c, d);
    await pair(c, d);
    await settle(() => linked(c, d));
    stallAndMuteLink(c, d);
    let err2: unknown = null;
    void c.client.runSpeedTest(snap(d).self!.deviceId, 4 * 1024 * 1024).catch((e) => (err2 = e));
    await settle();
    expect(err2).toBeNull();
    c.client.stop();
    await settle(() => err2 !== null);
    expect(String(err2)).toMatch(/cancelled/);
  });

  it("a caller's AbortSignal cancels a running speed test", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    stallAndMuteLink(a, b);
    const ac = new AbortController();
    let err: unknown = null;
    void a.client
      .runSpeedTest(snap(b).self!.deviceId, 4 * 1024 * 1024, undefined, { signal: ac.signal })
      .catch((e) => (err = e));
    await settle();
    expect(err).toBeNull();
    ac.abort();
    await settle(() => err !== null);
    expect(String(err)).toMatch(/cancelled/);
    // Already-aborted signals reject straight away.
    await expect(
      a.client.runSpeedTest(snap(b).self!.deviceId, 1024, undefined, { signal: ac.signal }),
    ).rejects.toThrow(/cancelled/);
  });

  it("persists lastSeenAt about once a minute while connected", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    const put = vi.spyOn(a.db, "putTrusted");
    await advance(180_000, 5000);
    expect(linked(a, b)).toBe(true);
    expect(put.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(put.mock.calls.length).toBeLessThanOrEqual(4);
    const stored = (await a.db.listTrusted())[0];
    expect(stored.lastSeenAt).toBe(view(a, b)?.lastSeenAt);
  });

  it("a startup failure releases the lock and reports error", async () => {
    const lock = fakeLocks();
    const bad = createMemorySyncDb();
    bad.getIdentity = async () => {
      throw new Error("disk on fire");
    };
    const t1 = side({ db: bad, lock });
    await expect(t1.client.start()).rejects.toThrow("disk on fire");
    expect(snap(t1).status).toBe("error");
    const t2 = side({ lock });
    await t2.client.start();
    expect(snap(t2).status).toBe("ready");
  });

  it("a failure while taking over from another tab reports error", async () => {
    const lock = fakeLocks();
    const good = createMemorySyncDb();
    const t1 = side({ db: good, lock });
    await t1.client.start();
    const bad = createMemorySyncDb();
    bad.listTrusted = async () => {
      throw new Error("disk on fire");
    };
    const t2 = side({ db: bad, lock });
    await t2.client.start();
    expect(snap(t2).status).toBe("other-tab");
    t1.client.stop();
    await settle(() => snap(t2).status === "error");
    const t3 = side({ lock });
    await t3.client.start();
    expect(snap(t3).status).toBe("ready");
  });

  it.each(["offerer", "answerer"])("removeDevice by the %s closes the link on both sides and it never reconnects", async (role) => {
    const x = side();
    const y = side();
    await startAll(x, y);
    await pair(x, y);
    await settle(() => linked(x, y));
    const xOffers = snap(x).self!.deviceId < snap(y).self!.deviceId;
    const [a, b] = xOffers === (role === "offerer") ? [x, y] : [y, x];
    const pcs = rtc.net!.pcs.length;
    await a.client.removeDevice(snap(b).self!.deviceId);
    expect(snap(a).devices).toHaveLength(0);
    expect(await a.db.listTrusted()).toHaveLength(0);
    await settle(() => view(b, a)?.link === "idle");
    await advance(60_000);
    expect(snap(a).devices).toHaveLength(0);
    expect(view(b, a)).toMatchObject({ link: "idle", online: false });
    expect(view(b, a)?.lastSeenAt).not.toBeNull();
    expect(rtc.net!.pcs.length).toBe(pcs);
  });

  it("second tab reports other-tab, then takes over", async () => {
    const lock = fakeLocks();
    const db = createMemorySyncDb();
    const t1 = side({ db, lock });
    const t2 = side({ db, lock });
    await t1.client.start();
    await t2.client.start();
    await settle(() => snap(t1).status === "ready");
    expect(snap(t2).status).toBe("other-tab");
    expect(snap(t2).self).toBeNull();
    t1.client.stop();
    await settle(() => snap(t2).status === "ready");
    expect(snap(t2).self?.deviceId).toBe(snap(t1).self?.deviceId);
    await settle(() => serverOnline(t2));
  });

  it("reports unsupported browsers", async () => {
    const s = new SyncClient({ db: createMemorySyncDb(), signalUrl: "ws://x", origin: ORIGIN, isSupported: () => false });
    await s.start();
    expect(s.getSnapshot().status).toBe("unsupported");
    s.stop();
  });

  it("getSnapshot returns a stable object between changes", async () => {
    const a = side();
    await startAll(a);
    await settle();
    const s1 = a.client.getSnapshot();
    expect(a.client.getSnapshot()).toBe(s1);
    let calls = 0;
    const unsub = a.client.subscribe(() => calls++);
    await settle();
    expect(a.client.getSnapshot()).toBe(s1);
    expect(calls).toBe(0);
    await a.client.renameSelf("  Kitchen laptop ");
    const s2 = a.client.getSnapshot();
    expect(s2).not.toBe(s1);
    expect(s2.self?.name).toBe("Kitchen laptop");
    expect(calls).toBeGreaterThan(0);
    expect(a.client.getSnapshot()).toBe(s2);
    unsub();
    expect((await a.db.getIdentity())?.name).toBe("Kitchen laptop");
  });

  it("renameSelf rejects empty and over-long names", async () => {
    const a = side();
    await startAll(a);
    await expect(a.client.renameSelf("   ")).rejects.toThrow();
    await expect(a.client.renameSelf("x".repeat(41))).rejects.toThrow();
    await a.client.renameSelf("x".repeat(40));
  });

  it("runs a speed test over the link", async () => {
    const a = side();
    const b = side();
    await startAll(a, b);
    await pair(a, b);
    await settle(() => linked(a, b));
    let last = 0;
    const p = a.client.runSpeedTest(snap(b).self!.deviceId, 2 * 1024 * 1024, (n) => (last = n));
    let result: Awaited<typeof p> | null = null;
    void p.then((r) => (result = r));
    await settle(() => result !== null);
    expect(result!.bytes).toBe(2 * 1024 * 1024);
    expect(last).toBe(2 * 1024 * 1024);
    await expect(a.client.runSpeedTest("nobody", 1024)).rejects.toThrow();
  });
});
