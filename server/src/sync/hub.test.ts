import { beforeEach, describe, expect, it } from "vitest";
import { SyncHub, type HubConn } from "./hub.js";
import { TokenBucket } from "./rateLimit.js";
import {
  createIdentity,
  signJson,
  type Identity,
  type Platform,
} from "../../../src/sync/core/identity";
import { randomB64url } from "../../../src/sync/core/encoding";

const P: Platform = { os: "linux", browser: "chrome", form: "desktop" };

class FakeConn implements HubConn {
  sent: Array<Record<string, unknown>> = [];
  closed: Array<[number, string]> = [];
  send(msg: object) {
    this.sent.push(msg as Record<string, unknown>);
  }
  close(code: number, reason: string) {
    this.closed.push([code, reason]);
  }
  ofType(t: string) {
    return this.sent.filter((m) => m.type === t);
  }
  last(t: string) {
    return this.ofType(t).at(-1);
  }
}

class Clock {
  t = 0;
  timers: Array<{ at: number; fn: () => void; id: number; live: boolean }> = [];
  n = 0;
  now = () => this.t;
  setTimer = (fn: () => void, ms: number) => {
    const timer = { at: this.t + ms, fn, id: ++this.n, live: true };
    this.timers.push(timer);
    return timer;
  };
  clearTimer = (h: unknown) => {
    (h as { live: boolean }).live = false;
  };
  advance(ms: number) {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((x) => x.live && x.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      due.live = false;
      this.t = due.at;
      due.fn();
    }
    this.t = target;
  }
}

let clock: Clock;
let hub: SyncHub;
let idA: Identity, idB: Identity, idC: Identity;

beforeEach(async () => {
  clock = new Clock();
  hub = new SyncHub({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  idA ??= await createIdentity("A", P);
  idB ??= await createIdentity("B", P);
  idC ??= await createIdentity("C", P);
});

async function connect(
  id: Identity,
  trusted: string[],
  conn = new FakeConn(),
  overrides: Record<string, unknown> = {},
) {
  hub.attach(conn);
  await hub.handle(conn, { type: "sync-hello" });
  const nonce = conn.last("sync-challenge")!.nonce as string;
  const useNonce = (overrides.nonce as string) ?? nonce;
  const sig = await signJson(id, {
    t: "sync-register",
    deviceId: id.deviceId,
    publicKey: id.publicKeySpki,
    nonce: useNonce,
  });
  await hub.handle(conn, {
    type: "sync-register",
    deviceId: id.deviceId,
    publicKey: id.publicKeySpki,
    name: id.name,
    platform: id.platform,
    trusted,
    nonce: useNonce,
    sig,
    ...overrides,
  });
  return conn;
}

const online = (c: FakeConn) => (c.last("sync-presence")?.online as string[]) ?? null;

describe("register", () => {
  it("registers with a valid signature", async () => {
    const a = await connect(idA, []);
    expect(a.last("sync-registered")).toEqual({ type: "sync-registered", deviceId: idA.deviceId });
    expect(hub.stats().devices).toBe(1);
  });

  it("sends one stable challenge nonce per socket", async () => {
    const a = new FakeConn();
    hub.attach(a);
    await hub.handle(a, { type: "sync-hello" });
    await hub.handle(a, { type: "sync-hello" });
    const [c1, c2] = a.ofType("sync-challenge");
    expect(c1.nonce).toBe(c2.nonce);
    expect(c1.nonce as string).toHaveLength(43);
  });

  it("rejects wrong nonce", async () => {
    const a = await connect(idA, [], new FakeConn(), { nonce: randomB64url(32) });
    expect(a.last("sync-error")).toEqual({ type: "sync-error", code: "bad-signature" });
    expect(a.ofType("sync-registered")).toHaveLength(0);
  });

  it("rejects a bad signature", async () => {
    const a = await connect(idA, [], new FakeConn(), { sig: randomB64url(64) });
    expect(a.last("sync-error")).toEqual({ type: "sync-error", code: "bad-signature" });
    expect(hub.stats().devices).toBe(0);
  });

  it("rejects a signature made by a different key", async () => {
    const conn = new FakeConn();
    hub.attach(conn);
    await hub.handle(conn, { type: "sync-hello" });
    const nonce = conn.last("sync-challenge")!.nonce as string;
    const sig = await signJson(idB, {
      t: "sync-register",
      deviceId: idA.deviceId,
      publicKey: idA.publicKeySpki,
      nonce,
    });
    await hub.handle(conn, {
      type: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki,
      name: "A", platform: P, trusted: [], nonce, sig,
    });
    expect(conn.last("sync-error")!.code).toBe("bad-signature");
  });

  it("rejects a deviceId that does not match the key", async () => {
    const conn = new FakeConn();
    hub.attach(conn);
    await hub.handle(conn, { type: "sync-hello" });
    const nonce = conn.last("sync-challenge")!.nonce as string;
    const sig = await signJson(idA, {
      t: "sync-register", deviceId: idB.deviceId, publicKey: idA.publicKeySpki, nonce,
    });
    await hub.handle(conn, {
      type: "sync-register", deviceId: idB.deviceId, publicKey: idA.publicKeySpki,
      name: "A", platform: P, trusted: [], nonce, sig,
    });
    expect(conn.last("sync-error")!.code).toBe("bad-signature");
    expect(hub.stats().devices).toBe(0);
  });

  it("rejects malformed messages without throwing", async () => {
    const conn = new FakeConn();
    hub.attach(conn);
    await hub.handle(conn, { type: "sync-register", deviceId: 5 });
    expect(conn.last("sync-error")!.code).toBe("bad-message");
    const a = await connect(idA, []);
    await hub.handle(a, { type: "sync-bogus" });
    expect(a.last("sync-error")!.code).toBe("bad-message");
    await hub.handle(a, { type: "sync-signal", to: 7, payload: {} });
    expect(a.last("sync-error")!.code).toBe("bad-message");
  });

  it("rejects an oversized trusted list", async () => {
    const a = await connect(idA, Array.from({ length: 501 }, (_, i) => String(i).padStart(22, "x")));
    expect(a.last("sync-error")!.code).toBe("bad-message");
  });

  it("replaces an older connection for the same deviceId", async () => {
    const old = await connect(idA, []);
    const fresh = await connect(idA, []);
    expect(old.closed).toEqual([[4001, "replaced"]]);
    expect(fresh.last("sync-registered")).toBeTruthy();
    expect(hub.stats().devices).toBe(1);
    // closing the replaced socket must not take the device offline
    hub.detach(old);
    clock.advance(20_000);
    expect(hub.stats().devices).toBe(1);
  });
});

describe("gating", () => {
  it("unregistered connections get not-registered for everything but hello/register", async () => {
    const conn = new FakeConn();
    hub.attach(conn);
    for (const m of [
      { type: "sync-trust", trusted: [] },
      { type: "sync-signal", to: idB.deviceId, payload: {} },
      { type: "sync-invite-create", inviteId: randomB64url(16) },
      { type: "sync-invite-join", inviteId: randomB64url(16) },
      { type: "sync-invite-signal", inviteId: randomB64url(16), payload: {} },
      { type: "sync-invite-close", inviteId: randomB64url(16) },
    ]) {
      conn.sent.length = 0;
      await hub.handle(conn, m);
      expect(conn.sent).toEqual([{ type: "sync-error", code: "not-registered" }]);
    }
  });
});

describe("presence", () => {
  it("is mutual only", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, []);
    expect(online(a)).toEqual([]);
    expect(online(b)).toEqual([]);
    await hub.handle(b, { type: "sync-trust", trusted: [idA.deviceId] });
    expect(online(a)).toEqual([idB.deviceId]);
    expect(online(b)).toEqual([idA.deviceId]);
  });

  it("only pushes to devices whose list changed", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const c = await connect(idC, []);
    const before = c.ofType("sync-presence").length;
    const b = await connect(idB, [idA.deviceId]);
    expect(online(a)).toEqual([idB.deviceId]);
    expect(online(b)).toEqual([idA.deviceId]);
    expect(c.ofType("sync-presence")).toHaveLength(before);
  });

  it("goes offline after grace, not before", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    const n = b.ofType("sync-presence").length;
    hub.detach(a);
    clock.advance(11_000);
    expect(online(b)).toEqual([idA.deviceId]);
    expect(b.ofType("sync-presence")).toHaveLength(n);
    clock.advance(1_000);
    expect(online(b)).toEqual([]);
    expect(hub.stats().devices).toBe(1);
  });

  it("re-register within grace causes no offline push", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    const n = b.ofType("sync-presence").length;
    hub.detach(a);
    clock.advance(5_000);
    const a2 = await connect(idA, [idB.deviceId]);
    clock.advance(30_000);
    expect(b.ofType("sync-presence")).toHaveLength(n);
    expect(online(b)).toEqual([idA.deviceId]);
    expect(online(a2)).toEqual([idB.deviceId]);
  });

  it("re-register within grace sends sync-peer-up to mutually trusted devices", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    expect(a.ofType("sync-peer-up")).toEqual([{ type: "sync-peer-up", deviceId: idB.deviceId }]);
    const n = a.ofType("sync-presence").length;
    hub.detach(b);
    clock.advance(5_000);
    await connect(idB, [idA.deviceId]);
    expect(a.ofType("sync-presence")).toHaveLength(n); // presence deduped…
    expect(a.ofType("sync-peer-up")).toHaveLength(2); // …peer-up is not
    expect(a.last("sync-peer-up")).toEqual({ type: "sync-peer-up", deviceId: idB.deviceId });
  });

  it("sync-peer-up is not sent to a device that doesn't trust back", async () => {
    const a = await connect(idA, []);
    const c = await connect(idC, [idB.deviceId]); // trusts B, B doesn't trust C
    await connect(idB, [idA.deviceId]);
    expect(a.ofType("sync-peer-up")).toHaveLength(0);
    expect(c.ofType("sync-peer-up")).toHaveLength(0);
  });

  it("sync-peer-up is not sent to devices without a connection", async () => {
    const a = await connect(idA, [idB.deviceId]);
    hub.detach(a); // A in grace, no socket
    const sentBefore = a.sent.length;
    await connect(idB, [idA.deviceId]);
    expect(a.sent).toHaveLength(sentBefore);
  });

  it("trust removal stops presence", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    await hub.handle(a, { type: "sync-trust", trusted: [] });
    expect(online(a)).toEqual([]);
    expect(online(b)).toEqual([]);
  });
});

describe("signal relay", () => {
  it("relays only on mutual trust", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, []);
    await hub.handle(a, { type: "sync-signal", to: idB.deviceId, payload: { x: 1 } });
    expect(b.ofType("sync-signal")).toHaveLength(0);
    await hub.handle(b, { type: "sync-trust", trusted: [idA.deviceId] });
    await hub.handle(a, { type: "sync-signal", to: idB.deviceId, payload: { x: 2 } });
    expect(b.ofType("sync-signal")).toEqual([
      { type: "sync-signal", from: idA.deviceId, payload: { x: 2 } },
    ]);
    // unknown target is dropped silently
    await hub.handle(a, { type: "sync-signal", to: idC.deviceId, payload: {} });
    expect(a.ofType("sync-error")).toHaveLength(0);
  });

  it("trust removal stops signal relay", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    await hub.handle(b, { type: "sync-trust", trusted: [] });
    await hub.handle(a, { type: "sync-signal", to: idB.deviceId, payload: {} });
    expect(b.ofType("sync-signal")).toHaveLength(0);
  });
});

describe("invites", () => {
  const id = () => randomB64url(16);

  it("pairs two sockets and rejects a second join as used without disturbing the pair", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const c = await connect(idC, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    expect(a.last("sync-invite-created")).toEqual({
      type: "sync-invite-created", inviteId: inv, expiresAt: 600_000,
    });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    expect(a.last("sync-invite-joined")).toEqual({ type: "sync-invite-joined", inviteId: inv, role: "inviter" });
    expect(b.last("sync-invite-joined")).toEqual({ type: "sync-invite-joined", inviteId: inv, role: "joiner" });
    await hub.handle(c, { type: "sync-invite-join", inviteId: inv });
    expect(c.last("sync-invite-error")).toEqual({ type: "sync-invite-error", inviteId: inv, code: "used" });
    await hub.handle(c, { type: "sync-invite-signal", inviteId: inv, payload: "evil" });
    expect(a.ofType("sync-invite-signal")).toHaveLength(0);
    await hub.handle(a, { type: "sync-invite-signal", inviteId: inv, payload: "hi" });
    await hub.handle(b, { type: "sync-invite-signal", inviteId: inv, payload: "yo" });
    expect(b.last("sync-invite-signal")).toEqual({ type: "sync-invite-signal", inviteId: inv, payload: "hi" });
    expect(a.last("sync-invite-signal")).toEqual({ type: "sync-invite-signal", inviteId: inv, payload: "yo" });
  });

  it("rejects duplicate and unknown ids", async () => {
    const a = await connect(idA, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    expect(a.last("sync-invite-error")!.code).toBe("duplicate");
    await hub.handle(a, { type: "sync-invite-join", inviteId: id() });
    expect(a.last("sync-invite-error")!.code).toBe("unknown");
  });

  it("expires after 10 minutes", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    clock.advance(599_000);
    expect(hub.stats().invites).toBe(1);
    clock.advance(1_000);
    expect(hub.stats().invites).toBe(0);
    expect(a.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    expect(b.last("sync-invite-error")!.code).toBe("expired");
  });

  it("closes the invite for the other side on disconnect", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    hub.detach(b);
    expect(a.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
    expect(hub.stats().invites).toBe(0);
  });

  it("invite-close notifies the other side and only members may close", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const c = await connect(idC, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    await hub.handle(c, { type: "sync-invite-close", inviteId: inv });
    expect(hub.stats().invites).toBe(1);
    await hub.handle(a, { type: "sync-invite-close", inviteId: inv });
    expect(b.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
    expect(hub.stats().invites).toBe(0);
  });

  it("allows joining your own invite (client detects self)", async () => {
    const a = await connect(idA, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(a, { type: "sync-invite-join", inviteId: inv });
    expect(a.ofType("sync-invite-joined").map((m) => m.role)).toEqual(["inviter", "joiner"]);
  });

  it("limits invite creation to 10 per minute", async () => {
    const a = await connect(idA, []);
    for (let i = 0; i < 10; i++) await hub.handle(a, { type: "sync-invite-create", inviteId: id() });
    expect(a.ofType("sync-invite-created")).toHaveLength(10);
    await hub.handle(a, { type: "sync-invite-create", inviteId: id() });
    expect(a.last("sync-error")!.code).toBe("rate-limited");
    clock.advance(6_000);
    await hub.handle(a, { type: "sync-invite-create", inviteId: id() });
    expect(a.ofType("sync-invite-created")).toHaveLength(11);
  });
});

describe("rate limiting", () => {
  it("answers a flood with sync-error rate-limited", async () => {
    const a = await connect(idA, []);
    for (let i = 0; i < 150; i++) await hub.handle(a, { type: "sync-trust", trusted: [] });
    expect(a.ofType("sync-error").some((m) => m.code === "rate-limited")).toBe(true);
    clock.advance(1_000);
    a.sent.length = 0;
    await hub.handle(a, { type: "sync-trust", trusted: [] });
    expect(a.ofType("sync-error")).toHaveLength(0);
  });
});

describe("TokenBucket", () => {
  it("refills over time up to capacity", () => {
    let t = 0;
    const b = new TokenBucket(3, 1, () => t);
    expect([b.take(), b.take(), b.take(), b.take()]).toEqual([true, true, true, false]);
    t = 2000;
    expect([b.take(), b.take(), b.take()]).toEqual([true, true, false]);
    t = 100_000;
    expect(b.take(3)).toBe(true);
    expect(b.take()).toBe(false);
  });
});
