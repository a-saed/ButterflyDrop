import { beforeEach, describe, expect, it } from "vitest";
import { SyncHub, verifyRegisterProof as realVerify, type HubConn } from "./hub.js";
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

  it("limits invite creation to a burst of 5, then one per 12 s (≤ 10 in any minute)", async () => {
    const a = await connect(idA, []);
    const create = () => hub.handle(a, { type: "sync-invite-create", inviteId: id() });
    const created = () => a.ofType("sync-invite-created").length;
    for (let i = 0; i < 6; i++) await create();
    expect(created()).toBe(5);
    expect(a.last("sync-error")!.code).toBe("rate-limited");
    // A user retrying a cancelled invite gets one again after a short wait.
    clock.advance(11_999);
    await create();
    expect(created()).toBe(5);
    clock.advance(1);
    await create();
    expect(created()).toBe(6);
    // Hammering every 500 ms for the rest of the first minute: one more per 12 s, nothing else.
    for (let t = 12_000; t < 59_500; t += 500) {
      clock.advance(500);
      await create();
    }
    expect(created()).toBe(9); // at 24, 36 and 48 s
    clock.advance(1_500);
    await create();
    expect(created()).toBe(10); // the next one is due at 60 s: still ≤ 10 in the first minute
  });

  it("a joined invite outlives the 10-minute TTL while pairing, up to a 2-minute cap", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    clock.advance(9 * 60_000);
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    clock.advance(90_000); // past the original 10-minute expiry
    expect(hub.stats().invites).toBe(1);
    expect(a.ofType("sync-invite-closed")).toHaveLength(0);
    await hub.handle(a, { type: "sync-invite-signal", inviteId: inv, payload: "still here" });
    expect(b.last("sync-invite-signal")).toEqual({ type: "sync-invite-signal", inviteId: inv, payload: "still here" });
    clock.advance(30_000 - 1);
    expect(hub.stats().invites).toBe(1);
    clock.advance(1); // 2 minutes after the join
    expect(hub.stats().invites).toBe(0);
    expect(a.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
    expect(b.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
    // Nothing else fires later (the cancelled TTL timer included).
    const sent = a.sent.length + b.sent.length;
    clock.advance(30 * 60_000);
    expect(a.sent.length + b.sent.length).toBe(sent);
  });

  it("a joined invite ends when the pair closes it (done/cancel), not at the cap", async () => {
    const a = await connect(idA, []);
    const b = await connect(idB, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    clock.advance(10_000);
    await hub.handle(b, { type: "sync-invite-close", inviteId: inv });
    expect(hub.stats().invites).toBe(0);
    expect(a.ofType("sync-invite-closed")).toHaveLength(1);
    clock.advance(5 * 60_000);
    expect(a.ofType("sync-invite-closed")).toHaveLength(1);
    expect(b.ofType("sync-invite-closed")).toHaveLength(0);
  });

  it("an unjoined invite still expires at 10 minutes", async () => {
    const a = await connect(idA, []);
    const inv = id();
    await hub.handle(a, { type: "sync-invite-create", inviteId: inv });
    clock.advance(600_000);
    expect(hub.stats().invites).toBe(0);
  });
});

describe("id format", () => {
  const good = () => randomB64url(16);
  const bad = ["", "abc", "x".repeat(21), "x".repeat(23), "!".repeat(22), "a".repeat(21) + "=", "a".repeat(21) + "/"];

  it("rejects trusted ids that aren't exactly 22 base64url characters", async () => {
    for (const id of bad) {
      const a = await connect(idA, [id]);
      expect(a.last("sync-error")).toEqual({ type: "sync-error", code: "bad-message" });
      expect(a.ofType("sync-registered")).toHaveLength(0);
    }
    const a = await connect(idA, [good()]);
    for (const id of bad) {
      a.sent.length = 0;
      await hub.handle(a, { type: "sync-trust", trusted: [id] });
      expect(a.sent).toEqual([{ type: "sync-error", code: "bad-message" }]);
    }
  });

  it("rejects signal targets and invite ids that aren't exactly 22 base64url characters", async () => {
    const a = await connect(idA, []);
    for (const id of bad) {
      for (const m of [
        { type: "sync-signal", to: id, payload: {} },
        { type: "sync-invite-create", inviteId: id },
        { type: "sync-invite-join", inviteId: id },
        { type: "sync-invite-signal", inviteId: id, payload: {} },
        { type: "sync-invite-close", inviteId: id },
      ]) {
        a.sent.length = 0;
        await hub.handle(a, m);
        expect(a.sent, `${m.type} ${JSON.stringify(id)}`).toEqual([{ type: "sync-error", code: "bad-message" }]);
      }
    }
    expect(hub.stats().invites).toBe(0);
  });
});

describe("register races", () => {
  it("a second register on an already-registered connection is rejected and changes nothing", async () => {
    const a = await connect(idA, [idB.deviceId]);
    const b = await connect(idB, [idA.deviceId]);
    expect(online(a)).toEqual([idB.deviceId]);
    a.sent.length = 0;
    // same connection: the same identity again, then a different one, both correctly signed
    for (const id of [idA, idC]) {
      await hub.handle(a, { type: "sync-hello" });
      const nonce = a.last("sync-challenge")!.nonce as string;
      const sig = await signJson(id, { t: "sync-register", deviceId: id.deviceId, publicKey: id.publicKeySpki, nonce });
      await hub.handle(a, {
        type: "sync-register", deviceId: id.deviceId, publicKey: id.publicKeySpki,
        name: id.name, platform: P, trusted: [], nonce, sig,
      });
    }
    expect(a.ofType("sync-registered")).toHaveLength(0);
    expect(a.ofType("sync-error").map((m) => m.code)).toEqual(["bad-message", "bad-message"]);
    expect(hub.stats().devices).toBe(2);
    expect(online(b)).toEqual([idA.deviceId]);
    await hub.handle(b, { type: "sync-signal", to: idA.deviceId, payload: 1 });
    expect(a.last("sync-signal")).toEqual({ type: "sync-signal", from: idB.deviceId, payload: 1 });
  });

  it("a register sent while the first one is still verifying is rejected", async () => {
    const conn = new FakeConn();
    hub.attach(conn);
    await hub.handle(conn, { type: "sync-hello" });
    const nonce = conn.last("sync-challenge")!.nonce as string;
    const sig = await signJson(idA, { t: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki, nonce });
    const msg = {
      type: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki,
      name: "A", platform: P, trusted: [], nonce, sig,
    };
    await Promise.all([hub.handle(conn, msg), hub.handle(conn, msg)]);
    expect(conn.ofType("sync-registered")).toHaveLength(1);
    expect(conn.ofType("sync-error").map((m) => m.code)).toEqual(["bad-message"]);
    expect(hub.stats().devices).toBe(1);
  });

  it("a socket that closes while its register is verifying never becomes a device", async () => {
    const b = await connect(idB, [idA.deviceId]);
    const before = b.sent.length;
    const conn = new FakeConn();
    hub.attach(conn);
    await hub.handle(conn, { type: "sync-hello" });
    const nonce = conn.last("sync-challenge")!.nonce as string;
    const sig = await signJson(idA, { t: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki, nonce });
    const pending = hub.handle(conn, {
      type: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki,
      name: "A", platform: P, trusted: [idB.deviceId], nonce, sig,
    });
    hub.detach(conn);
    await pending;
    expect(conn.ofType("sync-registered")).toHaveLength(0);
    expect(hub.stats().devices).toBe(1);
    expect(b.sent).toHaveLength(before); // no presence, no peer-up
  });

  for (const order of ["first", "second"] as const) {
    it(`two sockets registering the same id at once: the last to finish verifying wins (${order} finishes last)`, async () => {
      // Real verification, but each socket's result is released by the test, in a chosen order.
      const gates = new Map<string, () => void>();
      hub = new SyncHub({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        verifyRegister: async (r) => {
          const ok = await realVerify(r);
          if (r.deviceId === idA.deviceId) await new Promise<void>((res) => gates.set(r.nonce, res));
          return ok;
        },
      });
      const b = await connect(idB, [idA.deviceId]);
      const conns = { first: new FakeConn(), second: new FakeConn() };
      const pending: Promise<void>[] = [];
      const nonces: Record<string, string> = {};
      for (const k of ["first", "second"] as const) {
        const conn = conns[k];
        hub.attach(conn);
        await hub.handle(conn, { type: "sync-hello" });
        const nonce = (nonces[k] = conn.last("sync-challenge")!.nonce as string);
        const sig = await signJson(idA, { t: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki, nonce });
        pending.push(hub.handle(conn, {
          type: "sync-register", deviceId: idA.deviceId, publicKey: idA.publicKeySpki,
          name: "A", platform: P, trusted: [idB.deviceId], nonce, sig,
        }));
      }
      while (gates.size < 2) await new Promise((r) => setTimeout(r, 1));
      const loserKey = order === "first" ? "second" : "first";
      const [winner, loser] = [conns[order], conns[loserKey]];
      gates.get(nonces[loserKey])!();
      await new Promise((r) => setTimeout(r, 1));
      gates.get(nonces[order])!();
      await Promise.all(pending);

      expect(loser.closed).toEqual([[4001, "replaced"]]);
      expect(winner.closed).toEqual([]);
      expect(hub.stats().devices).toBe(2);
      await hub.handle(b, { type: "sync-signal", to: idA.deviceId, payload: "x" });
      expect(winner.last("sync-signal")).toEqual({ type: "sync-signal", from: idB.deviceId, payload: "x" });
      expect(loser.ofType("sync-signal")).toHaveLength(0);
      // the replaced socket can't act as the device any more…
      await hub.handle(loser, { type: "sync-signal", to: idB.deviceId, payload: "y" });
      expect(loser.last("sync-error")).toEqual({ type: "sync-error", code: "not-registered" });
      // …and its detach doesn't take the device offline
      const presenceBefore = b.ofType("sync-presence").length;
      hub.detach(loser);
      clock.advance(60_000);
      expect(hub.stats().devices).toBe(2);
      expect(b.ofType("sync-presence")).toHaveLength(presenceBefore);
      expect(online(b)).toEqual([idA.deviceId]);
    });
  }

  it("attaching a connection twice doesn't reset it", async () => {
    const a = await connect(idA, []);
    const nonce = a.last("sync-challenge")!.nonce;
    hub.attach(a);
    await hub.handle(a, { type: "sync-hello" });
    expect(a.last("sync-challenge")!.nonce).toBe(nonce);
    a.sent.length = 0;
    await hub.handle(a, { type: "sync-trust", trusted: [] });
    expect(a.ofType("sync-error")).toHaveLength(0); // still registered
    expect(hub.stats().devices).toBe(1);
  });

  it("replacing a connection closes the invites it was part of", async () => {
    const old = await connect(idA, []);
    const b = await connect(idB, []);
    const inv = randomB64url(16);
    await hub.handle(old, { type: "sync-invite-create", inviteId: inv });
    await hub.handle(b, { type: "sync-invite-join", inviteId: inv });
    await connect(idA, []);
    expect(hub.stats().invites).toBe(0);
    expect(b.last("sync-invite-closed")).toEqual({ type: "sync-invite-closed", inviteId: inv });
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
