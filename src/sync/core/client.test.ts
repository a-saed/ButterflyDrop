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
    await settle(() => linked(a2, b2));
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
