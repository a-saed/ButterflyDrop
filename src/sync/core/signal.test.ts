import { describe, expect, it, vi } from "vitest";
import { SyncHub } from "../../../server/src/sync/hub";
import { createIdentity, type Identity, type Platform } from "./identity";
import { createMemorySyncDb, type TrustedDevice } from "./db";
import { SyncSignal, type ServerState } from "./signal";
import { hubSocketFactory } from "../testing/fakeSocket";

const platform: Platform = { os: "linux", browser: "chrome", form: "desktop" };

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

function make(hub: SyncHub, identity: Identity, trusted: () => string[] = () => [], registerTimeoutMs?: number) {
  const factory = hubSocketFactory(hub);
  const signal = new SyncSignal({
    url: "ws://fake",
    identity,
    getTrusted: trusted,
    createSocket: factory,
    backoff: () => 1,
    registerTimeoutMs,
  });
  const states: ServerState[] = [];
  signal.on("state", (s) => states.push(s));
  return { signal, factory, states };
}

describe("SyncSignal", () => {
  it("goes online after hello/challenge/register", async () => {
    const hub = new SyncHub();
    const a = make(hub, await createIdentity("A", platform));
    a.signal.start();
    await waitFor(() => a.states.includes("online"));
    expect(a.states).toEqual(["connecting", "online"]);
    expect(hub.stats().devices).toBe(1);
    a.signal.stop();
  });

  it("two clients with mutual trust receive presence", async () => {
    const hub = new SyncHub();
    const ia = await createIdentity("A", platform);
    const ib = await createIdentity("B", platform);
    const a = make(hub, ia, () => [ib.deviceId]);
    const b = make(hub, ib, () => [ia.deviceId]);
    const seenA: string[][] = [];
    a.signal.on("presence", (p) => seenA.push(p));
    a.signal.start();
    b.signal.start();
    await waitFor(() => seenA.some((p) => p.includes(ib.deviceId)));
    const got: unknown[] = [];
    b.signal.on("signal", (m) => got.push(m));
    a.signal.sendSignal(ib.deviceId, { hello: 1 });
    await waitFor(() => got.length > 0);
    expect(got[0]).toEqual({ from: ia.deviceId, payload: { hello: 1 } });
    a.signal.stop();
    b.signal.stop();
  });

  it("emits peer-up when a trusted device registers, and ignores malformed ones", async () => {
    const hub = new SyncHub();
    const ia = await createIdentity("A", platform);
    const ib = await createIdentity("B", platform);
    const a = make(hub, ia, () => [ib.deviceId]);
    const b = make(hub, ib, () => [ia.deviceId]);
    const ups: string[] = [];
    a.signal.on("peer-up", (e) => ups.push(e.deviceId));
    a.signal.start();
    await waitFor(() => a.states.includes("online"));
    b.signal.start();
    await waitFor(() => ups.length === 1);
    expect(ups).toEqual([ib.deviceId]);
    const sock = a.factory.sockets[0];
    for (const deviceId of [undefined, 5, "short", "x".repeat(22) + "!"]) {
      sock.onmessage?.({ data: JSON.stringify({ type: "sync-peer-up", deviceId }) });
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(ups).toEqual([ib.deviceId]);
    a.signal.stop();
    b.signal.stop();
  });

  it("reconnects and re-registers after the socket closes", async () => {
    const hub = new SyncHub();
    const a = make(hub, await createIdentity("A", platform));
    a.signal.start();
    await waitFor(() => a.states.includes("online"));
    a.factory.drop();
    await waitFor(() => a.states.length >= 5 && a.states[4] === "online");
    expect(a.states).toEqual(["connecting", "online", "offline", "connecting", "online"]);
    expect(a.factory.sockets).toHaveLength(2);
    a.signal.stop();
  });

  it("retries when the hub never answers", async () => {
    const hub = new SyncHub();
    hub.handle = async () => {}; // never replies
    const a = make(hub, await createIdentity("A", platform), () => [], 20);
    a.signal.start();
    await waitFor(() => a.states.length >= 3);
    expect(a.states.slice(0, 3)).toEqual(["connecting", "offline", "connecting"]);
    expect(a.factory.sockets.length).toBeGreaterThanOrEqual(2);
    a.signal.stop();
  });

  it("a throwing listener does not block the others", async () => {
    const hub = new SyncHub();
    const a = make(hub, await createIdentity("A", platform));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    a.signal.on("state", () => {
      throw new Error("boom");
    });
    let last: string | undefined;
    a.signal.on("state", (s) => (last = s));
    a.signal.start();
    await waitFor(() => last === "online");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    a.signal.stop();
  });

  it("stop() cancels a pending reconnect and closes the socket", async () => {
    const hub = new SyncHub();
    const a = make(hub, await createIdentity("A", platform));
    a.signal.start();
    await waitFor(() => a.states.includes("online"));
    a.factory.drop();
    a.signal.stop();
    await new Promise((r) => setTimeout(r, 30));
    expect(a.factory.sockets).toHaveLength(1);
    expect(a.states.at(-1)).toBe("offline");
  });
});

describe("memory db", () => {
  it("memory db round-trips identity and trusted devices", async () => {
    const db = createMemorySyncDb();
    expect(await db.getIdentity()).toBeNull();
    const id = await createIdentity("A", platform);
    await db.putIdentity(id);
    expect(await db.getIdentity()).toBe(id);
    const d: TrustedDevice = {
      deviceId: "x".repeat(22), publicKeySpki: "k", name: "Phone", platform, trustedAt: 1, lastSeenAt: null,
    };
    await db.putTrusted(d);
    expect(await db.listTrusted()).toEqual([d]);
    await db.putTrusted({ ...d, lastSeenAt: 5 });
    expect((await db.listTrusted())[0].lastSeenAt).toBe(5);
    await db.removeTrusted(d.deviceId);
    expect(await db.listTrusted()).toEqual([]);
  });
});
