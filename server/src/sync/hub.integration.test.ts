import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SyncPeer imports the real ICE config, which touches `window` at import time. Every peer here gets
// the fake RTC network through `createPc`, so the real factory must never run.
vi.mock("@/lib/webrtc/config", () => ({
  createPeerConnection: () => {
    throw new Error("integration tests must inject createPc");
  },
}));

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as NodeWebSocket, WebSocketServer } from "ws";
import { SyncHub } from "./hub.js";
import { attachSyncHub, WSS_OPTIONS } from "./attach.js";
// The only server-side file allowed to reach into the client (server/tsconfig excludes tests).
import { createIdentity, type Platform } from "../../../src/sync/core/identity";
import { createMemorySyncDb, type SyncDb, type TrustedDevice } from "../../../src/sync/core/db";
import { SyncSignal, type SocketLike } from "../../../src/sync/core/signal";
import { PairingSession, type PairingState } from "../../../src/sync/core/pairing";
import { SyncClient, type LockFn, type SyncSnapshot } from "../../../src/sync/core/client";
import { createFakeRtcNetwork, type FakeRtcNetwork } from "../../../src/sync/testing/fakePeerConnection";

const ORIGIN = "https://drop.example";
const P: Platform = { os: "linux", browser: "chrome", form: "desktop" };

async function waitFor(cond: () => boolean, ms = 4000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Open TCP handles (server + sockets); must return to the baseline after each test. */
function tcpHandles(): number {
  return process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap" || r === "TCPSocketWrap").length;
}

// ── a real server, wired exactly like index.ts ──────────────────────────────

let http: Server;
let wss: WebSocketServer;
let hub: SyncHub;
let url: string;
let hubTimers: Set<ReturnType<typeof setTimeout>>;
let sockets: WebSocket[];
let cleanups: Array<() => void>;
let baseline: number;

beforeEach(async () => {
  baseline = tcpHandles();
  hubTimers = new Set();
  sockets = [];
  cleanups = [];
  // Real timers; tracked only so afterEach can drop the hub's 12 s grace / invite timers.
  hub = new SyncHub({
    setTimer: (fn, ms) => {
      const h = setTimeout(() => {
        hubTimers.delete(h);
        fn();
      }, ms);
      hubTimers.add(h);
      return h;
    },
    clearTimer: (h) => {
      clearTimeout(h as ReturnType<typeof setTimeout>);
      hubTimers.delete(h as ReturnType<typeof setTimeout>);
    },
  });
  http = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  wss = new WebSocketServer({ server: http, ...WSS_OPTIONS });
  attachSyncHub(wss, hub, { onMessage: () => {} });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  for (const s of sockets) if (s.readyState < WebSocket.CLOSING) s.close();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
  for (const h of hubTimers) clearTimeout(h);
  hubTimers.clear();
  await waitFor(() => sockets.every((s) => s.readyState === WebSocket.CLOSED), 2000, "client sockets closed");
  await waitFor(() => tcpHandles() <= baseline, 2000, "no open TCP handles");
});

/** The `createSocket` seam with Node 22's global WebSocket. */
const createSocket = (u: string): SocketLike => {
  const s = new WebSocket(u);
  sockets.push(s);
  return s as unknown as SocketLike;
};

// ── PairingSession over SyncSignal ──────────────────────────────────────────

interface SignalSide {
  deviceId: string;
  signal: SyncSignal;
  session: PairingSession;
  trusted: TrustedDevice[];
  presence: string[][];
}

async function signalSide(name: string): Promise<SignalSide> {
  const identity = await createIdentity(name, P);
  const trusted: TrustedDevice[] = [];
  const presence: string[][] = [];
  const signal = new SyncSignal({
    url,
    identity,
    getTrusted: () => trusted.map((d) => d.deviceId),
    createSocket,
  });
  const session = new PairingSession({
    signal,
    identity,
    origin: ORIGIN,
    onTrusted: async (d) => {
      trusted.push(d);
      signal.updateTrust();
    },
  });
  signal.on("presence", (ids) => presence.push(ids));
  cleanups.push(() => {
    session.dispose();
    signal.stop();
  });
  signal.start();
  await waitFor(() => signal.state === "online", 4000, `${name} online`);
  return { deviceId: identity.deviceId, signal, session, trusted, presence };
}

const phase = (s: SignalSide) => s.session.state.phase;

describe("real ws server", () => {
  it("two SyncSignals pair through PairingSession, then see each other's presence", async () => {
    const a = await signalSide("Laptop");
    const b = await signalSide("Phone");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    b.session.join((a.session.state as Extract<PairingState, { phase: "showing" }>).link);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    a.session.confirm();
    b.session.confirm();
    await waitFor(() => phase(a) === "done" && phase(b) === "done");
    expect(a.trusted.map((d) => d.deviceId)).toEqual([b.deviceId]);
    expect(b.trusted.map((d) => d.deviceId)).toEqual([a.deviceId]);
    await waitFor(() => a.presence.at(-1)?.includes(b.deviceId) === true && b.presence.at(-1)?.includes(a.deviceId) === true);
    await waitFor(() => hub.stats().invites === 0);
  });

  it("drops a sync socket that stops answering pings, and only that one", async () => {
    const http2 = createServer();
    const wss2 = new WebSocketServer({ server: http2, ...WSS_OPTIONS });
    attachSyncHub(wss2, hub, { onMessage: () => {} }, { heartbeatMs: 40 });
    await new Promise<void>((r) => http2.listen(0, "127.0.0.1", r));
    const url2 = `ws://127.0.0.1:${(http2.address() as AddressInfo).port}`;
    const open = async (autoPong: boolean, first: object) => {
      const s = new NodeWebSocket(url2, { autoPong });
      let closed = false;
      s.on("close", () => (closed = true));
      await new Promise<void>((r) => s.on("open", () => r()));
      s.send(JSON.stringify(first));
      return { s, closed: () => closed };
    };
    const frozen = await open(false, { type: "sync-hello" });
    const healthy = await open(true, { type: "sync-hello" });
    const drop = await open(false, { type: "session-join" }); // Drop's sockets keep their own rules
    await waitFor(() => frozen.closed(), 1000, "frozen socket dropped");
    await new Promise((r) => setTimeout(r, 120));
    expect(healthy.closed()).toBe(false);
    expect(drop.closed()).toBe(false);
    for (const c of [healthy, drop]) c.s.terminate();
    await new Promise<void>((r) => wss2.close(() => r()));
    await new Promise<void>((r) => http2.close(() => r()));
  });

  it("closes a socket that sends more than 64 KiB with 1009", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {}); // ws reports the 1009 as an error
    const ws = new WebSocket(url);
    sockets.push(ws);
    const msgs: Array<Record<string, unknown>> = [];
    ws.onmessage = (e) => msgs.push(JSON.parse(String(e.data)));
    const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
    await new Promise<void>((r) => (ws.onopen = () => r()));
    // Just under the limit is a normal (rejected) message: the socket stays up.
    ws.send(JSON.stringify({ type: "sync-trust", trusted: [], pad: "x".repeat(60_000) }));
    await waitFor(() => msgs.length === 1);
    expect(msgs[0]).toEqual({ type: "sync-error", code: "not-registered" });
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.send(JSON.stringify({ type: "sync-hello", pad: "x".repeat(64 * 1024) }));
    expect(await closed).toBe(1009);
    expect(msgs).toHaveLength(1); // the oversized message never reached the hub
    logged.mockRestore();
  });

  // ── two full SyncClients ────────────────────────────────────────────────

  describe("SyncClient", () => {
    let net: FakeRtcNetwork;
    beforeEach(() => {
      net = createFakeRtcNetwork();
    });

    /** Each client holds its own lock immediately (they stand for two different browsers). */
    const ownLock: LockFn = async (_name, _opts, cb) => cb({});

    function client(db: SyncDb = createMemorySyncDb()): { client: SyncClient; db: SyncDb } {
      const c = new SyncClient({
        db,
        signalUrl: url,
        origin: ORIGIN,
        createSocket,
        createPc: net.createPc,
        lock: ownLock,
        isSupported: () => true,
      });
      cleanups.push(() => c.stop());
      return { client: c, db };
    }

    const snap = (c: SyncClient): SyncSnapshot => c.getSnapshot();
    const view = (c: SyncClient, other: SyncClient) =>
      snap(c).devices.find((d) => d.deviceId === snap(other).self?.deviceId);
    const linked = (x: SyncClient, y: SyncClient) =>
      view(x, y)?.link === "connected" && view(y, x)?.link === "connected";

    async function pairClients(): Promise<{ off: ReturnType<typeof client>; ans: ReturnType<typeof client> }> {
      const x = client();
      const y = client();
      await Promise.all([x.client.start(), y.client.start()]);
      await waitFor(() => snap(x.client).server === "online" && snap(y.client).server === "online");
      x.client.startInvite();
      await waitFor(() => snap(x.client).pairing.phase === "showing");
      const st = snap(x.client).pairing as Extract<PairingState, { phase: "showing" }>;
      y.client.joinLink(st.link);
      await waitFor(() => snap(x.client).pairing.phase === "confirm" && snap(y.client).pairing.phase === "confirm");
      x.client.confirmPairing();
      y.client.confirmPairing();
      await waitFor(() => snap(x.client).pairing.phase === "done" && snap(y.client).pairing.phase === "done");
      const xFirst = snap(x.client).self!.deviceId < snap(y.client).self!.deviceId;
      return xFirst ? { off: x, ans: y } : { off: y, ans: x };
    }

    it("pair over the real server and show each other online and connected", async () => {
      const { off, ans } = await pairClients();
      await waitFor(() => linked(off.client, ans.client));
      expect(view(off.client, ans.client)).toMatchObject({ online: true, link: "connected" });
      expect(view(ans.client, off.client)).toMatchObject({ online: true, link: "connected" });
    });

    it("answerer reloads within the 12 s grace → relinked within 5 s", async () => {
      const { off, ans } = await pairClients();
      await waitFor(() => linked(off.client, ans.client));
      ans.client.stop(); // reload: the hub keeps the answerer "online" for 12 s
      await waitFor(() => view(off.client, ans.client)?.link !== "connected");
      expect(view(off.client, ans.client)?.online).toBe(true); // still within the hub's grace
      const reloaded = client(ans.db);
      const t0 = Date.now();
      await reloaded.client.start();
      await waitFor(() => linked(off.client, reloaded.client), 5000, "relinked");
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(view(off.client, reloaded.client)).toMatchObject({ online: true, link: "connected" });
    });
  });
});
