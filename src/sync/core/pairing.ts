import { canonicalJson } from "./canonical";
import type { TrustedDevice } from "./db";
import { fromB64url, randomB64url, toB64url } from "./encoding";
import { deviceIdFromSpki, type Identity, type Platform } from "./identity";
import { buildPairLink, parsePairLink } from "./pairLink";
import type { SignalEvents, SyncSignal } from "./signal";

export interface PeerIntro {
  deviceId: string;
  publicKey: string;
  name: string;
  platform: Platform;
  nonce: string;
}
export type PairingErrorCode =
  | "expired"
  | "used"
  | "unknown"
  | "mismatch"
  | "network"
  | "cancelled"
  | "self"
  /** The server is refusing requests for now (too many invites); try again in a little while. */
  | "rate-limited";
export type PairingState =
  | { phase: "idle" }
  | { phase: "creating" }
  | { phase: "showing"; link: string; expiresAt: number }
  | { phase: "joining" }
  | { phase: "verifying" }
  | { phase: "confirm"; peer: PeerIntro; selfConfirmed: boolean }
  | { phase: "done"; peer: PeerIntro }
  | { phase: "error"; code: PairingErrorCode; peerName?: string };

export interface PairingOptions {
  signal: SyncSignal;
  identity: Identity;
  onTrusted: (d: TrustedDevice) => Promise<void>;
  now?: () => number;
  origin: string;
  /** Max time in creating/joining, including any wait for the server connection (default 15 s). */
  startTimeoutMs?: number;
}

type Role = "inviter" | "joiner";

const B64 = /^[A-Za-z0-9_-]+$/;
const OS = ["ios", "android", "macos", "windows", "linux", "chromeos", "other"];
const BROWSER = ["chrome", "edge", "firefox", "safari", "brave", "samsung", "other"];
const FORM = ["phone", "tablet", "desktop"];
const MAX_NAME = 100;
const MAC_LEN = 43; // 32 bytes, base64url

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const b64 = (v: unknown, len: number): v is string => typeof v === "string" && v.length === len && B64.test(v);

/** Returns a clean copy (only known fields) or null. Extra fields must never reach the HMAC input. */
function parseIntro(p: Record<string, unknown>): PeerIntro | null {
  const { deviceId, publicKey, name, platform, nonce } = p;
  if (!b64(deviceId, 22) || !b64(nonce, 22)) return null;
  if (typeof publicKey !== "string" || publicKey.length < 1 || publicKey.length > 256 || !B64.test(publicKey)) return null;
  if (typeof name !== "string" || name.length < 1 || name.length > MAX_NAME) return null;
  if (!isRecord(platform)) return null;
  if (!OS.includes(platform.os as string) || !BROWSER.includes(platform.browser as string) || !FORM.includes(platform.form as string)) {
    return null;
  }
  return {
    deviceId,
    publicKey,
    name,
    platform: { os: platform.os, browser: platform.browser, form: platform.form } as Platform,
    nonce,
  };
}

/** HMAC over the transcript. `head` names the message kind and the sender's role, so nothing can be reflected. */
async function transcriptMac(
  secret: string,
  head: { by: Role } | { confirm: Role },
  inviter: PeerIntro,
  joiner: PeerIntro,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", fromB64url(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const data = new TextEncoder().encode(canonicalJson({ ...head, inviter, joiner }));
  return toB64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)));
}

function macsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class PairingSession {
  private _state: PairingState = { phase: "idle" };
  private readonly listeners = new Set<(s: PairingState) => void>();
  private readonly unsubs: Array<() => void> = [];
  private readonly signal: SyncSignal;
  private readonly identity: Identity;
  private readonly onTrusted: PairingOptions["onTrusted"];
  private readonly now: () => number;
  private readonly origin: string;

  private inviteId: string | null = null;
  private secret: string | null = null;
  private role: Role | null = null;
  private myIntro: PeerIntro | null = null;
  private peerIntro: PeerIntro | null = null;
  private peerTag: string | null = null;
  private expectedPeerTag: string | null = null;
  private myConfirmMac: string | null = null;
  private expectedPeerConfirmMac: string | null = null;
  private verified = false;
  private selfConfirmed = false;
  private peerConfirmed = false;
  private finishing = false;
  private retried = false;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly startTimeoutMs: number;
  /** The create/join request still waiting for the server connection. */
  private pendingSend: (() => void) | null = null;
  private queue: Promise<void> = Promise.resolve();
  private epoch = 0;
  private disposed = false;

  constructor(opts: PairingOptions) {
    this.signal = opts.signal;
    this.identity = opts.identity;
    this.onTrusted = opts.onTrusted;
    this.now = opts.now ?? Date.now;
    this.origin = opts.origin;
    this.startTimeoutMs = opts.startTimeoutMs ?? 15_000;
    const s = this.signal;
    this.unsubs.push(
      s.on("state", (st) => this.enqueue(() => this.onServerState(st))),
      s.on("invite-created", (e) => this.enqueue(() => this.onCreated(e))),
      s.on("invite-joined", (e) => this.enqueue(() => this.onJoined(e))),
      s.on("invite-signal", (e) => this.enqueue(() => this.onPayload(e))),
      s.on("invite-error", (e) => this.enqueue(() => this.onError(e))),
      s.on("invite-closed", (e) => this.enqueue(() => this.onClosed(e))),
      s.on("server-error", (e) => this.enqueue(() => this.onServerError(e))),
    );
  }

  get state(): PairingState {
    return this._state;
  }

  onChange(fn: (s: PairingState) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  // ── actions ────────────────────────────────────────────────────────────

  startInvite(): void {
    if (this.disposed || !this.canStart()) return;
    this.reset();
    this.role = "inviter";
    this.setState({ phase: "creating" });
    this.armStartTimer();
    this.createInvite();
  }

  join(link: string): void {
    if (this.disposed) return;
    const parsed = parsePairLink(link);
    if (parsed && this.isActive() && parsed.inviteId === this.inviteId && this.role === "inviter") {
      this.fail("self", true); // our own invite; never contact the server
      return;
    }
    if (!this.canStart()) return;
    this.reset();
    if (!parsed) {
      this.setState({ phase: "error", code: "unknown" });
      return;
    }
    this.role = "joiner";
    this.inviteId = parsed.inviteId;
    this.secret = parsed.secret;
    this.setState({ phase: "joining" });
    this.armStartTimer();
    this.whenOnline(() => this.signal.joinInvite(parsed.inviteId));
  }

  confirm(): void {
    const st = this._state;
    if (st.phase !== "confirm" || this.selfConfirmed || !this.inviteId || !this.myConfirmMac) return;
    this.selfConfirmed = true;
    this.setState({ phase: "confirm", peer: st.peer, selfConfirmed: true });
    this.signal.sendInviteSignal(this.inviteId, { type: "confirm", mac: this.myConfirmMac });
    this.enqueue(() => this.tryFinish());
  }

  cancel(): void {
    if (!this.isActive() || this.finishing) return;
    if (this.inviteId) this.signal.sendInviteSignal(this.inviteId, { type: "cancel" });
    this.fail("cancelled", true);
  }

  dispose(): void {
    if (this.disposed) return;
    if (this.isActive() && !this.finishing && this.inviteId) this.signal.closeInvite(this.inviteId);
    this.disposed = true;
    this.epoch++;
    this.clearExpiry();
    this.clearStartTimer();
    this.pendingSend = null;
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.listeners.clear();
  }

  // ── event handling (strictly serialized, in arrival order) ─────────────

  private enqueue(fn: () => Promise<void> | void): void {
    const epoch = this.epoch;
    this.queue = this.queue.then(async () => {
      if (epoch !== this.epoch || this.disposed) return;
      try {
        await fn();
      } catch (err) {
        console.error("PairingSession handler failed", err);
        if (epoch === this.epoch && this.isActive()) this.fail("network", true);
      }
    });
  }

  private onServerState(st: SignalEvents["state"]): void {
    if (st === "online") {
      const send = this.pendingSend;
      this.pendingSend = null;
      send?.();
    } else if (!this.pendingSend && !this.finishing && this.isActive()) {
      this.fail("network", false);
    }
  }

  private onCreated(e: SignalEvents["invite-created"]): void {
    if (e.inviteId !== this.inviteId) return;
    if (this._state.phase === "creating") {
      this.clearStartTimer();
      this.setState({ phase: "showing", link: buildPairLink(this.origin, e.inviteId, this.secret!), expiresAt: e.expiresAt });
      this.clearExpiry();
      this.expiryTimer = setTimeout(
        () => this.enqueue(() => (this._state.phase === "showing" ? this.fail("expired", true) : undefined)),
        Math.max(0, e.expiresAt - this.now()),
      );
    } else if (this._state.phase === "error") {
      this.signal.closeInvite(e.inviteId); // cancelled while the server was still creating it
    }
  }

  private onJoined(e: SignalEvents["invite-joined"]): void {
    if (e.inviteId !== this.inviteId) return;
    const ph = this._state.phase;
    if (ph === "error") {
      this.signal.closeInvite(e.inviteId);
      return;
    }
    if ((ph !== "showing" && ph !== "joining") || e.role !== this.role) return;
    this.clearExpiry();
    this.clearStartTimer();
    this.myIntro = {
      deviceId: this.identity.deviceId,
      publicKey: this.identity.publicKeySpki,
      name: this.identity.name,
      platform: this.identity.platform,
      nonce: randomB64url(16),
    };
    this.setState({ phase: "verifying" });
    this.signal.sendInviteSignal(e.inviteId, { type: "intro", ...this.myIntro });
  }

  private onError(e: SignalEvents["invite-error"]): void {
    if (e.inviteId !== this.inviteId) return;
    const ph = this._state.phase;
    if (ph === "creating") {
      if (e.code === "duplicate" && !this.retried) {
        this.retried = true;
        this.createInvite();
      } else {
        this.fail("network", false);
      }
    } else if (ph === "joining") {
      const code = e.code === "expired" || e.code === "used" || e.code === "unknown" ? e.code : "network";
      this.fail(code, false);
    }
  }

  /**
   * The server dropped a request as rate-limited. `sync-error` names no request, so while a
   * create/join is outstanding assume it was ours and fail now instead of at the start timeout.
   */
  private onServerError(e: SignalEvents["server-error"]): void {
    const ph = this._state.phase;
    if (e.code === "rate-limited" && (ph === "creating" || ph === "joining")) {
      // It may not have been ours: a join that did go through must not leave the inviter waiting.
      this.fail("rate-limited", ph === "joining");
    }
  }

  private onClosed(e: SignalEvents["invite-closed"]): void {
    if (e.inviteId !== this.inviteId) return;
    const ph = this._state.phase;
    if (ph === "showing") this.fail("expired", false);
    else if (this.isActive()) this.fail("cancelled", false, this.peerIntro?.name);
  }

  private async onPayload(e: SignalEvents["invite-signal"]): Promise<void> {
    if (e.inviteId !== this.inviteId) return;
    const ph = this._state.phase;
    if (ph !== "verifying" && ph !== "confirm") return;
    const p = e.payload;
    if (!isRecord(p) || typeof p.type !== "string") return this.fail("mismatch", true);
    switch (p.type) {
      case "intro": {
        if (this.peerIntro) return this.fail("mismatch", true);
        const intro = parseIntro(p);
        if (!intro) return this.fail("mismatch", true);
        if (intro.deviceId === this.identity.deviceId) return this.fail("self", true);
        if ((await deviceIdFromSpki(intro.publicKey).catch(() => null)) !== intro.deviceId) return this.fail("mismatch", true);
        if (this.peerIntro || !this.isActive()) return;
        this.peerIntro = intro;
        const role = this.role!;
        const other: Role = role === "inviter" ? "joiner" : "inviter";
        const [inviter, joiner] = role === "inviter" ? [this.myIntro!, intro] : [intro, this.myIntro!];
        const mac = (head: { by: Role } | { confirm: Role }) => transcriptMac(this.secret!, head, inviter, joiner);
        const [myTag, peerTag, myConfirm, peerConfirm] = await Promise.all([
          mac({ by: role }),
          mac({ by: other }),
          mac({ confirm: role }),
          mac({ confirm: other }),
        ]);
        if (!this.isActive()) return;
        this.expectedPeerTag = peerTag;
        this.myConfirmMac = myConfirm;
        this.expectedPeerConfirmMac = peerConfirm;
        this.signal.sendInviteSignal(e.inviteId, { type: "tag", tag: myTag });
        return this.checkTags();
      }
      case "tag": {
        if (!b64(p.tag, MAC_LEN) || this.peerTag !== null) return this.fail("mismatch", true);
        this.peerTag = p.tag;
        return this.checkTags();
      }
      case "confirm": {
        const expected = this.expectedPeerConfirmMac;
        if (!expected || !b64(p.mac, MAC_LEN) || !macsEqual(expected, p.mac)) return this.fail("mismatch", true);
        this.peerConfirmed = true;
        return this.tryFinish();
      }
      case "cancel":
        return this.fail("cancelled", true, this.peerIntro?.name);
      default:
        return this.fail("mismatch", true);
    }
  }

  private async checkTags(): Promise<void> {
    if (this.verified || this.expectedPeerTag === null || this.peerTag === null || !this.peerIntro) return;
    if (!macsEqual(this.expectedPeerTag, this.peerTag)) return this.fail("mismatch", true);
    this.verified = true;
    this.setState({ phase: "confirm", peer: this.peerIntro, selfConfirmed: this.selfConfirmed });
    await this.tryFinish();
  }

  /** Trust is stored here and nowhere else: verified tags AND both confirms. */
  private async tryFinish(): Promise<void> {
    const st = this._state;
    if (st.phase !== "confirm" || this.finishing) return;
    if (!this.verified || !this.selfConfirmed || !this.peerConfirmed || !this.peerIntro || !this.inviteId) return;
    this.finishing = true;
    const peer = this.peerIntro;
    const inviteId = this.inviteId;
    try {
      await this.onTrusted({
        deviceId: peer.deviceId,
        publicKeySpki: peer.publicKey,
        name: peer.name,
        platform: peer.platform,
        trustedAt: this.now(),
        lastSeenAt: null,
      });
    } catch (err) {
      console.error("storing trusted device failed", err);
      this.finishing = false;
      return this.fail("network", true);
    }
    this.signal.closeInvite(inviteId);
    this.setState({ phase: "done", peer });
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private createInvite(): void {
    this.inviteId = randomB64url(16);
    this.secret ??= randomB64url(32);
    const inviteId = this.inviteId;
    this.whenOnline(() => this.signal.createInvite(inviteId));
  }

  private whenOnline(send: () => void): void {
    if (this.signal.state === "online") send();
    else this.pendingSend = send;
  }

  private armStartTimer(): void {
    this.clearStartTimer();
    this.startTimer = setTimeout(
      () =>
        this.enqueue(() => {
          const ph = this._state.phase;
          if (ph === "creating" || ph === "joining") this.fail("network", true);
        }),
      this.startTimeoutMs,
    );
  }

  private clearStartTimer(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
  }

  private isActive(): boolean {
    const p = this._state.phase;
    return p !== "idle" && p !== "done" && p !== "error";
  }

  private canStart(): boolean {
    return !this.isActive();
  }

  private fail(code: PairingErrorCode, close: boolean, peerName?: string): void {
    if (!this.isActive()) return;
    this.clearExpiry();
    this.clearStartTimer();
    this.pendingSend = null;
    if (close && this.inviteId) this.signal.closeInvite(this.inviteId);
    this.secret = null;
    this.setState(peerName ? { phase: "error", code, peerName } : { phase: "error", code });
  }

  private reset(): void {
    this.epoch++;
    this.clearExpiry();
    this.clearStartTimer();
    this.pendingSend = null;
    this.inviteId = this.secret = this.role = null;
    this.myIntro = this.peerIntro = null;
    this.peerTag = this.expectedPeerTag = null;
    this.myConfirmMac = this.expectedPeerConfirmMac = null;
    this.verified = this.selfConfirmed = this.peerConfirmed = this.finishing = this.retried = false;
  }

  private clearExpiry(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  private setState(s: PairingState): void {
    this._state = s;
    for (const fn of [...this.listeners]) {
      try {
        fn(s);
      } catch (err) {
        console.error("PairingSession listener threw", err);
      }
    }
  }
}
