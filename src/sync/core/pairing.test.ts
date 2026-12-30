import { describe, expect, it, vi } from "vitest";
import { SyncHub } from "../../../server/src/sync/hub";
import { createIdentity, type Identity, type Platform } from "./identity";
import { createMemorySyncDb, type SyncDb, type TrustedDevice } from "./db";
import { SyncSignal, type SignalEvents } from "./signal";
import { hubSocketFactory } from "../testing/fakeSocket";
import { PairingSession, type PairingState } from "./pairing";
import { parsePairLink } from "./pairLink";

const platform: Platform = { os: "linux", browser: "chrome", form: "desktop" };
const ORIGIN = "https://drop.example";

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

interface Side {
  identity: Identity;
  db: SyncDb;
  signal: SyncSignal;
  session: PairingSession;
  trusted: TrustedDevice[];
  states: PairingState[];
  inject: (msg: object) => void;
  dropOutgoing: (type: string) => void;
}

async function side(
  hub: SyncHub,
  name: string,
  now?: () => number,
  opts: { start?: boolean; startTimeoutMs?: number; delayTrust?: Promise<void> } = {},
): Promise<Side> {
  const identity = await createIdentity(name, platform);
  let sockets!: ReturnType<typeof hubSocketFactory>;
  const db = createMemorySyncDb();
  const ids: string[] = [];
  const signal = new SyncSignal({
    url: "ws://fake",
    identity,
    getTrusted: () => ids,
    createSocket: (sockets = hubSocketFactory(hub)),
    backoff: () => 1,
  });
  const trusted: TrustedDevice[] = [];
  const session = new PairingSession({
    signal,
    identity,
    origin: ORIGIN,
    now,
    startTimeoutMs: opts.startTimeoutMs,
    onTrusted: async (d) => {
      await opts.delayTrust;
      await db.putTrusted(d);
      ids.push(d.deviceId);
      trusted.push(d);
      signal.updateTrust();
    },
  });
  const states: PairingState[] = [];
  session.onChange((s) => states.push(s));
  let online = false;
  signal.on("state", (s) => (online = s === "online"));
  if (opts.start !== false) {
    signal.start();
    await waitFor(() => online);
  }
  /** Feed a raw server message to the current socket. */
  const inject = (msg: object) => sockets.sockets.at(-1)!.onmessage?.({ data: JSON.stringify(msg) });
  /** Swallow outgoing messages of one type on the current socket. */
  const dropOutgoing = (type: string) => {
    const sock = sockets.sockets.at(-1)!;
    const send = sock.send.bind(sock);
    sock.send = (d: string) => (JSON.parse(d).type === type ? undefined : send(d));
  };
  return { identity, db, signal, session, trusted, states, inject, dropOutgoing };
}

const phase = (s: Side) => s.session.state.phase;
const stop = (...ss: Side[]) => ss.forEach((s) => (s.session.dispose(), s.signal.stop()));

async function toConfirm(hub: SyncHub, linkMutator?: (l: string) => string) {
  const a = await side(hub, "Laptop");
  const b = await side(hub, "Phone");
  a.session.startInvite();
  await waitFor(() => phase(a) === "showing");
  const st = a.session.state as Extract<PairingState, { phase: "showing" }>;
  b.session.join(linkMutator ? linkMutator(st.link) : st.link);
  return { a, b };
}

describe("PairingSession", () => {
  it("pairs two devices after both confirm", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    const sa = a.session.state as Extract<PairingState, { phase: "confirm" }>;
    expect(sa.peer.deviceId).toBe(b.identity.deviceId);
    expect(sa.peer.name).toBe("Phone");
    expect(sa.selfConfirmed).toBe(false);

    a.session.confirm();
    await waitFor(() => (a.session.state as { selfConfirmed?: boolean }).selfConfirmed === true);
    await new Promise((r) => setTimeout(r, 20));
    expect(a.trusted).toHaveLength(0);
    expect(b.trusted).toHaveLength(0);
    expect(phase(a)).toBe("confirm");

    b.session.confirm();
    await waitFor(() => phase(a) === "done" && phase(b) === "done");
    expect(a.trusted).toHaveLength(1);
    expect(a.trusted[0]).toMatchObject({
      deviceId: b.identity.deviceId,
      publicKeySpki: b.identity.publicKeySpki,
      name: "Phone",
      platform,
      lastSeenAt: null,
    });
    expect(b.trusted[0]).toMatchObject({ deviceId: a.identity.deviceId, publicKeySpki: a.identity.publicKeySpki });
    expect(await a.db.listTrusted()).toHaveLength(1);
    await waitFor(() => hub.stats().invites === 0);
    stop(a, b);
  });

  it("confirming before the peer is ready still completes", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    a.session.confirm();
    b.session.confirm();
    await waitFor(() => phase(a) === "done" && phase(b) === "done");
    stop(a, b);
  });

  it("mismatched secret aborts on both sides with mismatch", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub, (l) => {
      const p = parsePairLink(l)!;
      return `${p.inviteId}.${"z".repeat(43)}`;
    });
    await waitFor(() => phase(a) === "error" && phase(b) === "error");
    expect(a.session.state).toMatchObject({ phase: "error", code: "mismatch" });
    expect(b.session.state).toMatchObject({ phase: "error", code: "mismatch" });
    expect(a.trusted).toHaveLength(0);
    expect(b.trusted).toHaveLength(0);
    await waitFor(() => hub.stats().invites === 0);
    stop(a, b);
  });

  it("rejects joining own invite", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    const link = (a.session.state as Extract<PairingState, { phase: "showing" }>).link;
    a.session.join(link);
    expect(a.session.state).toMatchObject({ phase: "error", code: "self" });
    expect(a.trusted).toHaveLength(0);
    await waitFor(() => hub.stats().invites === 0);
    stop(a);
  });

  it("an intro carrying our own device id is rejected as self", async () => {
    const identity = await createIdentity("Solo", platform);
    const handlers: Partial<Record<keyof SignalEvents, (v: never) => void>> = {};
    const ids: string[] = [];
    const fake = {
      state: "online",
      on: (k: keyof SignalEvents, fn: (v: never) => void) => ((handlers[k] = fn), () => {}),
      createInvite: (i: string) => void ids.push(i),
      joinInvite: () => {},
      sendInviteSignal: () => {},
      closeInvite: () => {},
      updateTrust: () => {},
    } as unknown as SyncSignal;
    const s = new PairingSession({ signal: fake, identity, origin: ORIGIN, onTrusted: async () => {} });
    const emit = <K extends keyof SignalEvents>(k: K, v: SignalEvents[K]) => handlers[k]!(v as never);
    s.startInvite();
    const id = ids[0];
    emit("invite-created", { inviteId: id, expiresAt: Date.now() + 1000 });
    emit("invite-joined", { inviteId: id, role: "inviter" });
    emit("invite-signal", {
      inviteId: id,
      payload: { type: "intro", deviceId: identity.deviceId, publicKey: identity.publicKeySpki, name: "x", platform, nonce: "n".repeat(22) },
    });
    await waitFor(() => s.state.phase === "error");
    expect(s.state).toMatchObject({ phase: "error", code: "self" });
    s.dispose();
  });

  it("a malformed peer payload aborts with mismatch", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    const created = a.states.find((x) => x.phase === "showing") as Extract<PairingState, { phase: "showing" }>;
    const inviteId = parsePairLink(created.link)!.inviteId;
    b.signal.sendInviteSignal(inviteId, { type: "tag", tag: "short" });
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toMatchObject({ code: "mismatch" });
    stop(a, b);
  });

  it("an unknown link shows unknown", async () => {
    const hub = new SyncHub();
    const c = await side(hub, "Tablet");
    c.session.join(`${"x".repeat(22)}.${"y".repeat(43)}`);
    await waitFor(() => phase(c) === "error");
    expect(c.session.state).toMatchObject({ code: "unknown" });
    stop(c);
  });

  it("a used link shows used", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(b) === "confirm");
    const showing = a.states.find((x) => x.phase === "showing") as Extract<PairingState, { phase: "showing" }>;
    const c = await side(hub, "Tablet");
    c.session.join(showing.link);
    await waitFor(() => phase(c) === "error");
    expect(c.session.state).toMatchObject({ code: "used" });
    expect(phase(a)).toBe("confirm"); // the pairing in progress is unaffected
    stop(a, b, c);
  });

  it("an expired code shows expired", async () => {
    let t = 1_000_000;
    const timers: Array<{ at: number; fn: () => void; h: number }> = [];
    let hid = 0;
    const hub = new SyncHub({
      now: () => t,
      setTimer: (fn, ms) => {
        const h = ++hid;
        timers.push({ at: t + ms, fn, h });
        return h;
      },
      clearTimer: (h) => {
        const i = timers.findIndex((x) => x.h === h);
        if (i >= 0) timers.splice(i, 1);
      },
    });
    const a = await side(hub, "Laptop", () => t);
    const b = await side(hub, "Phone", () => t);
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    const link = (a.session.state as Extract<PairingState, { phase: "showing" }>).link;
    t += 600_000;
    for (const x of timers.filter((x) => x.at <= t)) {
      timers.splice(timers.indexOf(x), 1);
      x.fn();
    }
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toMatchObject({ code: "expired" });
    b.session.join(link);
    await waitFor(() => phase(b) === "error");
    expect(b.session.state).toMatchObject({ code: "expired" });
    stop(a, b);
  });

  it("cancel on one side shows cancelled with the peer name on the other", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    b.session.cancel();
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toEqual({ phase: "error", code: "cancelled", peerName: "Phone" });
    expect(b.session.state).toMatchObject({ phase: "error", code: "cancelled" });
    expect(a.trusted).toHaveLength(0);
    stop(a, b);
  });

  it("going offline mid-pairing shows network", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    a.signal.stop();
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toMatchObject({ code: "network" });
    stop(a, b);
  });

  it("can start a fresh pairing after an error without leaking old state", async () => {
    const hub = new SyncHub();
    const { a, b } = await toConfirm(hub);
    await waitFor(() => phase(a) === "confirm");
    b.session.cancel();
    await waitFor(() => phase(a) === "error");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    expect(a.session.state).toMatchObject({ phase: "showing" });
    stop(a, b);
  });

  it("dispose closes an open invite", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    expect(hub.stats().invites).toBe(1);
    a.session.dispose();
    await waitFor(() => hub.stats().invites === 0);
    stop(a);
  });
});

/** Session A against a hostile server that we drive by hand. */
async function forged() {
  const identity = await createIdentity("Laptop", platform);
  const attacker = await createIdentity("Phone", platform);
  const handlers: Partial<Record<keyof SignalEvents, (v: never) => void>> = {};
  const ids: string[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const trusted: TrustedDevice[] = [];
  const fake = {
    state: "online",
    on: (k: keyof SignalEvents, fn: (v: never) => void) => ((handlers[k] = fn), () => {}),
    createInvite: (i: string) => void ids.push(i),
    joinInvite: () => {},
    sendInviteSignal: (_i: string, p: Record<string, unknown>) => void sent.push(p),
    closeInvite: () => {},
    updateTrust: () => {},
  } as unknown as SyncSignal;
  const session = new PairingSession({
    signal: fake,
    identity,
    origin: ORIGIN,
    onTrusted: async (d) => void trusted.push(d),
  });
  const emit = <K extends keyof SignalEvents>(k: K, v: SignalEvents[K]) => handlers[k]!(v as never);
  session.startInvite();
  const inviteId = ids[0];
  emit("invite-created", { inviteId, expiresAt: Date.now() + 60_000 });
  emit("invite-joined", { inviteId, role: "inviter" });
  const inject = (payload: unknown) => emit("invite-signal", { inviteId, payload });
  inject({
    type: "intro",
    deviceId: attacker.deviceId,
    publicKey: attacker.publicKeySpki,
    name: "Phone",
    platform,
    nonce: "n".repeat(22),
  });
  await waitFor(() => sent.some((p) => p.type === "tag"));
  return { session, sent, trusted, inject };
}

describe("PairingSession against a hostile server", () => {
  it("rejects our own tag reflected back", async () => {
    const f = await forged();
    f.inject(f.sent.find((p) => p.type === "tag"));
    await waitFor(() => f.session.state.phase !== "verifying");
    expect(f.session.state).toMatchObject({ phase: "error", code: "mismatch" });
    f.session.confirm();
    f.inject({ type: "confirm" });
    await new Promise((r) => setTimeout(r, 20));
    expect(f.trusted).toHaveLength(0);
    f.session.dispose();
  });

  it.each(["bare", "reflected"])("never completes on a %s confirm", async (kind) => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    const b = await side(hub, "Phone");
    const sent: Array<Record<string, unknown>> = [];
    const send = a.signal.sendInviteSignal.bind(a.signal);
    a.signal.sendInviteSignal = (i, p) => {
      sent.push(p as Record<string, unknown>);
      send(i, p);
    };
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    const { link } = a.session.state as Extract<PairingState, { phase: "showing" }>;
    b.session.join(link);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    a.session.confirm();
    const own = sent.find((p) => p.type === "confirm");
    // b's socket stands in for the server: to A it is indistinguishable from an injected message
    b.signal.sendInviteSignal(parsePairLink(link)!.inviteId, kind === "bare" ? { type: "confirm" } : own);
    await waitFor(() => phase(a) !== "confirm");
    expect(a.session.state).toMatchObject({ phase: "error", code: "mismatch" });
    expect(a.trusted).toHaveLength(0);
    stop(a, b);
  });
});

describe("PairingSession while the server is unreachable", () => {
  it("join before the signal is online proceeds once it is", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    const b = await side(hub, "Phone", undefined, { start: false });
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    b.session.join((a.session.state as Extract<PairingState, { phase: "showing" }>).link);
    expect(phase(b)).toBe("joining");
    b.signal.start();
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    stop(a, b);
  });

  it("startInvite before the signal is online shows the code once it is", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop", undefined, { start: false });
    a.session.startInvite();
    a.signal.start();
    await waitFor(() => phase(a) === "showing");
    stop(a);
  });

  it.each(["join", "startInvite"])("%s gives network if the signal never comes online", async (action) => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop", undefined, { start: false, startTimeoutMs: 30 });
    if (action === "join") a.session.join(`${"x".repeat(22)}.${"y".repeat(43)}`);
    else a.session.startInvite();
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toMatchObject({ code: "network" });
    stop(a);
  });

  it("gives network if the server never answers", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop", undefined, { startTimeoutMs: 30 });
    a.signal.createInvite = () => {};
    a.session.startInvite();
    await waitFor(() => phase(a) === "error");
    expect(a.session.state).toMatchObject({ code: "network" });
    stop(a);
  });

  it("going offline while trust is being stored still ends in done", async () => {
    const hub = new SyncHub();
    let release!: () => void;
    const delayTrust = new Promise<void>((r) => (release = r));
    const a = await side(hub, "Laptop", undefined, { delayTrust });
    const b = await side(hub, "Phone");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    b.session.join((a.session.state as Extract<PairingState, { phase: "showing" }>).link);
    await waitFor(() => phase(a) === "confirm" && phase(b) === "confirm");
    a.session.confirm();
    b.session.confirm();
    await waitFor(() => phase(b) === "done");
    a.signal.stop();
    release();
    await waitFor(() => phase(a) === "done");
    await new Promise((r) => setTimeout(r, 10));
    expect(a.states.some((s) => s.phase === "error")).toBe(false);
    stop(a, b);
  });
});

describe("PairingSession when the server rate-limits", () => {
  it("a rate-limited invite create fails at once with rate-limited, not after the start timeout", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    for (let i = 0; i < 5; i++) {
      a.session.startInvite();
      await waitFor(() => phase(a) === "showing");
      a.session.cancel();
    }
    const t0 = Date.now();
    a.session.startInvite();
    await waitFor(() => phase(a) === "error", 1000);
    expect(a.session.state).toEqual({ phase: "error", code: "rate-limited" });
    expect(Date.now() - t0).toBeLessThan(1000);
    stop(a);
  });

  it("a rate-limited reply while joining fails the join; one while showing changes nothing", async () => {
    const hub = new SyncHub();
    const a = await side(hub, "Laptop");
    const b = await side(hub, "Phone");
    a.session.startInvite();
    await waitFor(() => phase(a) === "showing");
    const link = (a.session.state as Extract<PairingState, { phase: "showing" }>).link;
    a.inject({ type: "sync-error", code: "rate-limited" });
    await new Promise((r) => setTimeout(r, 20));
    expect(phase(a)).toBe("showing");

    b.dropOutgoing("sync-invite-join"); // the server never sees the join…
    b.session.join(link);
    expect(phase(b)).toBe("joining");
    const closeInvite = vi.spyOn(b.signal, "closeInvite");
    b.inject({ type: "sync-error", code: "rate-limited" }); // …and answers rate-limited
    await waitFor(() => phase(b) === "error", 1000);
    expect(b.session.state).toEqual({ phase: "error", code: "rate-limited" });
    // The error names no request, so the join may have gone through: don't leave the inviter hanging.
    expect(closeInvite).toHaveBeenCalledOnce();
    stop(a, b);
  });
});
