import { randomBytes } from "node:crypto";
import { deviceIdFromSpki, verifyJson } from "./verify.js";
import { TokenBucket } from "./rateLimit.js";

export interface HubConn {
  send(msg: object): void;
  close(code: number, reason: string): void;
}

export interface HubOptions {
  now?: () => number;
  graceMs?: number;
  inviteTtlMs?: number;
  /** Hard cap on a joined invite (the pairing exchange plus both confirms). */
  joinedInviteTtlMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  /** Checks a registration (id bound to the key, signature over the nonce). Tests inject one to order completions. */
  verifyRegister?: (r: RegisterProof) => Promise<boolean>;
}

export interface RegisterProof {
  deviceId: string;
  publicKey: string;
  nonce: string;
  sig: string;
}

/** The default `verifyRegister`. */
export async function verifyRegisterProof({ deviceId, publicKey, nonce, sig }: RegisterProof): Promise<boolean> {
  return (
    (await deviceIdFromSpki(publicKey)) === deviceId &&
    (await verifyJson(publicKey, { t: "sync-register", deviceId, publicKey, nonce }, sig))
  );
}

type Msg = { type: string } & Record<string, unknown>;
type ErrorCode = "bad-signature" | "not-registered" | "rate-limited" | "bad-message";

interface ConnState {
  nonce: string;
  deviceId?: string;
  registering: boolean;
  bucket: TokenBucket;
  inviteBucket: TokenBucket;
  invites: Set<string>;
}

interface Device {
  conn?: HubConn; // undefined during the offline grace period
  trusted: Set<string>;
  offlineTimer?: unknown;
  lastPresence?: string; // JSON of the last list pushed, to skip no-op pushes
}

interface Invite {
  inviter: HubConn;
  joiner?: HubConn;
  timer: unknown;
}

const MAX_TRUSTED = 500;
/** deviceId (22 chars of a SHA-256) and inviteId (16 random bytes), both base64url. */
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
/** Invite creation: a burst of 5, then one per 12 s — never more than 10 in any minute. */
const INVITE_BURST = 5;
const INVITE_REFILL_PER_SEC = 1 / 12;

const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);

const isStr = (v: unknown, max: number, min = 1): v is string =>
  typeof v === "string" && v.length >= min && v.length <= max;

function parseTrusted(v: unknown): Set<string> | null {
  if (!Array.isArray(v) || v.length > MAX_TRUSTED) return null;
  const out = new Set<string>();
  for (const id of v) {
    if (!isId(id)) return null;
    out.add(id);
  }
  return out;
}

export class SyncHub {
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly inviteTtlMs: number;
  private readonly joinedInviteTtlMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  private readonly verifyRegister: (r: RegisterProof) => Promise<boolean>;

  private readonly conns = new Map<HubConn, ConnState>();
  private readonly devices = new Map<string, Device>();
  private readonly invites = new Map<string, Invite>();
  /** inviteId → time until which a join answers "expired" instead of "unknown". */
  private readonly expired = new Map<string, number>();

  constructor(opts: HubOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.graceMs = opts.graceMs ?? 12_000;
    this.inviteTtlMs = opts.inviteTtlMs ?? 600_000;
    this.joinedInviteTtlMs = opts.joinedInviteTtlMs ?? 120_000;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.verifyRegister = opts.verifyRegister ?? verifyRegisterProof;
  }

  attach(conn: HubConn): void {
    if (this.conns.has(conn)) return; // attaching twice must not reset a registered connection
    this.conns.set(conn, {
      nonce: randomBytes(32).toString("base64url"),
      registering: false,
      bucket: new TokenBucket(100, 50, this.now),
      inviteBucket: new TokenBucket(INVITE_BURST, INVITE_REFILL_PER_SEC, this.now),
      invites: new Set(),
    });
  }

  stats(): { devices: number; invites: number } {
    return { devices: this.devices.size, invites: this.invites.size };
  }

  async handle(conn: HubConn, msg: Msg): Promise<void> {
    try {
      const st = this.conns.get(conn);
      if (!st) return;
      if (!st.bucket.take()) return this.error(conn, "rate-limited");

      switch (msg.type) {
        case "sync-hello":
          this.send(conn, { type: "sync-challenge", nonce: st.nonce });
          return;
        case "sync-register":
          return await this.register(conn, st, msg);
      }

      if (!st.deviceId) return this.error(conn, "not-registered");

      switch (msg.type) {
        case "sync-ping": // the client checking that this socket is still alive
          return this.send(conn, { type: "sync-pong" });
        case "sync-trust":
          return this.trust(st.deviceId, msg);
        case "sync-signal":
          return this.signal(conn, st.deviceId, msg);
        case "sync-invite-create":
          return this.inviteCreate(conn, st, msg);
        case "sync-invite-join":
          return this.inviteJoin(conn, st, msg);
        case "sync-invite-signal":
          return this.inviteSignal(conn, msg);
        case "sync-invite-close":
          return this.inviteClose(conn, msg);
        default:
          return this.error(conn, "bad-message");
      }
    } catch {
      this.error(conn, "bad-message");
    }
  }

  detach(conn: HubConn): void {
    const st = this.conns.get(conn);
    if (!st) return;
    this.conns.delete(conn);
    for (const id of [...st.invites]) this.closeInvite(id, conn);

    const dev = st.deviceId ? this.devices.get(st.deviceId) : undefined;
    if (!st.deviceId || !dev || dev.conn !== conn) return;
    const deviceId = st.deviceId;
    dev.conn = undefined;
    dev.offlineTimer = this.setTimer(() => {
      if (this.devices.get(deviceId) !== dev || dev.conn) return;
      this.devices.delete(deviceId);
      this.pushPresence(dev.trusted);
    }, this.graceMs);
  }

  // ── register / presence ────────────────────────────────────────────────

  private async register(conn: HubConn, st: ConnState, msg: Msg): Promise<void> {
    const { deviceId, publicKey, name, platform, nonce, sig } = msg;
    const trusted = parseTrusted(msg.trusted);
    if (
      st.deviceId ||
      st.registering ||
      !isId(deviceId) ||
      !isStr(publicKey, 200) ||
      !isStr(name, 64, 0) ||
      typeof platform !== "object" || platform === null || Array.isArray(platform) ||
      !trusted ||
      !isStr(nonce, 64) ||
      !isStr(sig, 200)
    ) {
      return this.error(conn, "bad-message");
    }
    if (nonce !== st.nonce) return this.error(conn, "bad-signature");

    // Concurrent registrations of one deviceId on different sockets verify in parallel and may
    // finish in either order. The rule is "last to finish verification wins": it replaces whatever
    // connection holds the id (closing it with 4001), so exactly one connection stays registered.
    st.registering = true;
    let ok = false;
    try {
      ok = await this.verifyRegister({ deviceId, publicKey, nonce, sig });
    } finally {
      st.registering = false;
    }
    if (!ok) return this.error(conn, "bad-signature");
    if (!this.conns.has(conn)) return; // socket closed while verifying

    let dev = this.devices.get(deviceId);
    if (dev) {
      if (dev.offlineTimer !== undefined) this.clearTimer(dev.offlineTimer);
      dev.offlineTimer = undefined;
      const old = dev.conn;
      if (old && old !== conn) {
        const oldSt = this.conns.get(old);
        if (oldSt) oldSt.deviceId = undefined; // its later detach must not mark us offline
        for (const id of [...(oldSt?.invites ?? [])]) this.closeInvite(id, old);
        try {
          old.close(4001, "replaced");
        } catch {
          /* already gone */
        }
      }
      const prevTrusted = dev.trusted;
      dev.conn = conn;
      dev.trusted = trusted;
      dev.lastPresence = undefined;
      st.deviceId = deviceId;
      this.send(conn, { type: "sync-registered", deviceId });
      this.pushPresence(new Set([deviceId, ...prevTrusted, ...trusted]));
      this.pushPeerUp(deviceId);
      return;
    }

    dev = { conn, trusted };
    this.devices.set(deviceId, dev);
    st.deviceId = deviceId;
    this.send(conn, { type: "sync-registered", deviceId });
    this.pushPresence(new Set([deviceId, ...trusted]));
    this.pushPeerUp(deviceId);
  }

  /**
   * Tell every mutually-trusted, connected device that `deviceId` just (re-)registered, even when
   * its presence list didn't change (re-register within grace): an offer sent while this device had
   * no socket was dropped, so the offerer should start over now instead of waiting out its timeout.
   */
  private pushPeerUp(deviceId: string): void {
    const dev = this.devices.get(deviceId);
    if (!dev) return;
    for (const other of dev.trusted) {
      if (other === deviceId || !this.mutual(deviceId, other)) continue;
      const conn = this.devices.get(other)?.conn;
      if (conn) this.send(conn, { type: "sync-peer-up", deviceId });
    }
  }

  private trust(deviceId: string, msg: Msg): void {
    const conn = this.devices.get(deviceId)?.conn;
    const trusted = parseTrusted(msg.trusted);
    if (!conn) return;
    if (!trusted) return this.error(conn, "bad-message");
    const dev = this.devices.get(deviceId)!;
    const prev = dev.trusted;
    dev.trusted = trusted;
    this.pushPresence(new Set([deviceId, ...prev, ...trusted]));
  }

  private mutual(a: string, b: string): boolean {
    const da = this.devices.get(a);
    const db = this.devices.get(b);
    return !!da && !!db && da.trusted.has(b) && db.trusted.has(a);
  }

  /** Recompute presence for the given devices; push only where the list changed. */
  private pushPresence(ids: Iterable<string>): void {
    for (const id of ids) {
      const dev = this.devices.get(id);
      if (!dev?.conn) continue;
      const online: string[] = [];
      for (const other of dev.trusted) {
        if (other !== id && this.mutual(id, other)) online.push(other);
      }
      online.sort();
      const key = JSON.stringify(online);
      if (key === dev.lastPresence) continue;
      dev.lastPresence = key;
      this.send(dev.conn, { type: "sync-presence", online });
    }
  }

  // ── signal relay ───────────────────────────────────────────────────────

  private signal(conn: HubConn, from: string, msg: Msg): void {
    if (!isId(msg.to) || msg.payload === undefined) {
      return this.error(conn, "bad-message");
    }
    if (!this.mutual(from, msg.to)) return; // silently dropped
    const target = this.devices.get(msg.to)?.conn;
    if (target) this.send(target, { type: "sync-signal", from, payload: msg.payload });
  }

  // ── invites ────────────────────────────────────────────────────────────

  private inviteCreate(conn: HubConn, st: ConnState, msg: Msg): void {
    if (!isId(msg.inviteId)) return this.error(conn, "bad-message");
    if (!st.inviteBucket.take()) return this.error(conn, "rate-limited");
    const inviteId = msg.inviteId;
    if (this.invites.has(inviteId)) {
      return this.send(conn, { type: "sync-invite-error", inviteId, code: "duplicate" });
    }
    this.expired.delete(inviteId);
    const expiresAt = this.now() + this.inviteTtlMs;
    const timer = this.setTimer(() => this.expireInvite(inviteId, expiresAt), this.inviteTtlMs);
    this.invites.set(inviteId, { inviter: conn, timer });
    st.invites.add(inviteId);
    this.send(conn, { type: "sync-invite-created", inviteId, expiresAt });
  }

  private expireInvite(inviteId: string, expiresAt: number): void {
    const inv = this.invites.get(inviteId);
    if (!inv) return;
    this.closeInvite(inviteId);
    // Remember it for one more TTL so a late join says "expired", not "unknown".
    const until = expiresAt + this.inviteTtlMs;
    this.expired.set(inviteId, until);
    this.setTimer(() => {
      if (this.expired.get(inviteId) === until) this.expired.delete(inviteId);
    }, this.inviteTtlMs);
  }

  private inviteJoin(conn: HubConn, st: ConnState, msg: Msg): void {
    if (!isId(msg.inviteId)) return this.error(conn, "bad-message");
    const inviteId = msg.inviteId;
    const inv = this.invites.get(inviteId);
    if (!inv) {
      const until = this.expired.get(inviteId);
      const code = until !== undefined && until > this.now() ? "expired" : "unknown";
      return this.send(conn, { type: "sync-invite-error", inviteId, code });
    }
    if (inv.joiner) {
      return this.send(conn, { type: "sync-invite-error", inviteId, code: "used" });
    }
    inv.joiner = conn;
    st.invites.add(inviteId);
    // From here the invite lives as long as the pairing does: it ends on done/cancel (invite-close)
    // or either side disconnecting, and at the latest `joinedInviteTtlMs` after the join. The
    // unjoined TTL no longer applies, so a join near the 10-minute mark can't be cut off mid-pairing.
    this.clearTimer(inv.timer);
    inv.timer = this.setTimer(() => this.closeInvite(inviteId), this.joinedInviteTtlMs);
    this.send(inv.inviter, { type: "sync-invite-joined", inviteId, role: "inviter" });
    this.send(conn, { type: "sync-invite-joined", inviteId, role: "joiner" });
  }

  private inviteSignal(conn: HubConn, msg: Msg): void {
    if (!isId(msg.inviteId) || msg.payload === undefined) {
      return this.error(conn, "bad-message");
    }
    const inv = this.invites.get(msg.inviteId);
    if (!inv?.joiner) return;
    const other = conn === inv.inviter ? inv.joiner : conn === inv.joiner ? inv.inviter : null;
    if (other) this.send(other, { type: "sync-invite-signal", inviteId: msg.inviteId, payload: msg.payload });
  }

  private inviteClose(conn: HubConn, msg: Msg): void {
    if (!isId(msg.inviteId)) return this.error(conn, "bad-message");
    const inv = this.invites.get(msg.inviteId);
    if (!inv || (conn !== inv.inviter && conn !== inv.joiner)) return;
    this.closeInvite(msg.inviteId, conn);
  }

  /** Delete an invite and tell every bound side except `except`. */
  private closeInvite(inviteId: string, except?: HubConn): void {
    const inv = this.invites.get(inviteId);
    if (!inv) return;
    this.invites.delete(inviteId);
    this.clearTimer(inv.timer);
    for (const c of new Set([inv.inviter, inv.joiner])) {
      if (!c) continue;
      this.conns.get(c)?.invites.delete(inviteId);
      if (c !== except) this.send(c, { type: "sync-invite-closed", inviteId });
    }
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private error(conn: HubConn, code: ErrorCode): void {
    this.send(conn, { type: "sync-error", code });
  }

  private send(conn: HubConn, msg: object): void {
    try {
      conn.send(msg);
    } catch {
      /* socket gone; detach will clean up */
    }
  }
}
